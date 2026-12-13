from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
import json
import logging
import time
from typing import Any

import anthropic
from pydantic import ValidationError

from app.schemas.insights import InsightsDraft

logger = logging.getLogger("pharmacy_agent.llm")

INSIGHTS_TOOL_NAME = "submit_monthly_insights"

INSIGHTS_TOOL_SCHEMA: dict[str, Any] = {
    "name": INSIGHTS_TOOL_NAME,
    "description": (
        "Submit 3 to 5 structured business insights for the monthly pharmacy report. "
        "Every number mentioned must come from <report_data>, and every referencedMetrics "
        "entry must be an exact dot-path present in <report_data>."
    ),
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["insights"],
        "properties": {
            "insights": {
                "type": "array",
                "minItems": 1,
                "maxItems": 8,
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["title", "text", "referencedMetrics"],
                    "properties": {
                        "title": {"type": "string", "minLength": 3, "maxLength": 160},
                        "text": {"type": "string", "minLength": 10, "maxLength": 1200},
                        "referencedMetrics": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 12,
                            "items": {"type": "string"},
                        },
                    },
                },
            }
        },
    },
}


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


def _extract_draft_payload(message: Any) -> dict[str, Any]:
    """Extract the structured insights dict from a tool_use block (or JSON text fallback)."""
    content_blocks = getattr(message, "content", None) or []

    for block in content_blocks:
        if getattr(block, "type", None) == "tool_use" and getattr(block, "name", None) == INSIGHTS_TOOL_NAME:
            payload = getattr(block, "input", None)
            if isinstance(payload, dict):
                return payload

    # Fallback: if a mock or model returned raw JSON in a text block
    for block in content_blocks:
        if getattr(block, "type", None) == "text":
            raw_text = (getattr(block, "text", None) or "").strip()
            if raw_text.startswith("{"):
                try:
                    parsed = json.loads(raw_text)
                    if isinstance(parsed, dict):
                        return parsed
                except json.JSONDecodeError:
                    pass

    raise LLMOutputFormatError(
        f"Claude response did not contain a valid '{INSIGHTS_TOOL_NAME}' tool_use block."
    )


class AnthropicLLMClient(LLMClient):
    """Anthropic Messages API client with tool use, timeout, max_tokens, and retry backoff."""

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        timeout_s: float = 60.0,
        max_tokens: int = 4096,
        max_retries: int = 3,
        backoff_base_s: float = 1.0,
        client: Any | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._api_key = api_key.strip()
        self._model = model.strip()
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens
        self._max_retries = max(1, max_retries)
        self._backoff_base_s = backoff_base_s
        self._client = client
        self._sleep = sleep_fn

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        if not self._api_key:
            raise LLMConfigError("ANTHROPIC_API_KEY is not configured.")
        if not self._model:
            raise LLMConfigError("ANTHROPIC_MODEL is not configured.")
        self._client = anthropic.Anthropic(
            api_key=self._api_key,
            timeout=self._timeout_s,
            max_retries=0,  # retries are handled explicitly below for observability & testability
        )
        return self._client

    def _is_retryable_status(self, exc: anthropic.APIStatusError) -> bool:
        status = getattr(exc, "status_code", 0) or 0
        return status == 429 or status >= 500

    def generate_insights(self, system_prompt: str, user_prompt: str) -> LLMResponse:
        if not self._model:
            raise LLMConfigError("ANTHROPIC_MODEL is not configured.")
        client = self._get_client()

        for attempt in range(self._max_retries):
            started = time.monotonic()
            try:
                message = client.messages.create(
                    model=self._model,
                    max_tokens=self._max_tokens,
                    system=system_prompt,
                    messages=[{"role": "user", "content": user_prompt}],
                    tools=[INSIGHTS_TOOL_SCHEMA],
                    tool_choice={"type": "tool", "name": INSIGHTS_TOOL_NAME},
                )
            except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as exc:
                raise LLMConfigError(
                    f"Anthropic authentication/permission failed: {type(exc).__name__}"
                ) from exc
            except anthropic.BadRequestError as exc:
                raise LLMConfigError(
                    f"Anthropic rejected request parameters: {type(exc).__name__}"
                ) from exc
            except anthropic.RateLimitError as exc:
                logger.warning(
                    "Anthropic rate limited (attempt %d/%d, model=%s)",
                    attempt + 1,
                    self._max_retries,
                    self._model,
                )
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMRateLimitError(
                    f"Anthropic rate limit exceeded after {self._max_retries} attempts."
                ) from exc
            except (anthropic.APITimeoutError, TimeoutError) as exc:
                logger.warning(
                    "Anthropic request timed out (attempt %d/%d, model=%s, timeout_s=%.1f)",
                    attempt + 1,
                    self._max_retries,
                    self._model,
                    self._timeout_s,
                )
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMTimeoutError(
                    f"Anthropic request timed out after {self._max_retries} attempts."
                ) from exc
            except anthropic.APIConnectionError as exc:
                logger.warning(
                    "Anthropic connection error (attempt %d/%d, model=%s)",
                    attempt + 1,
                    self._max_retries,
                    self._model,
                )
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise LLMUpstreamError(
                    f"Anthropic connection failed after {self._max_retries} attempts."
                ) from exc
            except anthropic.APIStatusError as exc:
                status_code = getattr(exc, "status_code", 0) or 0
                if self._is_retryable_status(exc):
                    logger.warning(
                        "Anthropic upstream HTTP %d (attempt %d/%d, model=%s)",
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
                            f"Anthropic rate limit exceeded after {self._max_retries} attempts."
                        ) from exc
                    raise LLMUpstreamError(
                        f"Anthropic returned HTTP {status_code} after {self._max_retries} attempts."
                    ) from exc
                raise LLMConfigError(
                    f"Anthropic returned non-retryable HTTP {status_code}."
                ) from exc

            duration_ms = round((time.monotonic() - started) * 1000, 1)
            usage = getattr(message, "usage", None)
            input_tokens = int(getattr(usage, "input_tokens", 0) or 0)
            output_tokens = int(getattr(usage, "output_tokens", 0) or 0)
            used_model = str(getattr(message, "model", None) or self._model)

            logger.info(
                "llm_call model=%s input_tokens=%d output_tokens=%d duration_ms=%.1f",
                used_model,
                input_tokens,
                output_tokens,
                duration_ms,
            )

            raw_payload = _extract_draft_payload(message)
            try:
                draft = InsightsDraft.model_validate(raw_payload)
            except ValidationError as exc:
                raise LLMOutputFormatError(
                    f"Claude tool output failed schema validation: {exc.error_count()} error(s)"
                ) from exc

            return LLMResponse(
                draft=draft,
                model=used_model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
            )

        raise LLMUpstreamError("Anthropic request failed unexpectedly.")
