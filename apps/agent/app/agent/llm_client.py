from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
import json
import logging
import time
from typing import Any

from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types
import httpx
from pydantic import ValidationError

from app.schemas.insights import InsightsDraft

logger = logging.getLogger("pharmacy_agent.llm")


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


class LLMClient(ABC):
    """Abstract interface for generating structured monthly insights."""

    @abstractmethod
    def generate_insights(self, system_prompt: str, user_prompt: str) -> LLMResponse:
        """Invoke the LLM and return a schema-validated InsightsDraft with token usage."""


def _extract_draft(response: Any) -> InsightsDraft:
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
    if not raw_text:
        raise LLMOutputFormatError("Gemini response contained no JSON text or parsed payload.")

    try:
        payload = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise LLMOutputFormatError("Gemini response was not valid JSON.") from exc

    try:
        return InsightsDraft.model_validate(payload)
    except ValidationError as exc:
        raise LLMOutputFormatError(
            f"Gemini JSON output failed schema validation: {exc.error_count()} error(s)"
        ) from exc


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
        max_retries: int = 3,
        backoff_base_s: float = 1.0,
        client: Any | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._api_key = api_key.strip()
        self._model = model.strip()
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens
        self._temperature = temperature
        self._max_retries = max(1, max_retries)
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

    def generate_insights(self, system_prompt: str, user_prompt: str) -> LLMResponse:
        if not self._model:
            raise LLMConfigError("GEMINI_MODEL is not configured.")
        client = self._get_client()

        config = genai_types.GenerateContentConfig(
            system_instruction=system_prompt,
            response_mime_type="application/json",
            response_schema=InsightsDraft,
            max_output_tokens=self._max_tokens,
            temperature=self._temperature,
        )

        for attempt in range(self._max_retries):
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
                        self._max_retries,
                        self._model,
                    )
                    if attempt + 1 < self._max_retries:
                        self._sleep(self._backoff_base_s * (2 ** attempt))
                        continue
                    raise LLMRateLimitError(
                        f"Gemini rate limit exceeded after {self._max_retries} attempts."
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
                    self._max_retries,
                    self._model,
                )
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"Gemini returned HTTP {status_code} after {self._max_retries} attempts."
                ) from exc
            except genai_errors.APIError as exc:
                status_code = getattr(exc, "code", 0) or 0
                if status_code == 429 or status_code >= 500:
                    logger.warning(
                        "Gemini API error HTTP %d (attempt %d/%d, model=%s)",
                        status_code,
                        attempt + 1,
                        self._max_retries,
                        self._model,
                    )
                    if attempt + 1 < self._max_retries:
                        self._sleep(self._backoff_base_s * (2 ** attempt))
                        continue
                    if status_code == 429:
                        raise LLMRateLimitError(
                            f"Gemini rate limit exceeded after {self._max_retries} attempts."
                        ) from exc
                    raise LLMUpstreamError(
                        f"Gemini returned HTTP {status_code} after {self._max_retries} attempts."
                    ) from exc
                raise LLMConfigError(
                    f"Gemini API error HTTP {status_code}."
                ) from exc
            except (httpx.TimeoutException, TimeoutError) as exc:
                logger.warning(
                    "Gemini request timed out (attempt %d/%d, model=%s, timeout_s=%.1f)",
                    attempt + 1,
                    self._max_retries,
                    self._model,
                    self._timeout_s,
                )
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMTimeoutError(
                    f"Gemini request timed out after {self._max_retries} attempts."
                ) from exc
            except (httpx.RequestError, ConnectionError, OSError) as exc:
                logger.warning(
                    "Gemini connection error (attempt %d/%d, model=%s, error=%s)",
                    attempt + 1,
                    self._max_retries,
                    self._model,
                    type(exc).__name__,
                )
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"Gemini connection failed after {self._max_retries} attempts."
                ) from exc

            duration_ms = round((time.monotonic() - started) * 1000, 1)
            usage = getattr(response, "usage_metadata", None)
            input_tokens = int(getattr(usage, "prompt_token_count", 0) or 0)
            output_tokens = int(getattr(usage, "candidates_token_count", 0) or 0)
            used_model = str(getattr(response, "model_version", None) or self._model)

            logger.info(
                "llm_call model=%s input_tokens=%d output_tokens=%d duration_ms=%.1f",
                used_model,
                input_tokens,
                output_tokens,
                duration_ms,
            )

            draft = _extract_draft(response)
            return LLMResponse(
                draft=draft,
                model=used_model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
            )

        raise LLMUpstreamError("Gemini request failed unexpectedly.")
