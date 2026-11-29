from typing import Literal
from pydantic import BaseModel


class HealthResponse(BaseModel):
    """Liveness response schema for GET /health."""

    status: Literal["healthy"]
    service: str
    environment: str


class ReadyResponse(BaseModel):
    """Readiness response schema for GET /ready."""

    status: Literal["ready", "not_ready"]
    service: str
    environment: str
    checks: dict[str, str]
