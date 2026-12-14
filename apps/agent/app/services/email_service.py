from __future__ import annotations

from abc import ABC, abstractmethod
import base64
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
import hashlib
import logging
import re
import time
from typing import Any, Literal, Protocol

import httpx

from app.services.audit_client import AuditClient, AuditClientError
from app.services.report_data import PERIOD_MONTH_RE, get_colombo_tz

logger = logging.getLogger("pharmacy_agent.email")

MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024  # 5 MB limit (spec §10)
RESEND_API_URL = "https://api.resend.com/emails"
SendMode = Literal["individual", "to_cc"]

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


class EmailDeliveryError(EmailServiceError):
    """Provider delivery error (may be retryable on 429/5xx/timeouts)."""

    def __init__(self, message: str, *, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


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


@dataclass(frozen=True)
class EmailDeliveryResult:
    """Result returned after sending a report email batch."""

    provider: str
    recipients: list[str]
    send_mode: SendMode
    message_ids: list[str]
    total_attempts: int
    sent_at: datetime


class ReportLogStatusStore(Protocol):
    """Minimal persistence hook for updating report_logs status on send success/failure."""

    def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None: ...

    def mark_failed(self, report_log_id: str, *, error: str) -> None: ...


class InMemoryReportLogStore:
    """In-memory implementation of ReportLogStatusStore for unit tests."""

    def __init__(self) -> None:
        self.records: dict[str, dict[str, Any]] = {}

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

        if status in (401, 403):
            raise EmailConfigError(f"Resend rejected credentials with HTTP {status}.")
        if status in (400, 422):
            raise EmailValidationError(f"Resend rejected email payload with HTTP {status}.")
        if status == 429 or status >= 500:
            raise EmailDeliveryError(f"Resend returned retryable HTTP {status}.", retryable=True)

        raise EmailDeliveryError(f"Resend returned unexpected HTTP {status}.", retryable=False)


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
    """Delivers monthly report emails with validation, 3x retry backoff, DB status & audit logging."""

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
                self._sleep(self._backoff_base_s * (2 ** attempt))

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
    ) -> EmailDeliveryResult:
        """Validate, build, send (with 3x backoff), update report_logs, and emit audit events."""
        validated_from = validate_from_address(self._from_address)
        validated_recipients = validate_recipients(recipients)

        if len(pdf_bytes) > MAX_ATTACHMENT_BYTES:
            raise EmailValidationError(
                f"PDF attachment size ({len(pdf_bytes)} bytes) exceeds the 5 MB limit."
            )

        subject = build_report_subject(period_month, shop_name)
        attachment = EmailAttachment(
            filename=f"monthly-report-{period_month}.pdf",
            content=pdf_bytes,
            content_type="application/pdf",
        )

        if self._send_mode == "individual":
            messages = [
                EmailMessage(
                    from_address=validated_from,
                    to=[addr],
                    subject=subject,
                    html_body=email_html,
                    attachments=[attachment],
                )
                for addr in validated_recipients
            ]
        else:
            messages = [
                EmailMessage(
                    from_address=validated_from,
                    to=[validated_recipients[0]],
                    cc=validated_recipients[1:],
                    subject=subject,
                    html_body=email_html,
                    attachments=[attachment],
                )
            ]

        message_ids: list[str] = []
        total_attempts = 0

        try:
            for msg in messages:
                msg_id, used_attempts = self._send_with_retries(msg)
                message_ids.append(msg_id)
                total_attempts += used_attempts
        except EmailServiceError as exc:
            safe_error = redact_secrets(str(exc), self._secrets)
            if self._log_store is not None:
                self._log_store.mark_failed(report_log_id, error=safe_error)
            self._emit_audit_safe(
                "REPORT_SEND_FAILED",
                report_log_id,
                {
                    "periodMonth": period_month,
                    "provider": self._provider.provider_name,
                    "recipientCount": len(validated_recipients),
                    "error": safe_error,
                },
            )
            raise EmailDeliveryError(safe_error, retryable=False) from exc

        sent_at = datetime.now(get_colombo_tz())
        if self._log_store is not None:
            self._log_store.mark_sent(report_log_id, sent_at=sent_at)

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
        )
