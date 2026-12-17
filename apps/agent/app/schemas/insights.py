from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


class StrictInsightModel(BaseModel):
    """Base schema for structured LLM insight payloads."""

    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        alias_generator=to_camel,
        populate_by_name=True,
    )


class InsightItem(StrictInsightModel):
    """One business insight tied to specific computed metrics in the monthly report."""

    title: str = Field(min_length=3, max_length=160)
    text: str = Field(min_length=10, max_length=1200)
    referenced_metrics: list[str] = Field(min_length=1, max_length=12)


class InsightsDraft(StrictInsightModel):
    """Structured JSON draft returned by the LLM before numeric validation."""

    insights: list[InsightItem] = Field(min_length=1, max_length=8)


class TokenUsage(BaseModel):
    """Accumulated LLM token usage across attempts for a single report run."""

    model_config = ConfigDict(extra="forbid")

    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
    total_tokens: int = Field(default=0, ge=0)
    calls: int = Field(default=0, ge=0)

    def add(self, input_tokens: int, output_tokens: int) -> None:
        self.input_tokens += max(0, input_tokens)
        self.output_tokens += max(0, output_tokens)
        self.total_tokens = self.input_tokens + self.output_tokens
        self.calls += 1


class InsightGenerationResult(BaseModel):
    """Outcome of InsightGenerator (either validated insights or safe fallback)."""

    model_config = ConfigDict(extra="forbid")

    insights: list[InsightItem] = Field(default_factory=list)
    validation_passed: bool
    fallback_used: bool
    fallback_note: str | None = None
    llm_model: str | None = None
    token_usage: TokenUsage = Field(default_factory=TokenUsage)
    attempts: int = Field(default=0, ge=0)
    rejection_reasons: list[str] = Field(default_factory=list)
    prompt_sent: str | None = None
