from __future__ import annotations

import asyncio
import hashlib
import hmac
from pathlib import Path
import re

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.config import get_settings
from app.schemas.health import HealthResponse, ReadyResponse
from app.services.email_service import validate_email_address, EmailValidationError
from app.services.expiry_alerts_service import ExpiryAlertRunResult, ExpiryAlertsService
from app.services.report_data import (
    MIN_SERVICE_TOKEN_LEN,
    PERIOD_MONTH_RE,
    previous_completed_colombo_month,
    validate_period_month,
)
from app.services.report_log_repo import ReportLogRepository, parse_pdf_path_or_hash
from app.services.report_service import ReportRunResult, ReportService

router = APIRouter()

_SAFE_REPORT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _sha256_bytes(value: str) -> bytes:
    return hashlib.sha256(value.encode("utf-8")).digest()


def require_service_token(request: Request) -> None:
    """Validate `Authorization: Bearer <AGENT_SERVICE_TOKEN>` in constant time.

    Mirrors Node's requireAgentToken:
    - Token unset or < 32 chars -> 503 SERVICE_UNAVAILABLE
    - Missing/malformed/wrong token -> 401 UNAUTHORIZED
    """
    settings = get_settings()
    expected = settings.AGENT_SERVICE_TOKEN.strip()
    if len(expected) < MIN_SERVICE_TOKEN_LEN:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": "INTERNAL_API_DISABLED",
                "message": "AGENT_SERVICE_TOKEN is not configured (minimum 32 characters).",
            },
        )

    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"error": "UNAUTHORIZED", "message": "Missing or invalid service token."},
        )

    provided = auth_header[len("Bearer ") :].strip()
    if not provided or not hmac.compare_digest(_sha256_bytes(provided), _sha256_bytes(expected)):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"error": "UNAUTHORIZED", "message": "Missing or invalid service token."},
        )


class MonthlyJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    month: str | None = Field(default=None, description="YYYY-MM Colombo calendar month")
    force: bool = False


class TestJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    month: str | None = Field(default=None, description="YYYY-MM Colombo calendar month")
    email: str = Field(min_length=3, max_length=254)


class JobRunResponse(BaseModel):
    status: str
    period_month: str
    report_log_id: str | None = None
    is_test: bool = False
    forced: bool = False
    fallback_used: bool = False
    validation_passed: bool | None = None
    recipient_count: int = 0
    pdf_sha256: str | None = None
    error: str | None = None


class ExpiryAlertsJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    force: bool = False


class ExpiryAlertsTestJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    email: str = Field(min_length=3, max_length=254)


class ExpiryAlertsJobResponse(BaseModel):
    status: str
    week_key: str
    as_of: str | None = None
    total_items: int = 0
    is_test: bool = False
    forced: bool = False
    recipient_count: int = 0
    error: str | None = None


def _get_expiry_alerts_service(request: Request) -> ExpiryAlertsService:
    service = getattr(request.app.state, "expiry_alerts_service", None)
    if service is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": "SERVICE_NOT_CONFIGURED",
                "message": "Expiry alerts service dependencies are not configured.",
            },
        )
    return service


def _expiry_result_to_response(result: ExpiryAlertRunResult) -> JSONResponse:
    body = ExpiryAlertsJobResponse(
        status=result.status,
        week_key=result.week_key,
        as_of=result.as_of,
        total_items=result.total_items,
        is_test=result.is_test,
        forced=result.forced,
        recipient_count=result.recipient_count,
        error=result.error,
    ).model_dump()

    if result.status == "skipped_locked":
        return JSONResponse(status_code=status.HTTP_409_CONFLICT, content=body)
    if result.status == "failed":
        return JSONResponse(status_code=status.HTTP_502_BAD_GATEWAY, content=body)
    return JSONResponse(status_code=status.HTTP_200_OK, content=body)


def _get_report_service(request: Request) -> ReportService:
    service = getattr(request.app.state, "report_service", None)
    if service is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": "SERVICE_NOT_CONFIGURED",
                "message": "Report service dependencies are not configured.",
            },
        )
    return service


def _get_report_repo(request: Request) -> ReportLogRepository:
    repo = getattr(request.app.state, "report_repo", None)
    if repo is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": "SERVICE_NOT_CONFIGURED",
                "message": "Report repository is not configured.",
            },
        )
    return repo


def _result_to_response(result: ReportRunResult) -> JSONResponse:
    body = JobRunResponse(
        status=result.status,
        period_month=result.period_month,
        report_log_id=result.report_log_id,
        is_test=result.is_test,
        forced=result.forced,
        fallback_used=result.fallback_used,
        validation_passed=result.validation_passed,
        recipient_count=result.recipient_count,
        pdf_sha256=result.pdf_sha256,
        error=result.error,
    ).model_dump()

    if result.status == "skipped_locked":
        return JSONResponse(status_code=status.HTTP_409_CONFLICT, content=body)
    if result.status == "failed":
        return JSONResponse(status_code=status.HTTP_502_BAD_GATEWAY, content=body)
    return JSONResponse(status_code=status.HTTP_200_OK, content=body)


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

    External dependencies (Node API, Gemini, database, Resend) are only marked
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
        "node_api": "configured" if settings.node_api_configured else "not_configured",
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


@router.post(
    "/jobs/monthly",
    response_model=JobRunResponse,
    dependencies=[Depends(require_service_token)],
    tags=["Jobs"],
)
async def trigger_monthly_job(payload: MonthlyJobRequest, request: Request) -> JSONResponse:
    """Trigger the monthly report job for a Colombo calendar month (service token only)."""
    target_month = payload.month or previous_completed_colombo_month()
    try:
        validate_period_month(target_month)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "VALIDATION_ERROR", "message": str(exc)},
        ) from exc

    service = _get_report_service(request)
    result = await asyncio.to_thread(service.run_month, target_month, force=payload.force)
    return _result_to_response(result)


@router.post(
    "/jobs/test",
    response_model=JobRunResponse,
    dependencies=[Depends(require_service_token)],
    tags=["Jobs"],
)
async def trigger_test_job(payload: TestJobRequest, request: Request) -> JSONResponse:
    """Send a test report to a single address without affecting scheduled idempotency."""
    target_month = payload.month or previous_completed_colombo_month()
    try:
        validate_period_month(target_month)
        validated_email = validate_email_address(payload.email)
    except (ValueError, EmailValidationError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "VALIDATION_ERROR", "message": str(exc)},
        ) from exc

    service = _get_report_service(request)
    result = await asyncio.to_thread(
        service.run_month,
        target_month,
        force=True,
        test_recipient=validated_email,
    )
    return _result_to_response(result)


@router.post(
    "/jobs/expiry-alerts",
    response_model=ExpiryAlertsJobResponse,
    dependencies=[Depends(require_service_token)],
    tags=["Jobs"],
)
async def trigger_expiry_alerts_job(payload: ExpiryAlertsJobRequest, request: Request) -> JSONResponse:
    """Trigger the weekly expiry & supplier-return alert email (service token only)."""
    service = _get_expiry_alerts_service(request)
    result = await asyncio.to_thread(service.run_weekly, force=payload.force)
    return _expiry_result_to_response(result)


@router.post(
    "/jobs/expiry-alerts/test",
    response_model=ExpiryAlertsJobResponse,
    dependencies=[Depends(require_service_token)],
    tags=["Jobs"],
)
async def trigger_expiry_alerts_test_job(
    payload: ExpiryAlertsTestJobRequest,
    request: Request,
) -> JSONResponse:
    """Send a test expiry-alert email to a single address without affecting weekly idempotency."""
    try:
        validated_email = validate_email_address(payload.email)
    except EmailValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "VALIDATION_ERROR", "message": str(exc)},
        ) from exc

    service = _get_expiry_alerts_service(request)
    result = await asyncio.to_thread(service.run_weekly, force=True, test_recipient=validated_email)
    return _expiry_result_to_response(result)


@router.get(
    "/reports/{report_id}/pdf",
    dependencies=[Depends(require_service_token)],
    tags=["Reports"],
)
async def download_report_pdf(report_id: str, request: Request) -> FileResponse:
    """Stream a generated report PDF by report_logs ID (service token only)."""
    if not _SAFE_REPORT_ID_RE.match(report_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"error": "VALIDATION_ERROR", "message": "Invalid report ID."},
        )

    repo = _get_report_repo(request)
    record = await asyncio.to_thread(repo.get_report_log, report_id)
    if record is None or not record.pdf_path_or_hash:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"error": "NOT_FOUND", "message": "Report PDF not found."},
        )

    rel_path, _ = parse_pdf_path_or_hash(record.pdf_path_or_hash)
    if not rel_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"error": "NOT_FOUND", "message": "Report PDF path unavailable."},
        )

    settings = get_settings()
    reports_root = Path(getattr(request.app.state, "reports_dir", settings.REPORTS_DIR)).resolve()
    pdf_path = (reports_root / rel_path).resolve()

    if reports_root not in pdf_path.parents or not pdf_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"error": "NOT_FOUND", "message": "Report PDF file does not exist on disk."},
        )

    filename_month = record.period_month if PERIOD_MONTH_RE.match(record.period_month) else "report"
    return FileResponse(
        path=str(pdf_path),
        media_type="application/pdf",
        filename=f"monthly-report-{filename_month}.pdf",
        headers={"Cache-Control": "no-store"},
    )
