from __future__ import annotations

import logging

from app.agent.llm_client import (
    LLMClient,
    LLMClientError,
    LLMOutputFormatError,
    MAX_LLM_ATTEMPTS_PER_REPORT,
)
from app.agent.prompts import SYSTEM_PROMPT, build_user_prompt
from app.schemas.insights import InsightGenerationResult, TokenUsage
from app.schemas.report import MonthlyReportData
from app.services.validator import validate_insights

logger = logging.getLogger("pharmacy_agent.insights")

FALLBACK_NOTE = "Automated insights were unavailable this month."


class InsightGenerator:
    """Generate, validate, retry (up to 2x), and safely fall back for monthly report insights."""

    def __init__(
        self,
        llm_client: LLMClient | None,
        *,
        llm_enabled: bool = True,
        max_validation_retries: int = 2,
    ) -> None:
        self._llm_client = llm_client
        self._llm_enabled = llm_enabled
        self._max_validation_retries = max(0, max_validation_retries)

    def generate(self, data: MonthlyReportData) -> InsightGenerationResult:
        """Run insight generation with strict numeric validation and guaranteed fallback."""
        usage = TokenUsage()

        if not self._llm_enabled or self._llm_client is None:
            reason = "LLM is disabled by configuration." if not self._llm_enabled else "LLM client is not configured."
            logger.info("Skipping LLM insight generation for month=%s (%s)", data.report.month, reason)
            return InsightGenerationResult(
                insights=[],
                validation_passed=False,
                fallback_used=True,
                fallback_note=FALLBACK_NOTE,
                llm_model=None,
                token_usage=usage,
                attempts=0,
                rejection_reasons=[reason],
                prompt_sent=None,
            )

        max_total_attempts = min(MAX_LLM_ATTEMPTS_PER_REPORT, 1 + self._max_validation_retries)
        all_reasons: list[str] = []
        retry_feedback: list[str] | None = None
        last_model: str | None = None
        last_prompt: str | None = None
        attempts_used_total = 0

        while attempts_used_total < max_total_attempts:
            attempt = attempts_used_total + 1
            remaining_budget = max_total_attempts - attempts_used_total
            user_prompt = build_user_prompt(data, retry_feedback=retry_feedback)
            last_prompt = user_prompt

            try:
                try:
                    response = self._llm_client.generate_insights(
                        SYSTEM_PROMPT,
                        user_prompt,
                        max_attempts=remaining_budget,  # type: ignore[call-arg]
                    )
                except TypeError:
                    response = self._llm_client.generate_insights(SYSTEM_PROMPT, user_prompt)
            except LLMOutputFormatError as exc:
                attempts_used_total += 1
                # Truncated or malformed JSON output is retryable within the 3-attempt cap
                reason = f"Output format error on attempt {attempt}: {exc}"
                all_reasons.append(reason)
                retry_feedback = [
                    "Your previous response was truncated or did not match the required JSON schema. "
                    "Return a complete, valid JSON object with concise insights."
                ]
                logger.warning(
                    "LLM output format error for month=%s (attempt %d/%d): %s",
                    data.report.month,
                    attempts_used_total,
                    max_total_attempts,
                    exc,
                )
                continue
            except LLMClientError as exc:
                attempts_used_total += 1
                reason = f"LLM error on attempt {attempt}: {type(exc).__name__}: {exc}"
                all_reasons.append(reason)
                logger.warning(
                    "LLM insight call failed for month=%s (attempt %d/%d, error=%s); using fallback.",
                    data.report.month,
                    attempts_used_total,
                    max_total_attempts,
                    type(exc).__name__,
                )
                return InsightGenerationResult(
                    insights=[],
                    validation_passed=False,
                    fallback_used=True,
                    fallback_note=FALLBACK_NOTE,
                    llm_model=last_model,
                    token_usage=usage,
                    attempts=attempts_used_total,
                    rejection_reasons=all_reasons,
                    prompt_sent=last_prompt,
                )

            attempts_used_total += max(1, response.attempts_used)
            last_model = response.model
            usage.add(response.input_tokens, response.output_tokens)

            validation = validate_insights(response.draft, data)
            if validation.passed:
                logger.info(
                    "Insights validated for month=%s (model=%s, attempts=%d/%d, count=%d, tokens=%d)",
                    data.report.month,
                    last_model,
                    attempts_used_total,
                    max_total_attempts,
                    len(response.draft.insights),
                    usage.total_tokens,
                )
                return InsightGenerationResult(
                    insights=response.draft.insights,
                    validation_passed=True,
                    fallback_used=False,
                    fallback_note=None,
                    llm_model=last_model,
                    token_usage=usage,
                    attempts=attempts_used_total,
                    rejection_reasons=all_reasons,
                    prompt_sent=last_prompt,
                )

            retry_feedback = validation.errors
            all_reasons.extend(validation.errors)
            logger.warning(
                "Insights rejected by validator for month=%s (attempts=%d/%d, errors=%d)",
                data.report.month,
                attempts_used_total,
                max_total_attempts,
                len(validation.errors),
            )

        logger.warning(
            "Insights failed validation after %d attempts for month=%s; falling back to numbers-only report.",
            attempts_used_total,
            data.report.month,
        )
        return InsightGenerationResult(
            insights=[],
            validation_passed=False,
            fallback_used=True,
            fallback_note=FALLBACK_NOTE,
            llm_model=last_model,
            token_usage=usage,
            attempts=attempts_used_total,
            rejection_reasons=all_reasons,
            prompt_sent=last_prompt,
        )
