from functools import lru_cache
from typing import Literal
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Service configuration loaded strictly from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "Pharmacy AI Reporting Service"
    APP_ENV: Literal["development", "test", "production"] = "development"
    APP_HOST: str = "0.0.0.0"
    APP_PORT: int = 8000

    OPENAI_API_KEY: str = ""
    OPENAI_MODEL: str = ""

    NODE_API_INTERNAL_URL: str = ""

    LOG_LEVEL: str = "INFO"
    TIMEZONE: str = "Asia/Colombo"

    EMAIL_API_KEY: str = ""
    EMAIL_FROM: str = ""


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
