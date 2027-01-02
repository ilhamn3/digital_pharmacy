from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
import json
import logging
from pathlib import Path
import time
from typing import Literal

import httpx
from pydantic import ValidationError

from app.schemas.expiry_alerts import ExpiryAlertsPayload
from app.services.audit_client import AuditClient, AuditClientError
from app.services.email_service import (
    EmailDeliveryService,
    EmailValidationError,
    compute_recipients_hash,
    redact_secrets,
    validate_recipients,
)
from app.services.pdf_generator import _create_jinja_env
from app.services.report_data import (
    MIN_SERVICE_TOKEN_LEN,
    ReportConfigError,
    ReportUpstreamError,
    ReportValidationError,
    get_colombo_tz,
)
from app.services.report_log_repo import ReportLogRepository

logger = logging.getLogger("pharmacy_agent.expiry_alerts")

ExpiryAlertRunStatus = Literal[
    "sent",
    "skipped_empty",
    "skipped_already_sent",
    "skipped_locked",
    "failed",
]

_GROUP_LABELS: dict[str, str] = {
    "urgent": "Urgent",
    "return_window": "Return Window",
    "past_deadline": "Past Deadline",
    "expired": "Expired",
}


def colombo_iso_week_key(now: datetime | None = None) -> str:
    """Return the ISO calendar week key 'YYYY-Www' in Asia/Colombo time."""
    colombo_tz = get_colombo_tz()
    ref = now or datetime.now(colombo_tz)
    ref_colombo = ref.replace(tzinfo=colombo_tz) if ref.tzinfo is None else ref.astimezone(colombo_tz)
    iso = ref_colombo.date().isocalendar()
    return f"{iso.year}-W{iso.week:02d}"


@dataclass(frozen=True)
class ExpiryAlertRunResult:
    """Outcome of one weekly expiry-alert job execution."""

    status: ExpiryAlertRunStatus
    week_key: str
    as_of: str | None = None
    total_items: int = 0
    is_test: bool = False
    forced: bool = False
    recipient_count: int = 0
    error: str | None = None


class ExpiryAlertsDataSource(ABC):
    """Abstract client for GET /api/internal/reports/expiry-alerts."""

    @abstractmethod
    def get_expiry_alerts(self) -> ExpiryAlertsPayload:
        """Fetch and validate the current expiry-alerts payload."""


class HttpExpiryAlertsDataSource(ExpiryAlertsDataSource):
    """HTTP client calling Node's GET /api/internal/reports/expiry-alerts (no query params)."""

    def __init__(
        self,
        base_url: str,
        service_token: str,
        *,
        timeout_s: float = 15.0,
        max_retries: int = 3,
        backoff_base_s: float = 0.5,
        transport: httpx.BaseTransport | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._base_url = base_url.strip().rstrip("/")
        self._service_token = service_token.strip()
        self._timeout_s = timeout_s
        self._max_retries = max(1, max_retries)
        self._backoff_base_s = backoff_base_s
        self._transport = transport
        self._sleep = sleep_fn

    def get_expiry_alerts(self) -> ExpiryAlertsPayload:
        if not self._base_url or len(self._service_token) < MIN_SERVICE_TOKEN_LEN:
            raise ReportConfigError("NODE_API_INTERNAL_URL or AGENT_SERVICE_TOKEN (min 32 chars) is not configured.")

        url = f"{self._base_url}/api/internal/reports/expiry-alerts"
        headers = {
            "Authorization": f"Bearer {self._service_token}",
            "Accept": "application/json",
        }

        for attempt in range(self._max_retries):
            try:
                with httpx.Client(timeout=self._timeout_s, transport=self._transport) as client:
                    response = client.get(url, headers=headers)
            except (httpx.TimeoutException, httpx.RequestError) as exc:
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise ReportUpstreamError(
                    f"Failed to reach internal expiry-alerts API after {self._max_retries} attempts: {type(exc).__name__}"
                ) from exc

            code = response.status_code
            if code == 200:
                try:
                    raw = response.json()
                except ValueError as exc:
                    raise ReportValidationError("Internal expiry-alerts endpoint returned invalid JSON.") from exc
                try:
                    return ExpiryAlertsPayload.model_validate(raw)
                except ValidationError as exc:
                    raise ReportValidationError(
                        f"Internal expiry-alerts response failed schema validation: {exc.error_count()} error(s)"
                    ) from exc

            if code in (401, 403, 503):
                raise ReportConfigError(f"Internal expiry-alerts endpoint returned HTTP {code}.")
            if code == 400:
                raise ReportValidationError("Internal expiry-alerts endpoint rejected request with HTTP 400.")
            if code == 429 or code >= 500:
                if attempt + 1 < self._max_retries:
                    self._sleep(self._backoff_base_s * (2 ** attempt))
                    continue
                raise ReportUpstreamError(
                    f"Internal expiry-alerts endpoint returned HTTP {code} after {self._max_retries} attempts."
                )
            raise ReportUpstreamError(f"Internal expiry-alerts endpoint returned unexpected HTTP {code}.")

        raise ReportUpstreamError("Internal expiry-alerts fetch failed unexpectedly.")


class ExpiryAlertStateStore(ABC):
    """Durable idempotency store tracking sent weekly expiry alerts per (week_key, recipients_hash)."""

    @abstractmethod
    def is_sent(self, week_key: str, recipients_hash: str) -> bool:
        """Return True if a non-test weekly alert was already sent for (week_key, recipients_hash)."""

    @abstractmethod
    def mark_sent(self, week_key: str, recipients_hash: str, *, as_of: str, total_items: int) -> None:
        """Persist that this week's expiry alert was sent for the given recipient set."""


class InMemoryExpiryAlertStateStore(ExpiryAlertStateStore):
    """In-memory weekly expiry-alert idempotency store for tests."""

    def __init__(self) -> None:
        self.sent: dict[tuple[str, str], dict[str, object]] = {}

    def is_sent(self, week_key: str, recipients_hash: str) -> bool:
        return (week_key, recipients_hash) in self.sent

    def mark_sent(self, week_key: str, recipients_hash: str, *, as_of: str, total_items: int) -> None:
        self.sent[(week_key, recipients_hash)] = {
            "week_key": week_key,
            "as_of": as_of,
            "total_items": total_items,
            "sent_at": datetime.now(get_colombo_tz()).isoformat(),
        }


class FileExpiryAlertStateStore(ExpiryAlertStateStore):
    """Persistent file-backed weekly idempotency store on the mounted reports volume."""

    def __init__(self, reports_dir: Path | str) -> None:
        self._dir = Path(reports_dir) / "expiry-alerts"

    def _marker_path(self, week_key: str, recipients_hash: str) -> Path:
        safe_week = "".join(ch for ch in week_key if ch.isalnum() or ch in ("-", "_"))
        safe_hash = "".join(ch for ch in recipients_hash if ch.isalnum())[:32]
        return self._dir / f"{safe_week}_{safe_hash}.json"

    def is_sent(self, week_key: str, recipients_hash: str) -> bool:
        return self._marker_path(week_key, recipients_hash).is_file()

    def mark_sent(self, week_key: str, recipients_hash: str, *, as_of: str, total_items: int) -> None:
        path = self._marker_path(week_key, recipients_hash)
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "week_key": week_key,
            "recipients_hash": recipients_hash,
            "as_of": as_of,
            "total_items": total_items,
            "sent_at": datetime.now(get_colombo_tz()).isoformat(),
        }
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        tmp.replace(path)


def render_expiry_alert_html(
    alerts: ExpiryAlertsPayload,
    *,
    shop_name: str,
    generated_at: datetime | None = None,
) -> str:
    """Render the inline-CSS weekly expiry alert HTML email (numbers & table only, no LLM)."""
    env = _create_jinja_env()
    template = env.get_template("expiry_alert_email.html")
    gen_dt = generated_at or datetime.now(get_colombo_tz())
    return template.render(
        alerts=alerts,
        shop_name=shop_name,
        group_labels=_GROUP_LABELS,
        generated_at_label=gen_dt.strftime("%Y-%m-%d %H:%M"),
    )


class ExpiryAlertsService:
    """Weekly expiry-alert pipeline with advisory locking, idempotency, zero-item skip, and email delivery."""

    def __init__(
        self,
        *,
        data_source: ExpiryAlertsDataSource,
        email_service: EmailDeliveryService,
        repository: ReportLogRepository,
        state_store: ExpiryAlertStateStore,
        audit_client: AuditClient | None = None,
        secrets_to_redact: tuple[str, ...] = (),
    ) -> None:
        self._data_source = data_source
        self._email = email_service
        self._repo = repository
        self._state = state_store
        self._audit = audit_client
        self._secrets = secrets_to_redact

    def _emit_audit_safe(
        self,
        action: Literal["REPORT_SENT", "REPORT_SEND_FAILED"],
        entity_id: str,
        details: dict[str, object],
    ) -> None:
        if self._audit is None:
            return
        try:
            self._audit.emit(action, entity_id, details=details, entity="report")
        except AuditClientError as exc:
            logger.warning("Failed to post %s audit event for expiry alerts: %s", action, exc)

    def run_weekly(
        self,
        *,
        force: bool = False,
        test_recipient: str | None = None,
        now: datetime | None = None,
    ) -> ExpiryAlertRunResult:
        """Execute one weekly expiry alert run (or test send)."""
        week_key = colombo_iso_week_key(now)
        is_test = test_recipient is not None
        lock_name = f"pharmacy_weekly_expiry_alert:{week_key}"

        with self._repo.acquire_named_lock(lock_name) as acquired:
            if not acquired:
                logger.info("Skipping weekly expiry alert week=%s (lock held).", week_key)
                return ExpiryAlertRunResult(
                    status="skipped_locked",
                    week_key=week_key,
                    is_test=is_test,
                    forced=force,
                )

            raw_recipients = [test_recipient] if is_test else self._repo.get_report_recipients()
            try:
                recipients = validate_recipients(raw_recipients)
            except EmailValidationError as exc:
                safe_error = redact_secrets(str(exc), self._secrets)
                self._emit_audit_safe(
                    "REPORT_SEND_FAILED",
                    f"expiry-alerts-{week_key}",
                    {"reportType": "expiry_alerts", "weekKey": week_key, "error": safe_error},
                )
                return ExpiryAlertRunResult(
                    status="failed",
                    week_key=week_key,
                    is_test=is_test,
                    forced=force,
                    recipient_count=0,
                    error=safe_error,
                )

            recipients_hash = compute_recipients_hash(recipients)
            if not is_test and not force and self._state.is_sent(week_key, recipients_hash):
                logger.info("Skipping weekly expiry alert week=%s (already sent).", week_key)
                return ExpiryAlertRunResult(
                    status="skipped_already_sent",
                    week_key=week_key,
                    is_test=False,
                    forced=False,
                    recipient_count=len(recipients),
                )

            try:
                alerts = self._data_source.get_expiry_alerts()
                if not alerts.has_alerts:
                    logger.info(
                        "Skipping weekly expiry alert week=%s (asOf=%s): zero items across all alert groups.",
                        week_key,
                        alerts.as_of.isoformat(),
                    )
                    return ExpiryAlertRunResult(
                        status="skipped_empty",
                        week_key=week_key,
                        as_of=alerts.as_of.isoformat(),
                        total_items=0,
                        is_test=is_test,
                        forced=force,
                        recipient_count=0,
                    )

                shop_name = self._repo.get_shop_name()
                email_html = render_expiry_alert_html(alerts, shop_name=shop_name, generated_at=now)
                alert_id = f"expiry-alert-{week_key}{'-test' if is_test else ''}"

                self._email.send_expiry_alert_email(
                    alert_id=alert_id,
                    as_of=alerts.as_of.isoformat(),
                    shop_name=shop_name,
                    recipients=recipients,
                    email_html=email_html,
                    total_items=alerts.total_items,
                )

                if not is_test:
                    self._state.mark_sent(
                        week_key,
                        recipients_hash,
                        as_of=alerts.as_of.isoformat(),
                        total_items=alerts.total_items,
                    )

                self._emit_audit_safe(
                    "REPORT_SENT",
                    f"expiry-alerts-{week_key}",
                    {
                        "reportType": "expiry_alerts",
                        "weekKey": week_key,
                        "asOf": alerts.as_of.isoformat(),
                        "totalItems": alerts.total_items,
                        "recipientCount": len(recipients),
                        "isTest": is_test,
                        "forced": force,
                    },
                )
                return ExpiryAlertRunResult(
                    status="sent",
                    week_key=week_key,
                    as_of=alerts.as_of.isoformat(),
                    total_items=alerts.total_items,
                    is_test=is_test,
                    forced=force,
                    recipient_count=len(recipients),
                )
            except Exception as exc:
                safe_error = redact_secrets(str(exc), self._secrets)
                logger.error("Weekly expiry alert failed for week=%s: %s", week_key, safe_error)
                self._emit_audit_safe(
                    "REPORT_SEND_FAILED",
                    f"expiry-alerts-{week_key}",
                    {"reportType": "expiry_alerts", "weekKey": week_key, "error": safe_error},
                )
                return ExpiryAlertRunResult(
                    status="failed",
                    week_key=week_key,
                    is_test=is_test,
                    forced=force,
                    recipient_count=len(recipients),
                    error=safe_error,
                )
