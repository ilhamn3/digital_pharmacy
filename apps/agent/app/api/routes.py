from fastapi import APIRouter, Request, status
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.schemas.health import HealthResponse, ReadyResponse

router = APIRouter()


@router.get("/health", response_model=HealthResponse, tags=["Health"])
async def health_check() -> HealthResponse:
    """Liveness probe confirming the FastAPI process is running."""
    settings = get_settings()
    return HealthResponse(
        status="healthy",
        service="pharmacy-agent",
        environment=settings.APP_ENV,
    )


@router.get("/ready", response_model=ReadyResponse, tags=["Health"])
async def readiness_check(request: Request) -> JSONResponse:
    """Readiness probe verifying internal application initialization.

    External dependencies (Node API, Claude, database, Resend) are only marked
    configured/not_configured/disabled and are never falsely reported as healthy
    without an actual check.
    """
    settings = get_settings()
    is_initialized = bool(getattr(request.app.state, "is_ready", False))

    if not settings.LLM_ENABLED:
        llm_check = "disabled"
    else:
        llm_check = "configured" if settings.llm_configured else "not_configured"

    checks = {
        "app": "ready" if is_initialized else "not_ready",
        "node_api": (
            "configured"
            if (settings.NODE_API_INTERNAL_URL and settings.AGENT_SERVICE_TOKEN)
            else "not_configured"
        ),
        "llm": llm_check,
        "database": "configured" if settings.AGENT_DATABASE_URL else "not_configured",
        "email": "configured" if (settings.EMAIL_PROVIDER_KEY and settings.EMAIL_FROM) else "not_configured",
    }

    overall_status = "ready" if is_initialized else "not_ready"
    http_status = status.HTTP_200_OK if is_initialized else status.HTTP_503_SERVICE_UNAVAILABLE

    payload = ReadyResponse(
        status=overall_status,
        service="pharmacy-agent",
        environment=settings.APP_ENV,
        checks=checks,
    )
    return JSONResponse(status_code=http_status, content=payload.model_dump())
