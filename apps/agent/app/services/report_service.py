from __future__ import annotations

from dataclasses import dataclass
from datetime import date
import logging
from pathlib import Path
from typing import Literal
from uuid import uuid4

from app.services.audit_client import AuditClient, AuditClientError
from app.services.email_service import (
    EmailDeliveryService,
    EmailValidationError,
    compute_recipients_hash,
    redact_secrets,
    validate_recipients,
)
from app.services.insight_generator import InsightGenerator
from app.services.pdf_generator import ReportPdfGenerator
from app.services.report_builder import ReportBuilder
from app.services.report_data import validate_period_month
from app.services.report_log_repo import (
    ReportLogRepository,
    format_pdf_path_or_hash,
)

logger = logging.getLogger("pharmacy_agent.report_service")

RunStatus = Literal["sent", "skipped_already_sent", "skipped_locked", "failed"]


@dataclass(frozen=True)
class ReportRunResult:
    """Outcome of one ReportService.run_month execution."""

    status: RunStatus
    period_month: str
    report_log_id: str | None = None
    is_test: bool = False
    forced: bool = False
    fallback_used: bool = False
    validation_passed: bool | None = None
    recipient_count: int = 0
    pdf_sha256: str | None = None
    pdf_path: Path | None = None
    error: str | None = None


class ReportService:
    """End-to-end monthly report pipeline with advisory locking, idempotency, and audit logging."""

    def __init__(
        self,
        *,
        report_builder: ReportBuilder,
        insight_generator: InsightGenerator,
        pdf_generator: ReportPdfGenerator,
        email_service: EmailDeliveryService,
        repository: ReportLogRepository,
        reports_dir: Path | str,
        audit_client: AuditClient | None = None,
        today_colombo: date | None = None,
        secrets_to_redact: tuple[str, ...] = (),
    ) -> None:
        self._builder = report_builder
        self._insights = insight_generator
        self._pdf = pdf_generator
        self._email = email_service
        self._repo = repository
        self._reports_dir = Path(reports_dir)
        self._audit = audit_client
        self._today_colombo = today_colombo
        self._secrets = secrets_to_redact

    def _emit_generated_audit(self, log_id: str, period_month: str, *, fallback_used: bool, is_test: bool) -> None:
        if self._audit is None:
            return
        try:
            self._audit.emit(
                "REPORT_GENERATED",
                log_id,
                details={
                    "periodMonth": period_month,
                    "fallbackUsed": fallback_used,
                    "isTest": is_test,
                },
                entity="report_log",
            )
        except AuditClientError as exc:
            logger.warning("Failed to post REPORT_GENERATED audit event for %s: %s", log_id, exc)

    def run_month(
        self,
        period_month: str,
        *,
        force: bool = False,
        test_recipient: str | None = None,
    ) -> ReportRunResult:
        """Execute the full monthly report job for YYYY-MM with idempotency and advisory lock."""
        validate_period_month(period_month, today_colombo=self._today_colombo)
        is_test = test_recipient is not None

        with self._repo.acquire_month_lock(period_month) as acquired:
            if not acquired:
                logger.info("Skipping month=%s because another run holds the advisory lock.", period_month)
                return ReportRunResult(
                    status="skipped_locked",
                    period_month=period_month,
                    is_test=is_test,
                    forced=force,
                )

            raw_recipients = [test_recipient] if is_test else self._repo.get_report_recipients()
            try:
                recipients = validate_recipients(raw_recipients)
            except EmailValidationError as exc:
                safe_error = redact_secrets(str(exc), self._secrets)
                log_id = self._repo.create_pending_log(
                    period_month=period_month,
                    recipients=raw_recipients,
                    recipients_hash="empty",
                    forced=force,
                    is_test=is_test,
                )
                self._repo.mark_failed(log_id, error=safe_error)
                if self._audit is not None:
                    try:
                        self._audit.emit(
                            "REPORT_SEND_FAILED",
                            log_id,
                            details={"periodMonth": period_month, "error": safe_error},
                            entity="report_log",
                        )
                    except AuditClientError:
                        pass
                return ReportRunResult(
                    status="failed",
                    period_month=period_month,
                    report_log_id=log_id,
                    is_test=is_test,
                    forced=force,
                    recipient_count=0,
                    error=safe_error,
                )

            recipients_hash = compute_recipients_hash(recipients)
            existing_sent_id = (
                None if is_test else self._repo.find_sent_report_id(period_month, recipients_hash)
            )

            # Idempotency: skip if a non-test sent row already exists for (month, recipients) unless forced
            if existing_sent_id is not None and not force:
                logger.info(
                    "Skipping month=%s (already sent under report_log=%s).",
                    period_month,
                    existing_sent_id,
                )
                return ReportRunResult(
                    status="skipped_already_sent",
                    period_month=period_month,
                    report_log_id=existing_sent_id,
                    is_test=False,
                    forced=False,
                    recipient_count=len(recipients),
                )

            # When force=True on an already-sent month, reuse existing_sent_id on success to respect
            # the partial unique index uq_report_logs_period_recipients_sent without losing history.
            reusing_sent_row = existing_sent_id is not None and force and not is_test
            if reusing_sent_row:
                log_id = existing_sent_id
                artifact_id = str(uuid4())
            else:
                log_id = self._repo.create_pending_log(
                    period_month=period_month,
                    recipients=recipients,
                    recipients_hash=recipients_hash,
                    forced=force,
                    is_test=is_test,
                )
                artifact_id = log_id

            try:
                report_data = self._builder.build(period_month)
                shop_name = self._repo.get_shop_name(default=report_data.shop_name)
                if not report_data.is_synthetic and shop_name:
                    report_data = report_data.model_copy(update={"shop_name": shop_name})

                insights_result = self._insights.generate(report_data)
                artifacts = self._pdf.generate_and_save(
                    report_data,
                    insights_result,
                    report_id=artifact_id,
                    reports_dir=self._reports_dir,
                )

                pdf_ref = format_pdf_path_or_hash(period_month, artifact_id, artifacts.pdf_sha256)
                token_usage_dict = insights_result.token_usage.model_dump()

                if not reusing_sent_row:
                    self._repo.mark_generated(
                        log_id,
                        llm_model=insights_result.llm_model,
                        validation_passed=insights_result.validation_passed,
                        fallback_used=insights_result.fallback_used,
                        pdf_path_or_hash=pdf_ref,
                        token_usage=token_usage_dict,
                        forced=force,
                    )
                self._emit_generated_audit(
                    log_id,
                    period_month,
                    fallback_used=insights_result.fallback_used,
                    is_test=is_test,
                )

                if reusing_sent_row:
                    # Explicit force=True resend on an already-sent month: let ReportService update the row cleanly
                    delivery = self._email.send_monthly_report(
                        report_log_id=log_id,
                        period_month=period_month,
                        shop_name=report_data.shop_name,
                        recipients=recipients,
                        email_html=artifacts.email_html,
                        pdf_bytes=artifacts.pdf_bytes,
                        update_log_store=False,
                    )
                    self._repo.mark_generated(
                        log_id,
                        llm_model=insights_result.llm_model,
                        validation_passed=insights_result.validation_passed,
                        fallback_used=insights_result.fallback_used,
                        pdf_path_or_hash=pdf_ref,
                        token_usage=token_usage_dict,
                        forced=True,
                    )
                    self._repo.mark_sent(log_id, sent_at=delivery.sent_at)
                else:
                    self._email.send_monthly_report(
                        report_log_id=log_id,
                        period_month=period_month,
                        shop_name=report_data.shop_name,
                        recipients=recipients,
                        email_html=artifacts.email_html,
                        pdf_bytes=artifacts.pdf_bytes,
                    )

                return ReportRunResult(
                    status="sent",
                    period_month=period_month,
                    report_log_id=log_id,
                    is_test=is_test,
                    forced=force,
                    fallback_used=insights_result.fallback_used,
                    validation_passed=insights_result.validation_passed,
                    recipient_count=len(recipients),
                    pdf_sha256=artifacts.pdf_sha256,
                    pdf_path=artifacts.pdf_path,
                )
            except Exception as exc:
                safe_error = redact_secrets(str(exc), self._secrets)
                if reusing_sent_row:
                    fail_id = self._repo.create_pending_log(
                        period_month=period_month,
                        recipients=recipients,
                        recipients_hash=recipients_hash,
                        forced=True,
                        is_test=False,
                    )
                    self._repo.mark_failed(fail_id, error=safe_error)
                    out_id = fail_id
                else:
                    # Only mark failed if email_service hasn't already marked it failed
                    existing = self._repo.get_report_log(log_id)
                    if existing is None or existing.status != "failed":
                        self._repo.mark_failed(log_id, error=safe_error)
                    out_id = log_id

                logger.error("Report run failed for month=%s (log_id=%s): %s", period_month, out_id, safe_error)
                return ReportRunResult(
                    status="failed",
                    period_month=period_month,
                    report_log_id=out_id,
                    is_test=is_test,
                    forced=force,
                    recipient_count=len(recipients),
                    error=safe_error,
                )
