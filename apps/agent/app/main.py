from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import logging
from typing import AsyncIterator

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.agent.llm_client import create_llm_client
from app.api.routes import router as api_router
from app.config import Settings, get_settings
from app.scheduler.monthly_scheduler import MonthlyReportScheduler
from app.services.audit_client import HttpAuditClient
from app.services.email_service import EmailDeliveryService, ResendProvider
from app.services.expiry_alerts_service import (
    ExpiryAlertsService,
    FileExpiryAlertStateStore,
    HttpExpiryAlertsDataSource,
)
from app.services.insight_generator import InsightGenerator
from app.services.pdf_generator import ReportPdfGenerator
from app.services.report_builder import ReportBuilder
from app.services.report_data import HttpReportDataSource
from app.services.report_log_repo import PostgresReportLogRepository
from app.services.report_service import ReportService


class JsonLogFormatter(logging.Formatter):
    """Structured JSON log formatter."""

    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": self.formatTime(record, self.datefmt),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload, default=str)


def configure_logging(log_level: str) -> logging.Logger:
    """Configure root structured logging."""
    level = getattr(logging, log_level.upper(), logging.INFO)
    handler = logging.StreamHandler()
    handler.setFormatter(JsonLogFormatter())

    root_logger = logging.getLogger()
    root_logger.handlers.clear()
    root_logger.addHandler(handler)
    root_logger.setLevel(level)

    return logging.getLogger("pharmacy_agent")


def build_runtime_services(
    settings: Settings,
) -> tuple[PostgresReportLogRepository, ReportService, ExpiryAlertsService, MonthlyReportScheduler] | None:
    """Build production services and scheduler when required env vars are set."""
    if not (settings.AGENT_DATABASE_URL and settings.node_api_configured):
        return None

    repo = PostgresReportLogRepository(settings.AGENT_DATABASE_URL)
    data_source = HttpReportDataSource(
        base_url=settings.NODE_API_INTERNAL_URL,
        service_token=settings.AGENT_SERVICE_TOKEN,
    )
    builder = ReportBuilder(data_source)

    llm_client = create_llm_client(settings)
    insight_generator = InsightGenerator(llm_client, llm_enabled=settings.LLM_ENABLED)
    pdf_generator = ReportPdfGenerator()
    audit_client = HttpAuditClient(
        base_url=settings.NODE_API_INTERNAL_URL,
        service_token=settings.AGENT_SERVICE_TOKEN,
    )
    secrets = tuple(
        s
        for s in (
            settings.EMAIL_PROVIDER_KEY,
            settings.AGENT_SERVICE_TOKEN,
            settings.GEMINI_API_KEY,
            settings.ANTHROPIC_API_KEY,
            settings.LLM_API_KEY,
            settings.AGENT_DATABASE_URL,
        )
        if s
    )
    email_service = EmailDeliveryService(
        ResendProvider(api_key=settings.EMAIL_PROVIDER_KEY),
        from_address=settings.EMAIL_FROM,
        send_mode=settings.EMAIL_SEND_MODE,
        log_store=repo,
        audit_client=audit_client,
        secrets_to_redact=secrets,
    )
    report_service = ReportService(
        report_builder=builder,
        insight_generator=insight_generator,
        pdf_generator=pdf_generator,
        email_service=email_service,
        repository=repo,
        reports_dir=settings.REPORTS_DIR,
        audit_client=audit_client,
        secrets_to_redact=secrets,
    )
    expiry_alerts_service = ExpiryAlertsService(
        data_source=HttpExpiryAlertsDataSource(
            base_url=settings.NODE_API_INTERNAL_URL,
            service_token=settings.AGENT_SERVICE_TOKEN,
        ),
        email_service=email_service,
        repository=repo,
        state_store=FileExpiryAlertStateStore(settings.REPORTS_DIR),
        audit_client=audit_client,
        secrets_to_redact=secrets,
    )
    scheduler = MonthlyReportScheduler(
        report_service=report_service,
        repository=repo,
        email_service=email_service,
        expiry_alerts_service=expiry_alerts_service,
    )
    return repo, report_service, expiry_alerts_service, scheduler


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Manage startup, production LLM safety gate, missed-run detection, scheduler, and shutdown."""
    settings = get_settings()
    logger = configure_logging(settings.LOG_LEVEL)
    settings.validate_production_llm_safety()
    app.state.reports_dir = settings.REPORTS_DIR

    scheduler: MonthlyReportScheduler | None = None
    if getattr(app.state, "report_service", None) is None and settings.APP_ENV != "test":
        built = build_runtime_services(settings)
        if built is not None:
            repo, report_service, expiry_alerts_service, scheduler = built
            app.state.report_repo = repo
            app.state.report_service = report_service
            app.state.expiry_alerts_service = expiry_alerts_service
            app.state.scheduler = scheduler

    if scheduler is not None and settings.SCHEDULER_ENABLED:
        scheduler.start()
        try:
            await asyncio.to_thread(scheduler.check_and_run_missed)
        except Exception as exc:
            logger.warning("Startup missed-run check encountered an error: %s", type(exc).__name__)

    app.state.is_ready = True
    logger.info(
        "Starting %s (env=%s, timezone=%s, llm_enabled=%s, provider=%s, model=%s, scheduler=%s)",
        settings.APP_NAME,
        settings.APP_ENV,
        settings.SHOP_TZ,
        settings.LLM_ENABLED,
        settings.LLM_PROVIDER,
        settings.effective_llm_model,
        bool(scheduler is not None and settings.SCHEDULER_ENABLED),
    )
    try:
        yield
    finally:
        if scheduler is not None:
            scheduler.shutdown()
        app.state.is_ready = False
        logger.info("Shutting down %s", settings.APP_NAME)


def create_app() -> FastAPI:
    """Application factory for Pharmacy AI Reporting Service."""
    settings = get_settings()
    app = FastAPI(
        title=settings.APP_NAME,
        version="1.0.0",
        lifespan=lifespan,
    )
    app.state.is_ready = False
    app.state.report_service = None
    app.state.report_repo = None
    app.state.expiry_alerts_service = None
    app.state.scheduler = None
    app.state.reports_dir = settings.REPORTS_DIR

    app.include_router(api_router)

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        _request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={
                "error": "VALIDATION_ERROR",
                "message": "Request validation failed",
                "details": exc.errors(),
            },
        )

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(
        _request: Request,
        exc: Exception,
    ) -> JSONResponse:
        logging.getLogger("pharmacy_agent").exception("Unhandled exception: %s", type(exc).__name__)
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={
                "error": "INTERNAL_ERROR",
                "message": "An unexpected error occurred",
            },
        )

    return app


app = create_app()
