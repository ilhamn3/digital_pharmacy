from __future__ import annotations

from abc import ABC, abstractmethod
import base64
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
import hashlib
import html as html_lib
import logging
import re
import time
from typing import Any, Literal, Protocol

import httpx

from app.services.audit_client import AuditClient, AuditClientError
from app.services.report_data import PERIOD_MONTH_RE, get_colombo_tz

logger = logging.getLogger("pharmacy_agent.email")

MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024  # 5 MB limit (spec §10)
MAX_RETRY_AFTER_S = 60.0
RESEND_API_URL = "https://api.resend.com/emails"
SendMode = Literal["individual", "to_cc"]

_NON_RETRYABLE_429_NAMES = frozenset({"daily_quota_exceeded", "monthly_quota_exceeded"})

_EMAIL_RE = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"
)
_HEADER_INJECTION_RE = re.compile(r"[\r\n\x00]")
_BEARER_SECRET_RE = re.compile(r"(Bearer\s+)[^\s\"']+", re.IGNORECASE)
_RESEND_KEY_RE = re.compile(r"\bre_[A-Za-z0-9_-]{8,}\b")
_GEMINI_KEY_RE = re.compile(r"\bAIza[A-Za-z0-9_-]{10,}\b")
_URL_CRED_RE = re.compile(r"(postgres(?:ql)?://[^:\s/]+:)[^@\s]+(@)", re.IGNORECASE)

_MONTH_NAMES = [
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
]


class EmailServiceError(Exception):
    """Base error for email validation, configuration, and delivery."""


class EmailValidationError(EmailServiceError):
    """Invalid recipient address, empty recipient list, or oversized attachment."""


class EmailConfigError(EmailServiceError):
    """Non-retryable provider configuration or authentication error (401/403/missing key)."""


class EmailAlreadySentError(EmailServiceError):
    """Raised when a report_log has already been marked sent before attempting delivery."""


class EmailDeliveryError(EmailServiceError):
    """Provider delivery error (may be retryable on 429/5xx/timeouts)."""

    def __init__(
        self,
        message: str,
        *,
        retryable: bool = True,
        retry_after_s: float | None = None,
        delivered_recipients: list[str] | None = None,
        failed_recipients: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.retry_after_s = retry_after_s
        self.delivered_recipients = list(delivered_recipients or [])
        self.failed_recipients = dict(failed_recipients or {})


@dataclass(frozen=True)
class EmailAttachment:
    """Binary attachment (e.g. monthly PDF report)."""

    filename: str
    content: bytes
    content_type: str = "application/pdf"


@dataclass(frozen=True)
class EmailMessage:
    """Single outbound email payload passed to an EmailProvider."""

    from_address: str
    to: list[str]
    subject: str
    html_body: str
    cc: list[str] = field(default_factory=list)
    attachments: list[EmailAttachment] = field(default_factory=list)
    idempotency_key: str | None = None


@dataclass(frozen=True)
class RecipientDeliveryOutcome:
    """Per-recipient delivery result recorded for partial-failure safety and safe retries."""

    recipient: str
    status: Literal["sent", "failed", "skipped"]
    message_id: str | None = None
    attempts: int = 0
    error: str | None = None


@dataclass(frozen=True)
class EmailDeliveryResult:
    """Result returned after sending a report email batch."""

    provider: str
    recipients: list[str]
    send_mode: SendMode
    message_ids: list[str]
    total_attempts: int
    sent_at: datetime
    outcomes: list[RecipientDeliveryOutcome] = field(default_factory=list)


class ReportLogStatusStore(Protocol):
    """Minimal persistence hook for updating report_logs status on send success/failure."""

    def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None: ...

    def mark_failed(self, report_log_id: str, *, error: str) -> None: ...


class InMemoryReportLogStore:
    """In-memory implementation of ReportLogStatusStore for unit tests."""

    def __init__(self) -> None:
        self.records: dict[str, dict[str, Any]] = {}

    def is_already_sent(self, report_log_id: str) -> bool:
        rec = self.records.get(report_log_id)
        return bool(rec and rec.get("status") == "sent")

    def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None:
        self.records[report_log_id] = {"status": "sent", "sent_at": sent_at, "error": None}

    def mark_failed(self, report_log_id: str, *, error: str) -> None:
        self.records[report_log_id] = {"status": "failed", "sent_at": None, "error": error}


def validate_email_address(address: str) -> str:
    """Validate and normalize a single email address, rejecting CRLF injection."""
    if not isinstance(address, str):
        raise EmailValidationError("Email address must be a string.")
    if _HEADER_INJECTION_RE.search(address):
        raise EmailValidationError("Email address contains illegal control characters.")
    cleaned = address.strip()
    if len(cleaned) > 254 or not _EMAIL_RE.match(cleaned):
        raise EmailValidationError(f"Invalid email address: '{cleaned}'.")
    return cleaned.lower()


def validate_from_address(from_address: str) -> str:
    """Validate EMAIL_FROM (supports either 'addr@domain.com' or 'Display Name <addr@domain.com>')."""
    if not isinstance(from_address, str) or not from_address.strip():
        raise EmailConfigError("EMAIL_FROM is not configured.")
    if _HEADER_INJECTION_RE.search(from_address):
        raise EmailConfigError("EMAIL_FROM contains illegal control characters.")
    cleaned = from_address.strip()
    angle_match = re.match(r"^[^<>]{1,100}<([^<>]+)>$", cleaned)
    if angle_match:
        validate_email_address(angle_match.group(1))
        return cleaned
    return validate_email_address(cleaned)


def validate_recipients(recipients: Sequence[str]) -> list[str]:
    """Validate every recipient address, deduplicate case-insensitively, and reject empty lists."""
    if not recipients:
        raise EmailValidationError("At least one recipient email address is required.")
    seen: set[str] = set()
    validated: list[str] = []
    for raw in recipients:
        addr = validate_email_address(raw)
        if addr not in seen:
            seen.add(addr)
            validated.append(addr)
    return validated


def compute_recipients_hash(recipients: Sequence[str]) -> str:
    """Canonical SHA-256 hex digest of sorted, normalized recipient emails (matches report_logs)."""
    normalized = sorted(validate_recipients(recipients))
    return hashlib.sha256(",".join(normalized).encode("utf-8")).hexdigest()


def build_idempotency_key(
    report_log_id: str,
    target_recipients: Sequence[str],
    email_html: str,
    pdf_bytes: bytes,
) -> str:
    """Build a deterministic Resend Idempotency-Key (<= 256 chars) bound to log ID, recipients & content.

    Identical across retries of the same send (preventing duplicate emails after slow timeouts),
    and automatically distinct if a re-run produces a different PDF or HTML body (avoiding HTTP 409).
    """
    payload_hash = hashlib.sha256(email_html.encode("utf-8") + b"\x00" + pdf_bytes).hexdigest()[:16]
    recipient_key = ",".join(sorted(r.lower() for r in target_recipients))
    digest = hashlib.sha256(f"{report_log_id}:{recipient_key}:{payload_hash}".encode("utf-8")).hexdigest()[:40]
    return f"report-{digest}"


def build_report_subject(period_month: str, shop_name: str) -> str:
    """Build spec §10 subject: 'Monthly Business Report, <Month YYYY>, <Shop>'."""
    if PERIOD_MONTH_RE.match(period_month):
        year_s, month_s = period_month.split("-")
        month_label = f"{_MONTH_NAMES[int(month_s)]} {year_s}"
    else:
        month_label = period_month.strip()
    clean_shop = _HEADER_INJECTION_RE.sub(" ", shop_name).strip() or "Pharmacy"
    return f"Monthly Business Report, {month_label}, {clean_shop}"


def redact_secrets(text: str, secrets: Sequence[str] = ()) -> str:
    """Scrub API keys, Bearer tokens, and DB passwords before storing errors or logging."""
    redacted = text
    for secret in secrets:
        if secret and len(secret.strip()) >= 6:
            redacted = redacted.replace(secret.strip(), "[REDACTED]")
    redacted = _BEARER_SECRET_RE.sub(r"\1[REDACTED]", redacted)
    redacted = _RESEND_KEY_RE.sub("[REDACTED]", redacted)
    redacted = _GEMINI_KEY_RE.sub("[REDACTED]", redacted)
    redacted = _URL_CRED_RE.sub(r"\1[REDACTED]\2", redacted)
    return redacted[:1000]


def _parse_resend_error(response: httpx.Response) -> tuple[str | None, str | None]:
    """Extract Resend's error `name` and `message` from a JSON error response, if present."""
    try:
        body = response.json()
    except ValueError:
        return None, None
    if not isinstance(body, dict):
        return None, None
    name = body.get("name")
    message = body.get("message")
    return (
        str(name).strip() if name else None,
        str(message).strip() if message else None,
    )


def _parse_retry_after(response: httpx.Response) -> float | None:
    raw = response.headers.get("Retry-After")
    if raw is None:
        return None
    try:
        seconds = float(raw.strip())
    except ValueError:
        return None
    return min(max(seconds, 0.0), MAX_RETRY_AFTER_S)


class EmailProvider(ABC):
    """Abstract outbound email provider interface."""

    @property
    @abstractmethod
    def provider_name(self) -> str:
        """Human-readable provider identifier (e.g. 'resend', 'fake')."""

    @abstractmethod
    def send_message(self, message: EmailMessage) -> str:
        """Send one email message and return the provider's message ID."""


class ResendProvider(EmailProvider):
    """Outbound email provider backed by Resend's REST API (https://api.resend.com/emails)."""

    def __init__(
        self,
        api_key: str,
        *,
        api_url: str = RESEND_API_URL,
        timeout_s: float = 20.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._api_key = api_key.strip()
        self._api_url = api_url
        self._timeout_s = timeout_s
        self._transport = transport

    @property
    def provider_name(self) -> str:
        return "resend"

    def send_message(self, message: EmailMessage) -> str:
        if not self._api_key:
            raise EmailConfigError("EMAIL_PROVIDER_KEY is not configured.")

        payload: dict[str, Any] = {
            "from": message.from_address,
            "to": message.to,
            "subject": message.subject,
            "html": message.html_body,
        }
        if message.cc:
            payload["cc"] = message.cc
        if message.attachments:
            payload["attachments"] = [
                {
                    "filename": att.filename,
                    "content": base64.b64encode(att.content).decode("ascii"),
                }
                for att in message.attachments
            ]

        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if message.idempotency_key:
            headers["Idempotency-Key"] = message.idempotency_key

        try:
            with httpx.Client(timeout=self._timeout_s, transport=self._transport) as client:
                response = client.post(self._api_url, json=payload, headers=headers)
        except (httpx.TimeoutException, httpx.RequestError) as exc:
            raise EmailDeliveryError(
                f"Resend request failed: {type(exc).__name__}",
                retryable=True,
            ) from exc

        status = response.status_code
        if status in (200, 201):
            try:
                body = response.json()
            except ValueError:
                body = {}
            return str(body.get("id") or "resend-ok")

        err_name, err_msg = _parse_resend_error(response)
        detail = f" ({err_name}: {err_msg})" if (err_name and err_msg) else (
            f" ({err_name})" if err_name else (f" ({err_msg})" if err_msg else "")
        )

        if status in (401, 403):
            raise EmailConfigError(f"Resend rejected request with HTTP {status}{detail}.")
        if status in (400, 422):
            raise EmailValidationError(f"Resend rejected email payload with HTTP {status}{detail}.")
        if status == 409:
            is_concurrent = err_name == "concurrent_idempotent_requests"
            raise EmailDeliveryError(
                f"Resend idempotency conflict HTTP 409{detail}.",
                retryable=is_concurrent,
            )
        if status == 429:
            is_quota = (err_name or "").lower() in _NON_RETRYABLE_429_NAMES
            retry_after_s = None if is_quota else _parse_retry_after(response)
            raise EmailDeliveryError(
                f"Resend rate/quota limit HTTP 429{detail}.",
                retryable=not is_quota,
                retry_after_s=retry_after_s,
            )
        if status >= 500:
            raise EmailDeliveryError(f"Resend returned retryable HTTP {status}{detail}.", retryable=True)

        raise EmailDeliveryError(f"Resend returned unexpected HTTP {status}{detail}.", retryable=False)


class FakeEmailProvider(EmailProvider):
    """In-memory email provider for deterministic unit & E2E tests."""

    def __init__(self, *, scripted_errors: Sequence[Exception | None] = ()) -> None:
        self.sent_messages: list[EmailMessage] = []
        self._scripted = list(scripted_errors)
        self.call_count = 0

    @property
    def provider_name(self) -> str:
        return "fake"

    def send_message(self, message: EmailMessage) -> str:
        self.call_count += 1
        if self._scripted:
            outcome = self._scripted.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
        self.sent_messages.append(message)
        return f"fake-msg-{len(self.sent_messages)}"


class EmailDeliveryService:
    """Delivers monthly report emails with validation, idempotency, 3x retry backoff, DB & audit logging."""

    def __init__(
        self,
        provider: EmailProvider,
        *,
        from_address: str,
        send_mode: SendMode = "individual",
        max_retries: int = 3,
        backoff_base_s: float = 1.0,
        log_store: ReportLogStatusStore | None = None,
        audit_client: AuditClient | None = None,
        secrets_to_redact: Sequence[str] = (),
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._provider = provider
        self._from_address = from_address
        self._send_mode = send_mode
        self._max_retries = max(1, max_retries)
        self._backoff_base_s = backoff_base_s
        self._log_store = log_store
        self._audit_client = audit_client
        self._secrets = tuple(secrets_to_redact)
        self._sleep = sleep_fn

    def _emit_audit_safe(
        self,
        action: Literal["REPORT_SENT", "REPORT_SEND_FAILED"],
        entity_id: str,
        details: dict[str, Any],
    ) -> None:
        if self._audit_client is None:
            return
        try:
            self._audit_client.emit(action, entity_id, details=details, entity="report_log")
        except AuditClientError as exc:
            logger.warning("Failed to post %s audit event for %s: %s", action, entity_id, exc)

    def _record_failure(
        self,
        report_log_id: str,
        period_month: str,
        safe_error: str,
        *,
        recipient_count: int,
        delivered_count: int = 0,
        failed_count: int = 0,
    ) -> None:
        if self._log_store is not None:
            try:
                self._log_store.mark_failed(report_log_id, error=safe_error)
            except Exception as store_exc:
                logger.warning("Failed to mark report_log %s failed: %s", report_log_id, store_exc)
        self._emit_audit_safe(
            "REPORT_SEND_FAILED",
            report_log_id,
            {
                "periodMonth": period_month,
                "provider": self._provider.provider_name,
                "recipientCount": recipient_count,
                "deliveredCount": delivered_count,
                "failedCount": failed_count,
                "error": safe_error,
            },
        )

    def _send_with_retries(self, message: EmailMessage) -> tuple[str, int]:
        last_error: EmailServiceError | None = None
        for attempt in range(self._max_retries):
            try:
                msg_id = self._provider.send_message(message)
                return msg_id, attempt + 1
            except (EmailConfigError, EmailValidationError):
                raise
            except EmailDeliveryError as exc:
                last_error = exc
                logger.warning(
                    "Email send failed via %s (attempt %d/%d, retryable=%s)",
                    self._provider.provider_name,
                    attempt + 1,
                    self._max_retries,
                    exc.retryable,
                )
                if not exc.retryable or attempt + 1 >= self._max_retries:
                    raise
                delay = (
                    exc.retry_after_s
                    if exc.retry_after_s is not None
                    else self._backoff_base_s * (2 ** attempt)
                )
                self._sleep(delay)

        raise last_error or EmailDeliveryError("Email send failed unexpectedly.", retryable=False)

    def send_monthly_report(
        self,
        *,
        report_log_id: str,
        period_month: str,
        shop_name: str,
        recipients: Sequence[str],
        email_html: str,
        pdf_bytes: bytes,
        already_sent_recipients: Sequence[str] = (),
        update_log_store: bool = True,
    ) -> EmailDeliveryResult:
        """Validate, build, send (with Idempotency-Key & 3x backoff), update report_logs, and audit."""
        # Guard against sending duplicates if report_log is already marked sent
        if update_log_store:
            is_already_sent = getattr(self._log_store, "is_already_sent", None)
            if callable(is_already_sent) and is_already_sent(report_log_id):
                raise EmailAlreadySentError(f"Report log '{report_log_id}' is already marked sent.")

        # Validate inputs inside failure-recording block so misconfigurations are always logged & audited
        try:
            validated_from = validate_from_address(self._from_address)
            validated_recipients = validate_recipients(recipients)
            if len(pdf_bytes) > MAX_ATTACHMENT_BYTES:
                raise EmailValidationError(
                    f"PDF attachment size ({len(pdf_bytes)} bytes) exceeds the 5 MB limit."
                )
        except EmailServiceError as exc:
            safe_error = redact_secrets(str(exc), self._secrets)
            if update_log_store:
                self._record_failure(
                    report_log_id,
                    period_month,
                    safe_error,
                    recipient_count=len(recipients),
                    failed_count=len(recipients),
                )
            raise

        already_set = {addr.strip().lower() for addr in already_sent_recipients if addr and addr.strip()}
        subject = build_report_subject(period_month, shop_name)
        attachment = EmailAttachment(
            filename=f"monthly-report-{period_month}.pdf",
            content=pdf_bytes,
            content_type="application/pdf",
        )

        outcomes: list[RecipientDeliveryOutcome] = []
        message_ids: list[str] = []
        delivered_recipients: list[str] = []
        failed_recipients: dict[str, str] = {}
        total_attempts = 0

        if self._send_mode == "individual":
            # Try every recipient independently so one bad address never blocks others
            for addr in validated_recipients:
                if addr in already_set:
                    outcomes.append(RecipientDeliveryOutcome(recipient=addr, status="skipped"))
                    delivered_recipients.append(addr)
                    continue
                msg = EmailMessage(
                    from_address=validated_from,
                    to=[addr],
                    subject=subject,
                    html_body=email_html,
                    attachments=[attachment],
                    idempotency_key=build_idempotency_key(report_log_id, [addr], email_html, pdf_bytes),
                )
                try:
                    msg_id, used_attempts = self._send_with_retries(msg)
                    message_ids.append(msg_id)
                    total_attempts += used_attempts
                    delivered_recipients.append(addr)
                    outcomes.append(
                        RecipientDeliveryOutcome(
                            recipient=addr,
                            status="sent",
                            message_id=msg_id,
                            attempts=used_attempts,
                        )
                    )
                except EmailServiceError as exc:
                    safe_err = redact_secrets(str(exc), self._secrets)
                    failed_recipients[addr] = safe_err
                    outcomes.append(
                        RecipientDeliveryOutcome(
                            recipient=addr,
                            status="failed",
                            error=safe_err,
                        )
                    )
        else:
            pending_recipients = [r for r in validated_recipients if r not in already_set]
            for skipped in validated_recipients:
                if skipped in already_set:
                    outcomes.append(RecipientDeliveryOutcome(recipient=skipped, status="skipped"))
                    delivered_recipients.append(skipped)

            if pending_recipients:
                msg = EmailMessage(
                    from_address=validated_from,
                    to=[pending_recipients[0]],
                    cc=pending_recipients[1:],
                    subject=subject,
                    html_body=email_html,
                    attachments=[attachment],
                    idempotency_key=build_idempotency_key(
                        report_log_id, pending_recipients, email_html, pdf_bytes
                    ),
                )
                try:
                    msg_id, used_attempts = self._send_with_retries(msg)
                    message_ids.append(msg_id)
                    total_attempts += used_attempts
                    for addr in pending_recipients:
                        delivered_recipients.append(addr)
                        outcomes.append(
                            RecipientDeliveryOutcome(
                                recipient=addr,
                                status="sent",
                                message_id=msg_id,
                                attempts=used_attempts,
                            )
                        )
                except EmailServiceError as exc:
                    safe_err = redact_secrets(str(exc), self._secrets)
                    for addr in pending_recipients:
                        failed_recipients[addr] = safe_err
                        outcomes.append(
                            RecipientDeliveryOutcome(
                                recipient=addr,
                                status="failed",
                                error=safe_err,
                            )
                        )

        if failed_recipients:
            summary_parts = [f"{addr}: {err}" for addr, err in failed_recipients.items()]
            safe_error = redact_secrets(
                f"Failed to deliver to {len(failed_recipients)}/{len(validated_recipients)} recipient(s): "
                + "; ".join(summary_parts),
                self._secrets,
            )
            if update_log_store:
                self._record_failure(
                    report_log_id,
                    period_month,
                    safe_error,
                    recipient_count=len(validated_recipients),
                    delivered_count=len(delivered_recipients),
                    failed_count=len(failed_recipients),
                )
            else:
                self._emit_audit_safe(
                    "REPORT_SEND_FAILED",
                    report_log_id,
                    {
                        "periodMonth": period_month,
                        "provider": self._provider.provider_name,
                        "recipientCount": len(validated_recipients),
                        "deliveredCount": len(delivered_recipients),
                        "failedCount": len(failed_recipients),
                        "error": safe_error,
                    },
                )
            raise EmailDeliveryError(
                safe_error,
                retryable=False,
                delivered_recipients=delivered_recipients,
                failed_recipients=failed_recipients,
            )

        sent_at = datetime.now(get_colombo_tz())

        # Always audit REPORT_SENT once emails have actually gone out, even if mark_sent later raises
        self._emit_audit_safe(
            "REPORT_SENT",
            report_log_id,
            {
                "periodMonth": period_month,
                "provider": self._provider.provider_name,
                "sendMode": self._send_mode,
                "recipientCount": len(validated_recipients),
                "messageCount": len(message_ids),
            },
        )
        if update_log_store and self._log_store is not None:
            self._log_store.mark_sent(report_log_id, sent_at=sent_at)

        logger.info(
            "Sent monthly report email (log_id=%s, month=%s, mode=%s, recipients=%d, attempts=%d)",
            report_log_id,
            period_month,
            self._send_mode,
            len(validated_recipients),
            total_attempts,
        )

        return EmailDeliveryResult(
            provider=self._provider.provider_name,
            recipients=validated_recipients,
            send_mode=self._send_mode,
            message_ids=message_ids,
            total_attempts=total_attempts,
            sent_at=sent_at,
            outcomes=outcomes,
        )

    def send_failure_notice(
        self,
        *,
        period_month: str,
        shop_name: str,
        recipients: Sequence[str],
        error: str,
        retry_days: int = 5,
    ) -> EmailDeliveryResult:
        """Send a short failure notice email to owners/partners after the final scheduled retry fails."""
        validated_from = validate_from_address(self._from_address)
        validated_recipients = validate_recipients(recipients)
        safe_error = redact_secrets(error or "Unknown delivery/generation error.", self._secrets)
        clean_shop = _HEADER_INJECTION_RE.sub(" ", shop_name).strip() or "Pharmacy"

        if PERIOD_MONTH_RE.match(period_month):
            year_s, month_s = period_month.split("-")
            month_label = f"{_MONTH_NAMES[int(month_s)]} {year_s}"
        else:
            month_label = period_month.strip()

        subject = f"Action Required: Monthly Business Report Failed ({month_label}), {clean_shop}"
        html_body = (
            "<!DOCTYPE html><html><body style=\"font-family:'Noto Sans',Arial,sans-serif;"
            "color:#0f172a;line-height:1.5;max-width:600px;margin:0 auto;padding:16px;\">"
            f"<h2 style=\"color:#b91c1c;margin-top:0;\">Monthly Business Report Failed — {html_lib.escape(month_label)}</h2>"
            f"<p>The automated monthly business report for <strong>{html_lib.escape(clean_shop)}</strong> "
            f"({html_lib.escape(period_month)}) could not be delivered after daily retries on days 1 to {retry_days}.</p>"
            f"<p style=\"background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:10px 12px;color:#991b1b;\">"
            f"<strong>Last recorded error:</strong> {html_lib.escape(safe_error)}</p>"
            "<p>Please sign in as an owner, open <strong>Monthly Reports</strong> in the POS web app, "
            "review the failure banner, and click <strong>Retry</strong> once the issue is resolved.</p>"
            "</body></html>"
        )

        message_ids: list[str] = []
        total_attempts = 0
        outcomes: list[RecipientDeliveryOutcome] = []
        notice_key = f"failure-notice-{period_month}"

        if self._send_mode == "individual":
            for addr in validated_recipients:
                msg = EmailMessage(
                    from_address=validated_from,
                    to=[addr],
                    subject=subject,
                    html_body=html_body,
                    idempotency_key=build_idempotency_key(notice_key, [addr], html_body, b""),
                )
                msg_id, used = self._send_with_retries(msg)
                message_ids.append(msg_id)
                total_attempts += used
                outcomes.append(RecipientDeliveryOutcome(recipient=addr, status="sent", message_id=msg_id, attempts=used))
        else:
            msg = EmailMessage(
                from_address=validated_from,
                to=[validated_recipients[0]],
                cc=validated_recipients[1:],
                subject=subject,
                html_body=html_body,
                idempotency_key=build_idempotency_key(notice_key, validated_recipients, html_body, b""),
            )
            msg_id, used = self._send_with_retries(msg)
            message_ids.append(msg_id)
            total_attempts += used
            for addr in validated_recipients:
                outcomes.append(RecipientDeliveryOutcome(recipient=addr, status="sent", message_id=msg_id, attempts=used))

        sent_at = datetime.now(get_colombo_tz())
        logger.warning(
            "Sent final-retry failure notice for month=%s to %d recipient(s).",
            period_month,
            len(validated_recipients),
        )
        return EmailDeliveryResult(
            provider=self._provider.provider_name,
            recipients=validated_recipients,
            send_mode=self._send_mode,
            message_ids=message_ids,
            total_attempts=total_attempts,
            sent_at=sent_at,
            outcomes=outcomes,
        )

    def send_expiry_alert_email(
        self,
        *,
        alert_id: str,
        as_of: str,
        shop_name: str,
        recipients: Sequence[str],
        email_html: str,
        total_items: int,
    ) -> EmailDeliveryResult:
        """Send a weekly expiry-alert HTML email (no PDF attachment, no LLM)."""
        validated_from = validate_from_address(self._from_address)
        validated_recipients = validate_recipients(recipients)
        clean_shop = _HEADER_INJECTION_RE.sub(" ", shop_name).strip() or "Pharmacy"
        subject = f"Weekly Expiry & Return Alert ({as_of} — {total_items} batch{'es' if total_items != 1 else ''}), {clean_shop}"

        message_ids: list[str] = []
        total_attempts = 0
        outcomes: list[RecipientDeliveryOutcome] = []
        failed_recipients: dict[str, str] = {}
        delivered_recipients: list[str] = []

        if self._send_mode == "individual":
            for addr in validated_recipients:
                msg = EmailMessage(
                    from_address=validated_from,
                    to=[addr],
                    subject=subject,
                    html_body=email_html,
                    idempotency_key=build_idempotency_key(alert_id, [addr], email_html, b""),
                )
                try:
                    msg_id, used = self._send_with_retries(msg)
                    message_ids.append(msg_id)
                    total_attempts += used
                    delivered_recipients.append(addr)
                    outcomes.append(
                        RecipientDeliveryOutcome(recipient=addr, status="sent", message_id=msg_id, attempts=used)
                    )
                except EmailServiceError as exc:
                    safe_err = redact_secrets(str(exc), self._secrets)
                    failed_recipients[addr] = safe_err
                    outcomes.append(RecipientDeliveryOutcome(recipient=addr, status="failed", error=safe_err))
        else:
            msg = EmailMessage(
                from_address=validated_from,
                to=[validated_recipients[0]],
                cc=validated_recipients[1:],
                subject=subject,
                html_body=email_html,
                idempotency_key=build_idempotency_key(alert_id, validated_recipients, email_html, b""),
            )
            try:
                msg_id, used = self._send_with_retries(msg)
                message_ids.append(msg_id)
                total_attempts += used
                for addr in validated_recipients:
                    delivered_recipients.append(addr)
                    outcomes.append(
                        RecipientDeliveryOutcome(recipient=addr, status="sent", message_id=msg_id, attempts=used)
                    )
            except EmailServiceError as exc:
                safe_err = redact_secrets(str(exc), self._secrets)
                for addr in validated_recipients:
                    failed_recipients[addr] = safe_err
                    outcomes.append(RecipientDeliveryOutcome(recipient=addr, status="failed", error=safe_err))

        if failed_recipients:
            summary = "; ".join(f"{addr}: {err}" for addr, err in failed_recipients.items())
            raise EmailDeliveryError(
                redact_secrets(
                    f"Failed to deliver expiry alert to {len(failed_recipients)}/{len(validated_recipients)} recipient(s): {summary}",
                    self._secrets,
                ),
                retryable=False,
                delivered_recipients=delivered_recipients,
                failed_recipients=failed_recipients,
            )

        sent_at = datetime.now(get_colombo_tz())
        return EmailDeliveryResult(
            provider=self._provider.provider_name,
            recipients=validated_recipients,
            send_mode=self._send_mode,
            message_ids=message_ids,
            total_attempts=total_attempts,
            sent_at=sent_at,
            outcomes=outcomes,
        )
