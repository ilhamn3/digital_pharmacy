from functools import lru_cache
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Service configuration loaded strictly from environment variables.

    Secrets (GEMINI_API_KEY, ANTHROPIC_API_KEY, LLM_API_KEY, AGENT_SERVICE_TOKEN,
    EMAIL_PROVIDER_KEY, AGENT_DATABASE_URL) must only ever come from the environment.
    Never log them.
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "Pharmacy AI Reporting Service"
    APP_ENV: Literal["development", "test", "production"] = "development"
    APP_HOST: str = "0.0.0.0"
    APP_PORT: int = 8000
    LOG_LEVEL: str = "INFO"

    # Business timezone: report periods are Colombo calendar months.
    SHOP_TZ: str = "Asia/Colombo"

    # LLM configuration (multi-provider behind one interface: gemini | anthropic | openai_compatible).
    LLM_ENABLED: bool = True
    LLM_PROVIDER: Literal["gemini", "anthropic", "openai_compatible"] = "gemini"
    LLM_API_KEY: str = ""
    LLM_MODEL: str = ""
    LLM_BASE_URL: str = ""
    # Production safety gate: in APP_ENV=production with LLM_ENABLED=true, the agent refuses to
    # start unless LLM_ALLOW_FREE_TIER_DATA=true explicitly acknowledges that only a paid, billed
    # key (no free/trial training tiers) is configured for real pharmacy data.
    LLM_ALLOW_FREE_TIER_DATA: bool = False

    # Provider-specific defaults / backwards-compatible env vars
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-3.5-flash-lite"
    ANTHROPIC_API_KEY: str = ""
    ANTHROPIC_MODEL: str = "claude-sonnet-4-20250514"

    LLM_TIMEOUT_S: float = Field(default=60.0, gt=0, le=600)
    LLM_MAX_TOKENS: int = Field(default=4096, ge=256, le=64000)

    # Report numbers come from the Node API's internal endpoints (Phase 2 services).
    NODE_API_INTERNAL_URL: str = ""
    AGENT_SERVICE_TOKEN: str = ""

    # Agent DB role: SELECT on settings, read/write on report_logs only.
    AGENT_DATABASE_URL: str = ""

    # Email delivery (Resend) & PDF storage.
    EMAIL_PROVIDER_KEY: str = ""
    EMAIL_FROM: str = ""
    EMAIL_SEND_MODE: Literal["individual", "to_cc"] = "individual"
    REPORTS_DIR: str = "/data/reports"

    # Scheduler (monthly days 1-5 06:00 Asia/Colombo + weekly expiry alerts Mon 08:00 Asia/Colombo).
    # Production env templates default this to false until go-live verification is complete.
    SCHEDULER_ENABLED: bool = True

    @property
    def effective_llm_api_key(self) -> str:
        if self.LLM_PROVIDER == "gemini":
            return (self.LLM_API_KEY or self.GEMINI_API_KEY).strip()
        if self.LLM_PROVIDER == "anthropic":
            return (self.LLM_API_KEY or self.ANTHROPIC_API_KEY).strip()
        return self.LLM_API_KEY.strip()

    @property
    def effective_llm_model(self) -> str:
        if self.LLM_MODEL.strip():
            return self.LLM_MODEL.strip()
        if self.LLM_PROVIDER == "gemini":
            return self.GEMINI_MODEL.strip()
        if self.LLM_PROVIDER == "anthropic":
            return self.ANTHROPIC_MODEL.strip()
        return ""

    @property
    def llm_configured(self) -> bool:
        if not self.LLM_ENABLED:
            return False
        if not (self.effective_llm_api_key and self.effective_llm_model):
            return False
        if self.LLM_PROVIDER == "openai_compatible":
            return bool(self.LLM_BASE_URL.strip())
        return True

    def validate_production_llm_safety(self) -> None:
        """Refuse to start in production with an LLM enabled unless explicitly acknowledged."""
        if self.APP_ENV == "production" and self.LLM_ENABLED and not self.LLM_ALLOW_FREE_TIER_DATA:
            raise RuntimeError(
                "Refusing to start in production with LLM_ENABLED=true while LLM_ALLOW_FREE_TIER_DATA=false. "
                "Free or trial LLM tiers may use prompts for training or forbid production use; "
                "confirm a paid, billed API key is configured and set LLM_ALLOW_FREE_TIER_DATA=true "
                "(or set LLM_ENABLED=false for numbers-only reports)."
            )

    @property
    def node_api_configured(self) -> bool:
        """Node /api/internal/reports/* requires a token of at least 32 characters."""
        return bool(self.NODE_API_INTERNAL_URL) and len(self.AGENT_SERVICE_TOKEN.strip()) >= 32


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
