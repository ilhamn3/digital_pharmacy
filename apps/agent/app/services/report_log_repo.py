from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
import hashlib
import json
import logging
import threading
from typing import Any
from uuid import uuid4

from app.services.report_data import PERIOD_MONTH_RE, get_colombo_tz

logger = logging.getLogger("pharmacy_agent.repo")


@dataclass
class ReportLogRecord:
    """In-process representation of one row in `report_logs`."""

    id: str
    period_month: str  # YYYY-MM
    status: str  # pending | generated | sent | failed
    recipients: list[str]
    recipients_hash: str
    llm_model: str | None = None
    validation_passed: bool | None = None
    fallback_used: bool = False
    pdf_path_or_hash: str | None = None
    error: str | None = None
    token_usage: dict[str, Any] | None = None
    forced: bool = False
    is_test: bool = False
    created_at: datetime = field(default_factory=lambda: datetime.now(get_colombo_tz()))
    sent_at: datetime | None = None


def parse_pdf_path_or_hash(value: str | None) -> tuple[str | None, str | None]:
    """Parse '<rel_path>|sha256:<hex>' stored in report_logs.pdf_path_or_hash."""
    if not value:
        return None, None
    if "|sha256:" in value:
        rel_path, sha = value.split("|sha256:", 1)
        return rel_path.strip() or None, sha.strip() or None
    if value.endswith(".pdf"):
        return value.strip(), None
    return None, value.strip()


def format_pdf_path_or_hash(period_month: str, artifact_id: str, sha256_hex: str) -> str:
    """Format relative PDF path and SHA-256 digest for report_logs.pdf_path_or_hash."""
    return f"{period_month}/{artifact_id}.pdf|sha256:{sha256_hex}"


def named_advisory_lock_key(lock_name: str) -> int:
    """Deterministic signed 64-bit PostgreSQL advisory lock key for an arbitrary job lock name."""
    digest = hashlib.sha256(lock_name.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], byteorder="big", signed=True)


def month_advisory_lock_key(period_month: str) -> int:
    """Deterministic signed 64-bit PostgreSQL advisory lock key for a YYYY-MM period."""
    return named_advisory_lock_key(f"pharmacy_monthly_report:{period_month}")


def _to_period_date(period_month: str) -> str:
    if not PERIOD_MONTH_RE.match(period_month):
        raise ValueError(f"Invalid period_month '{period_month}'. Expected YYYY-MM.")
    return f"{period_month}-01"


class ReportLogRepository(ABC):
    """Data access contract for `settings` (SELECT) and `report_logs` (SELECT/INSERT/UPDATE).

    Strictly limited to the privileges granted to `pharmacy_agent` in migration 013.
    """

    @abstractmethod
    def get_shop_name(self, default: str = "Digital Pharmacy") -> str:
        """Read shop display name from `settings`."""

    @abstractmethod
    def get_report_recipients(self) -> list[str]:
        """Read `report_recipients` JSON array from `settings`."""

    @abstractmethod
    def find_sent_report_id(self, period_month: str, recipients_hash: str) -> str | None:
        """Return the ID of an existing non-test `sent` report for (period_month, recipients_hash)."""

    @abstractmethod
    def has_any_sent_report_for_month(self, period_month: str) -> bool:
        """Return True if any non-test `sent` row exists for `period_month` (missed-run check)."""

    @abstractmethod
    def create_pending_log(
        self,
        *,
        period_month: str,
        recipients: Sequence[str],
        recipients_hash: str,
        forced: bool,
        is_test: bool,
    ) -> str:
        """Insert a `pending` row in `report_logs` and return its UUID string."""

    @abstractmethod
    def mark_generated(
        self,
        report_log_id: str,
        *,
        llm_model: str | None,
        validation_passed: bool,
        fallback_used: bool,
        pdf_path_or_hash: str,
        token_usage: dict[str, Any] | None,
        forced: bool | None = None,
    ) -> None:
        """Update report_logs metadata once insights + PDF are built."""

    @abstractmethod
    def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None:
        """Mark a report_logs row as `sent`."""

    @abstractmethod
    def mark_failed(self, report_log_id: str, *, error: str) -> None:
        """Mark a report_logs row as `failed` with redacted error text."""

    @abstractmethod
    def is_already_sent(self, report_log_id: str) -> bool:
        """Return True if this specific report_log row is already `sent`."""

    @abstractmethod
    def get_report_log(self, report_log_id: str) -> ReportLogRecord | None:
        """Fetch a single report_logs record by UUID."""

    @abstractmethod
    @contextmanager
    def acquire_named_lock(self, lock_name: str) -> Iterator[bool]:
        """Acquire a non-blocking exclusive lock for `lock_name`, yielding True if acquired."""

    @contextmanager
    def acquire_month_lock(self, period_month: str) -> Iterator[bool]:
        """Acquire a non-blocking exclusive lock for `period_month`, yielding True if acquired."""
        with self.acquire_named_lock(f"pharmacy_monthly_report:{period_month}") as acquired:
            yield acquired


class InMemoryReportLogRepository(ReportLogRepository):
    """Thread-safe in-memory repository for unit and scheduler tests."""

    def __init__(
        self,
        *,
        shop_name: str = "Colombo Care Pharmacy",
        recipients: Sequence[str] = (),
    ) -> None:
        self.shop_name = shop_name
        self.recipients = list(recipients)
        self.records: dict[str, ReportLogRecord] = {}
        self._locks_guard = threading.Lock()
        self._month_locks: dict[str, threading.Lock] = {}

    def get_shop_name(self, default: str = "Digital Pharmacy") -> str:
        return self.shop_name or default

    def get_report_recipients(self) -> list[str]:
        return list(self.recipients)

    def find_sent_report_id(self, period_month: str, recipients_hash: str) -> str | None:
        for rec in self.records.values():
            if (
                rec.period_month == period_month
                and rec.recipients_hash == recipients_hash
                and rec.status == "sent"
                and not rec.is_test
            ):
                return rec.id
        return None

    def has_any_sent_report_for_month(self, period_month: str) -> bool:
        return any(
            rec.period_month == period_month and rec.status == "sent" and not rec.is_test
            for rec in self.records.values()
        )

    def create_pending_log(
        self,
        *,
        period_month: str,
        recipients: Sequence[str],
        recipients_hash: str,
        forced: bool,
        is_test: bool,
    ) -> str:
        _to_period_date(period_month)
        log_id = str(uuid4())
        self.records[log_id] = ReportLogRecord(
            id=log_id,
            period_month=period_month,
            status="pending",
            recipients=list(recipients),
            recipients_hash=recipients_hash,
            forced=forced,
            is_test=is_test,
        )
        return log_id

    def mark_generated(
        self,
        report_log_id: str,
        *,
        llm_model: str | None,
        validation_passed: bool,
        fallback_used: bool,
        pdf_path_or_hash: str,
        token_usage: dict[str, Any] | None,
        forced: bool | None = None,
    ) -> None:
        rec = self.records[report_log_id]
        if rec.status != "sent":
            rec.status = "generated"
        rec.llm_model = llm_model
        rec.validation_passed = validation_passed
        rec.fallback_used = fallback_used
        rec.pdf_path_or_hash = pdf_path_or_hash
        rec.token_usage = dict(token_usage) if token_usage is not None else None
        if forced is not None:
            rec.forced = forced

    def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None:
        rec = self.records[report_log_id]
        # Mirror partial unique index uq_report_logs_period_recipients_sent
        if not rec.is_test:
            existing = self.find_sent_report_id(rec.period_month, rec.recipients_hash)
            if existing is not None and existing != report_log_id:
                raise RuntimeError("unique_violation: uq_report_logs_period_recipients_sent")
        rec.status = "sent"
        rec.sent_at = sent_at
        rec.error = None

    def mark_failed(self, report_log_id: str, *, error: str) -> None:
        rec = self.records[report_log_id]
        rec.status = "failed"
        rec.error = error

    def is_already_sent(self, report_log_id: str) -> bool:
        rec = self.records.get(report_log_id)
        return bool(rec and rec.status == "sent")

    def get_report_log(self, report_log_id: str) -> ReportLogRecord | None:
        return self.records.get(report_log_id)

    @contextmanager
    def acquire_named_lock(self, lock_name: str) -> Iterator[bool]:
        with self._locks_guard:
            lock = self._month_locks.setdefault(lock_name, threading.Lock())
        acquired = lock.acquire(blocking=False)
        try:
            yield acquired
        finally:
            if acquired:
                lock.release()


class PostgresReportLogRepository(ReportLogRepository):
    """PostgreSQL repository connecting via AGENT_DATABASE_URL as the restricted `pharmacy_agent` role."""

    def __init__(self, database_url: str) -> None:
        self._database_url = database_url.strip()

    def _connect(self, *, autocommit: bool = False) -> Any:
        import psycopg

        if not self._database_url:
            raise RuntimeError("AGENT_DATABASE_URL is not configured.")
        return psycopg.connect(self._database_url, autocommit=autocommit)

    def get_shop_name(self, default: str = "Digital Pharmacy") -> str:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT key, value FROM settings WHERE key IN ('shop_details', 'shop_info', 'shop_name')"
                )
                rows = cur.fetchall()
        for _key, value in rows:
            if isinstance(value, dict):
                for field_name in ("name", "shop_name", "shopName"):
                    candidate = value.get(field_name)
                    if isinstance(candidate, str) and candidate.strip():
                        return candidate.strip()
            elif isinstance(value, str) and value.strip():
                return value.strip()
        return default

    def get_report_recipients(self) -> list[str]:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT value FROM settings WHERE key = 'report_recipients'")
                row = cur.fetchone()
        if not row or row[0] is None:
            return []
        raw = row[0]
        if isinstance(raw, list):
            return [str(x).strip() for x in raw if isinstance(x, str) and x.strip()]
        return []

    def find_sent_report_id(self, period_month: str, recipients_hash: str) -> str | None:
        period_date = _to_period_date(period_month)
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id::text
                    FROM report_logs
                    WHERE period_month = %s::date
                      AND recipients_hash = %s
                      AND status = 'sent'
                      AND is_test = FALSE
                    LIMIT 1
                    """,
                    (period_date, recipients_hash),
                )
                row = cur.fetchone()
        return str(row[0]) if row else None

    def has_any_sent_report_for_month(self, period_month: str) -> bool:
        period_date = _to_period_date(period_month)
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT 1
                    FROM report_logs
                    WHERE period_month = %s::date
                      AND status = 'sent'
                      AND is_test = FALSE
                    LIMIT 1
                    """,
                    (period_date,),
                )
                return cur.fetchone() is not None

    def create_pending_log(
        self,
        *,
        period_month: str,
        recipients: Sequence[str],
        recipients_hash: str,
        forced: bool,
        is_test: bool,
    ) -> str:
        period_date = _to_period_date(period_month)
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO report_logs (period_month, status, recipients, recipients_hash, forced, is_test)
                    VALUES (%s::date, 'pending', %s::jsonb, %s, %s, %s)
                    RETURNING id::text
                    """,
                    (period_date, json.dumps(list(recipients)), recipients_hash, forced, is_test),
                )
                row = cur.fetchone()
            conn.commit()
        if not row:
            raise RuntimeError("Failed to create report_logs row.")
        return str(row[0])

    def mark_generated(
        self,
        report_log_id: str,
        *,
        llm_model: str | None,
        validation_passed: bool,
        fallback_used: bool,
        pdf_path_or_hash: str,
        token_usage: dict[str, Any] | None,
        forced: bool | None = None,
    ) -> None:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE report_logs
                    SET status = CASE WHEN status = 'sent' THEN 'sent' ELSE 'generated' END,
                        llm_model = %s,
                        validation_passed = %s,
                        fallback_used = %s,
                        pdf_path_or_hash = %s,
                        token_usage = %s::jsonb,
                        forced = COALESCE(%s, forced)
                    WHERE id = %s::uuid
                    """,
                    (
                        llm_model,
                        validation_passed,
                        fallback_used,
                        pdf_path_or_hash,
                        json.dumps(token_usage) if token_usage is not None else None,
                        forced,
                        report_log_id,
                    ),
                )
            conn.commit()

    def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE report_logs
                    SET status = 'sent',
                        sent_at = %s,
                        error = NULL
                    WHERE id = %s::uuid
                    """,
                    (sent_at, report_log_id),
                )
            conn.commit()

    def mark_failed(self, report_log_id: str, *, error: str) -> None:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE report_logs
                    SET status = 'failed',
                        error = %s
                    WHERE id = %s::uuid
                    """,
                    (error, report_log_id),
                )
            conn.commit()

    def is_already_sent(self, report_log_id: str) -> bool:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT status FROM report_logs WHERE id = %s::uuid", (report_log_id,))
                row = cur.fetchone()
        return bool(row and row[0] == "sent")

    def get_report_log(self, report_log_id: str) -> ReportLogRecord | None:
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id::text, to_char(period_month, 'YYYY-MM'), status, recipients,
                           recipients_hash, llm_model, validation_passed, fallback_used,
                           pdf_path_or_hash, error, token_usage, forced, is_test,
                           created_at, sent_at
                    FROM report_logs
                    WHERE id = %s::uuid
                    """,
                    (report_log_id,),
                )
                row = cur.fetchone()
        if not row:
            return None
        return ReportLogRecord(
            id=str(row[0]),
            period_month=str(row[1]),
            status=str(row[2]),
            recipients=list(row[3]) if isinstance(row[3], list) else [],
            recipients_hash=str(row[4]),
            llm_model=row[5],
            validation_passed=row[6],
            fallback_used=bool(row[7]),
            pdf_path_or_hash=row[8],
            error=row[9],
            token_usage=row[10],
            forced=bool(row[11]),
            is_test=bool(row[12]),
            created_at=row[13],
            sent_at=row[14],
        )

    @contextmanager
    def acquire_named_lock(self, lock_name: str) -> Iterator[bool]:
        lock_key = named_advisory_lock_key(lock_name)
        conn = self._connect(autocommit=True)
        acquired = False
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_try_advisory_lock(%s)", (lock_key,))
                row = cur.fetchone()
                acquired = bool(row and row[0])
            yield acquired
        finally:
            if acquired:
                try:
                    with conn.cursor() as cur:
                        cur.execute("SELECT pg_advisory_unlock(%s)", (lock_key,))
                except Exception as exc:
                    logger.warning("Failed to release advisory lock for %s: %s", lock_name, exc)
            conn.close()
