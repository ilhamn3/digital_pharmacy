from functools import lru_cache
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Service configuration loaded strictly from environment variables.

    Secrets (GEMINI_API_KEY, AGENT_SERVICE_TOKEN, EMAIL_PROVIDER_KEY,
    AGENT_DATABASE_URL) must only ever come from the environment. Never log them.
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

    # LLM (Google Gemini). The model is pinned here and logged per report.
    LLM_ENABLED: bool = True
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-3.5-flash-lite"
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

    # Monthly scheduler (1st of month at 06:00 Asia/Colombo).
    SCHEDULER_ENABLED: bool = True

    @property
    def llm_configured(self) -> bool:
        return self.LLM_ENABLED and bool(self.GEMINI_API_KEY and self.GEMINI_MODEL)

    @property
    def node_api_configured(self) -> bool:
        """Node /api/internal/reports/* requires a token of at least 32 characters."""
        return bool(self.NODE_API_INTERNAL_URL) and len(self.AGENT_SERVICE_TOKEN.strip()) >= 32


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
