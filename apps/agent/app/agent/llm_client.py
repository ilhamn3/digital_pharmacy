from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
import json
import logging
import re
import time
from typing import Any

from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types
import httpx
from pydantic import ValidationError

from app.config import Settings
from app.schemas.insights import InsightsDraft

logger = logging.getLogger("pharmacy_agent.llm")

MAX_LLM_ATTEMPTS_PER_REPORT = 3
ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages"
ANTHROPIC_API_VERSION = "2023-06-01"

_CODE_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.DOTALL | re.IGNORECASE)


class LLMClientError(Exception):
    """Base error for LLM client calls."""


class LLMConfigError(LLMClientError):
    """Non-retryable configuration or authentication error."""


class LLMRateLimitError(LLMClientError):
    """Exhausted retries on HTTP 429 rate-limit errors."""


class LLMTimeoutError(LLMClientError):
    """Exhausted retries on request timeout errors."""


class LLMUpstreamError(LLMClientError):
    """Exhausted retries on 5xx / connection errors."""


class LLMOutputFormatError(LLMClientError):
    """LLM returned malformed or schema-invalid JSON."""


@dataclass(frozen=True)
class LLMResponse:
    """Validated structured response and token usage from one LLM call."""

    draft: InsightsDraft
    model: str
    input_tokens: int
    output_tokens: int
    attempts_used: int = 1


class LLMClient(ABC):
    """Abstract interface for generating structured monthly insights."""

    @abstractmethod
    def generate_insights(self, system_prompt: str, user_prompt: str) -> LLMResponse:
        """Invoke the LLM and return a schema-validated InsightsDraft with token usage."""


def _parse_json_draft(raw_text: str, *, provider_label: str) -> InsightsDraft:
    """Strip optional Markdown fences, parse JSON, and validate strictly against InsightsDraft."""
    cleaned = raw_text.strip()
    if not cleaned:
        raise LLMOutputFormatError(f"{provider_label} response contained no JSON text.")

    fence_match = _CODE_FENCE_RE.match(cleaned)
    if fence_match:
        cleaned = fence_match.group(1).strip()

    try:
        payload = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise LLMOutputFormatError(f"{provider_label} response was not valid JSON.") from exc

    try:
        return InsightsDraft.model_validate(payload)
    except ValidationError as exc:
        raise LLMOutputFormatError(
            f"{provider_label} JSON output failed schema validation: {exc.error_count()} error(s)"
        ) from exc


def _extract_gemini_draft(response: Any) -> InsightsDraft:
    """Extract and strictly validate InsightsDraft from a google-genai response."""
    parsed = getattr(response, "parsed", None)
    if isinstance(parsed, InsightsDraft):
        return parsed
    if isinstance(parsed, dict):
        try:
            return InsightsDraft.model_validate(parsed)
        except ValidationError as exc:
            raise LLMOutputFormatError(
                f"Gemini parsed output failed schema validation: {exc.error_count()} error(s)"
            ) from exc

    raw_text = (getattr(response, "text", None) or "").strip()
    return _parse_json_draft(raw_text, provider_label="Gemini")


def _clamp_attempts(max_retries: int, override: int | None = None) -> int:
    raw = max_retries if override is None else override
    return max(1, min(raw, MAX_LLM_ATTEMPTS_PER_REPORT))


class GeminiLLMClient(LLMClient):
    """Google Gemini API client (google-genai SDK) with structured JSON output and retry backoff."""

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        timeout_s: float = 60.0,
        max_tokens: int = 4096,
        temperature: float = 0.1,
        max_retries: int = MAX_LLM_ATTEMPTS_PER_REPORT,
        backoff_base_s: float = 1.0,
        client: Any | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._api_key = api_key.strip()
        self._model = model.strip()
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens
        self._temperature = temperature
        self._max_retries = _clamp_attempts(max_retries)
        self._backoff_base_s = backoff_base_s
        self._client = client
        self._sleep = sleep_fn

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        if not self._api_key:
            raise LLMConfigError("GEMINI_API_KEY is not configured.")
        if not self._model:
            raise LLMConfigError("GEMINI_MODEL is not configured.")
        self._client = genai.Client(
            api_key=self._api_key,
            http_options=genai_types.HttpOptions(
                timeout=int(self._timeout_s * 1000),
            ),
        )
        return self._client

    def generate_insights(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        max_attempts: int | None = None,
    ) -> LLMResponse:
        if not self._model:
            raise LLMConfigError("GEMINI_MODEL is not configured.")
        client = self._get_client()
        attempts_budget = _clamp_attempts(self._max_retries, max_attempts)

        config = genai_types.GenerateContentConfig(
            system_instruction=system_prompt,
            response_mime_type="application/json",
            response_schema=InsightsDraft,
            max_output_tokens=self._max_tokens,
            temperature=self._temperature,
        )

        for attempt in range(attempts_budget):
            started = time.monotonic()
            try:
                response = client.models.generate_content(
                    model=self._model,
                    contents=user_prompt,
                    config=config,
                )
            except genai_errors.ClientError as exc:
                status_code = getattr(exc, "code", 0) or 0
                if status_code == 429:
                    logger.warning(
                        "Gemini rate limited (attempt %d/%d, model=%s)",
                        attempt + 1,
                        attempts_budget,
                        self._model,
                    )
                    if attempt + 1 < attempts_budget:
                        self._sleep(self._backoff_base_s * (2 ** attempt))
                        continue
                    raise LLMRateLimitError(
                        f"Gemini rate limit exceeded after {attempts_budget} attempts."
                    ) from exc
                raise LLMConfigError(
                    f"Gemini returned non-retryable HTTP {status_code}."
                ) from exc
            except genai_errors.ServerError as exc:
                status_code = getattr(exc, "code", 500) or 500
                logger.warning(
                    "Gemini upstream HTTP %d (attempt %d/%d, model=%s)",
                    status_code,
                    attempt + 1,
                    attempts_budget,
                    self._model,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"Gemini returned HTTP {status_code} after {attempts_budget} attempts."
                ) from exc
            except genai_errors.APIError as exc:
                status_code = getattr(exc, "code", 0) or 0
                if status_code == 429 or status_code >= 500:
                    logger.warning(
                        "Gemini API error HTTP %d (attempt %d/%d, model=%s)",
                        status_code,
                        attempt + 1,
                        attempts_budget,
                        self._model,
                    )
                    if attempt + 1 < attempts_budget:
                        self._sleep(self._backoff_base_s * (2 ** attempt))
                        continue
                    if status_code == 429:
                        raise LLMRateLimitError(
                            f"Gemini rate limit exceeded after {attempts_budget} attempts."
                        ) from exc
                    raise LLMUpstreamError(
                        f"Gemini returned HTTP {status_code} after {attempts_budget} attempts."
                    ) from exc
                raise LLMConfigError(
                    f"Gemini API error HTTP {status_code}."
                ) from exc
            except (httpx.TimeoutException, TimeoutError) as exc:
                logger.warning(
                    "Gemini request timed out (attempt %d/%d, model=%s, timeout_s=%.1f)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                    self._timeout_s,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMTimeoutError(
                    f"Gemini request timed out after {attempts_budget} attempts."
                ) from exc
            except (httpx.RequestError, ConnectionError, OSError) as exc:
                logger.warning(
                    "Gemini connection error (attempt %d/%d, model=%s, error=%s)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                    type(exc).__name__,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"Gemini connection failed after {attempts_budget} attempts."
                ) from exc

            duration_ms = round((time.monotonic() - started) * 1000, 1)
            usage = getattr(response, "usage_metadata", None)
            input_tokens = int(getattr(usage, "prompt_token_count", 0) or 0)
            output_tokens = int(getattr(usage, "candidates_token_count", 0) or 0)
            used_model = str(getattr(response, "model_version", None) or self._model)

            logger.info(
                "llm_call provider=gemini model=%s input_tokens=%d output_tokens=%d duration_ms=%.1f",
                used_model,
                input_tokens,
                output_tokens,
                duration_ms,
            )

            draft = _extract_gemini_draft(response)
            return LLMResponse(
                draft=draft,
                model=used_model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                attempts_used=attempt + 1,
            )

        raise LLMUpstreamError("Gemini request failed unexpectedly.")


class AnthropicLLMClient(LLMClient):
    """Anthropic Messages API client over httpx with JSON output and capped retry backoff."""

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        api_url: str = ANTHROPIC_API_URL,
        timeout_s: float = 60.0,
        max_tokens: int = 4096,
        temperature: float = 0.1,
        max_retries: int = MAX_LLM_ATTEMPTS_PER_REPORT,
        backoff_base_s: float = 1.0,
        transport: httpx.BaseTransport | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._api_key = api_key.strip()
        self._model = model.strip()
        self._api_url = api_url.strip()
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens
        self._temperature = temperature
        self._max_retries = _clamp_attempts(max_retries)
        self._backoff_base_s = backoff_base_s
        self._transport = transport
        self._sleep = sleep_fn

    def generate_insights(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        max_attempts: int | None = None,
    ) -> LLMResponse:
        if not self._api_key:
            raise LLMConfigError("ANTHROPIC_API_KEY / LLM_API_KEY is not configured.")
        if not self._model:
            raise LLMConfigError("ANTHROPIC_MODEL / LLM_MODEL is not configured.")

        attempts_budget = _clamp_attempts(self._max_retries, max_attempts)
        headers = {
            "x-api-key": self._api_key,
            "anthropic-version": ANTHROPIC_API_VERSION,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        payload = {
            "model": self._model,
            "max_tokens": self._max_tokens,
            "temperature": self._temperature,
            "system": system_prompt,
            "messages": [{"role": "user", "content": user_prompt}],
        }

        for attempt in range(attempts_budget):
            started = time.monotonic()
            try:
                with httpx.Client(timeout=self._timeout_s, transport=self._transport) as client:
                    response = client.post(self._api_url, json=payload, headers=headers)
            except (httpx.TimeoutException, TimeoutError) as exc:
                logger.warning(
                    "Anthropic request timed out (attempt %d/%d, model=%s)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMTimeoutError(
                    f"Anthropic request timed out after {attempts_budget} attempts."
                ) from exc
            except (httpx.RequestError, ConnectionError, OSError) as exc:
                logger.warning(
                    "Anthropic connection error (attempt %d/%d, model=%s, error=%s)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                    type(exc).__name__,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"Anthropic connection failed after {attempts_budget} attempts."
                ) from exc

            code = response.status_code
            if code == 429:
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMRateLimitError(f"Anthropic rate limit exceeded after {attempts_budget} attempts.")
            if code in (401, 403, 400, 404, 422):
                raise LLMConfigError(f"Anthropic returned non-retryable HTTP {code}.")
            if code >= 500:
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(f"Anthropic returned HTTP {code} after {attempts_budget} attempts.")

            try:
                body = response.json()
            except ValueError as exc:
                raise LLMOutputFormatError("Anthropic HTTP response was not valid JSON.") from exc

            content_blocks = body.get("content") if isinstance(body, dict) else None
            raw_text = ""
            if isinstance(content_blocks, list):
                raw_text = "\n".join(
                    str(block.get("text", ""))
                    for block in content_blocks
                    if isinstance(block, dict) and block.get("type") == "text"
                )

            usage = body.get("usage") if isinstance(body, dict) else {}
            input_tokens = int((usage or {}).get("input_tokens") or 0)
            output_tokens = int((usage or {}).get("output_tokens") or 0)
            used_model = str((body.get("model") if isinstance(body, dict) else None) or self._model)
            duration_ms = round((time.monotonic() - started) * 1000, 1)

            logger.info(
                "llm_call provider=anthropic model=%s input_tokens=%d output_tokens=%d duration_ms=%.1f",
                used_model,
                input_tokens,
                output_tokens,
                duration_ms,
            )

            draft = _parse_json_draft(raw_text, provider_label="Anthropic")
            return LLMResponse(
                draft=draft,
                model=used_model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                attempts_used=attempt + 1,
            )

        raise LLMUpstreamError("Anthropic request failed unexpectedly.")


class OpenAICompatibleLLMClient(LLMClient):
    """OpenAI-compatible /chat/completions client (NVIDIA NIM, Groq, OpenRouter, self-hosted)."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str,
        timeout_s: float = 60.0,
        max_tokens: int = 4096,
        temperature: float = 0.1,
        max_retries: int = MAX_LLM_ATTEMPTS_PER_REPORT,
        backoff_base_s: float = 1.0,
        transport: httpx.BaseTransport | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._base_url = base_url.strip().rstrip("/")
        self._api_key = api_key.strip()
        self._model = model.strip()
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens
        self._temperature = temperature
        self._max_retries = _clamp_attempts(max_retries)
        self._backoff_base_s = backoff_base_s
        self._transport = transport
        self._sleep = sleep_fn

    def _completions_url(self) -> str:
        if self._base_url.endswith("/chat/completions"):
            return self._base_url
        return f"{self._base_url}/chat/completions"

    def generate_insights(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        max_attempts: int | None = None,
    ) -> LLMResponse:
        if not self._base_url:
            raise LLMConfigError("LLM_BASE_URL is not configured for openai_compatible provider.")
        if not self._api_key:
            raise LLMConfigError("LLM_API_KEY is not configured for openai_compatible provider.")
        if not self._model:
            raise LLMConfigError("LLM_MODEL is not configured for openai_compatible provider.")

        attempts_budget = _clamp_attempts(self._max_retries, max_attempts)
        url = self._completions_url()
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        payload = {
            "model": self._model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "max_tokens": self._max_tokens,
            "temperature": self._temperature,
            "response_format": {"type": "json_object"},
        }

        for attempt in range(attempts_budget):
            started = time.monotonic()
            try:
                with httpx.Client(timeout=self._timeout_s, transport=self._transport) as client:
                    response = client.post(url, json=payload, headers=headers)
            except (httpx.TimeoutException, TimeoutError) as exc:
                logger.warning(
                    "OpenAI-compatible request timed out (attempt %d/%d, model=%s)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMTimeoutError(
                    f"OpenAI-compatible request timed out after {attempts_budget} attempts."
                ) from exc
            except (httpx.RequestError, ConnectionError, OSError) as exc:
                logger.warning(
                    "OpenAI-compatible connection error (attempt %d/%d, model=%s, error=%s)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                    type(exc).__name__,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"OpenAI-compatible connection failed after {attempts_budget} attempts."
                ) from exc

            code = response.status_code
            if code == 429:
                logger.warning(
                    "OpenAI-compatible rate limited (attempt %d/%d, model=%s)",
                    attempt + 1,
                    attempts_budget,
                    self._model,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMRateLimitError(
                    f"OpenAI-compatible rate limit exceeded after {attempts_budget} attempts."
                )
            if code in (401, 403, 400, 404, 422):
                raise LLMConfigError(f"OpenAI-compatible provider returned non-retryable HTTP {code}.")
            if code >= 500:
                logger.warning(
                    "OpenAI-compatible HTTP %d (attempt %d/%d, model=%s)",
                    code,
                    attempt + 1,
                    attempts_budget,
                    self._model,
                )
                if attempt + 1 < attempts_budget:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"OpenAI-compatible provider returned HTTP {code} after {attempts_budget} attempts."
                )

            try:
                body = response.json()
            except ValueError as exc:
                raise LLMOutputFormatError("OpenAI-compatible HTTP response was not valid JSON.") from exc

            choices = body.get("choices") if isinstance(body, dict) else None
            raw_text = ""
            if isinstance(choices, list) and choices:
                first_msg = choices[0].get("message") if isinstance(choices[0], dict) else None
                if isinstance(first_msg, dict):
                    content = first_msg.get("content")
                    if isinstance(content, str):
                        raw_text = content
                    elif isinstance(content, list):
                        raw_text = "\n".join(
                            str(part.get("text", ""))
                            for part in content
                            if isinstance(part, dict) and part.get("type") == "text"
                        )

            usage = body.get("usage") if isinstance(body, dict) else {}
            input_tokens = int((usage or {}).get("prompt_tokens") or 0)
            output_tokens = int((usage or {}).get("completion_tokens") or 0)
            used_model = str((body.get("model") if isinstance(body, dict) else None) or self._model)
            duration_ms = round((time.monotonic() - started) * 1000, 1)

            logger.info(
                "llm_call provider=openai_compatible model=%s input_tokens=%d output_tokens=%d duration_ms=%.1f",
                used_model,
                input_tokens,
                output_tokens,
                duration_ms,
            )

            draft = _parse_json_draft(raw_text, provider_label="OpenAI-compatible")
            return LLMResponse(
                draft=draft,
                model=used_model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                attempts_used=attempt + 1,
            )

        raise LLMUpstreamError("OpenAI-compatible request failed unexpectedly.")


def create_llm_client(
    settings: Settings,
    *,
    transport: httpx.BaseTransport | None = None,
) -> LLMClient | None:
    """Instantiate the configured LLMClient (gemini | anthropic | openai_compatible) or None."""
    if not settings.llm_configured:
        return None

    provider = settings.LLM_PROVIDER
    api_key = settings.effective_llm_api_key
    model = settings.effective_llm_model

    if provider == "gemini":
        return GeminiLLMClient(
            api_key=api_key,
            model=model,
            timeout_s=settings.LLM_TIMEOUT_S,
            max_tokens=settings.LLM_MAX_TOKENS,
            max_retries=MAX_LLM_ATTEMPTS_PER_REPORT,
        )
    if provider == "anthropic":
        return AnthropicLLMClient(
            api_key=api_key,
            model=model,
            timeout_s=settings.LLM_TIMEOUT_S,
            max_tokens=settings.LLM_MAX_TOKENS,
            max_retries=MAX_LLM_ATTEMPTS_PER_REPORT,
            transport=transport,
        )
    if provider == "openai_compatible":
        return OpenAICompatibleLLMClient(
            base_url=settings.LLM_BASE_URL,
            api_key=api_key,
            model=model,
            timeout_s=settings.LLM_TIMEOUT_S,
            max_tokens=settings.LLM_MAX_TOKENS,
            max_retries=MAX_LLM_ATTEMPTS_PER_REPORT,
            transport=transport,
        )
    raise LLMConfigError(f"Unsupported LLM_PROVIDER: {provider!r}")
