"""Real-DB integration tests for PostgresReportLogRepository as the restricted `pharmacy_agent` role.

Verifies against `pharmacy_test`:
- Least-privilege grants (SELECT settings, SELECT/INSERT/UPDATE report_logs; no DELETE, no POS tables)
- Non-blocking PostgreSQL advisory lock per month (`pg_try_advisory_lock`) across concurrent connections
- Idempotency (`find_sent_report_id`, `is_already_sent`, partial unique index, `is_test` isolation)
- Missed-run check (`has_any_sent_report_for_month` ignores failed/test rows, turns True on real sent row)
"""

from __future__ import annotations

from datetime import datetime
import hashlib
import os
from uuid import uuid4

import psycopg
from psycopg import errors as pg_errors
import pytest

from app.services.report_data import get_colombo_tz
from app.services.report_log_repo import (
    PostgresReportLogRepository,
    format_pdf_path_or_hash,
)

DEFAULT_TEST_AGENT_URL = "postgres://pharmacy_agent:pharmacy_agent_pass@localhost:5433/pharmacy_test"


def _resolve_agent_test_url() -> str:
    return (
        os.environ.get("TEST_AGENT_DATABASE_URL")
        or os.environ.get("AGENT_DATABASE_URL")
        or DEFAULT_TEST_AGENT_URL
    ).strip()


def _require_postgres_or_skip() -> str:
    url = _resolve_agent_test_url()
    strict = os.environ.get("REQUIRE_POSTGRES_TESTS", "").strip().lower() in ("1", "true", "yes")
    try:
        with psycopg.connect(url, connect_timeout=3) as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT current_user, current_database()")
                row = cur.fetchone()
                assert row is not None
                assert row[0] == "pharmacy_agent", f"Expected pharmacy_agent role, got {row[0]}"
                assert row[1] == "pharmacy_test", f"Expected pharmacy_test DB, got {row[1]}"
        return url
    except Exception as exc:
        if strict:
            raise AssertionError(f"PostgreSQL integration test required but unavailable ({url}): {exc}") from exc
        pytest.skip(f"pharmacy_test PostgreSQL unavailable for pharmacy_agent ({type(exc).__name__})")


def _unique_hash(tag: str) -> str:
    return hashlib.sha256(f"{tag}:{uuid4()}".encode("utf-8")).hexdigest()


def test_postgres_repo_enforces_pharmacy_agent_grants() -> None:
    url = _require_postgres_or_skip()
    repo = PostgresReportLogRepository(url)

    # Allowed: SELECT on settings
    shop_name = repo.get_shop_name()
    assert isinstance(shop_name, str) and len(shop_name) > 0
    recipients = repo.get_report_recipients()
    assert isinstance(recipients, list)

    # Allowed: INSERT, SELECT, UPDATE on report_logs
    rec_hash = _unique_hash("grants")
    log_id = repo.create_pending_log(
        period_month="2020-01",
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=True,
    )
    loaded = repo.get_report_log(log_id)
    assert loaded is not None
    assert loaded.status == "pending"
    assert loaded.period_month == "2020-01"

    repo.mark_generated(
        log_id,
        llm_model="gemini-3.5-flash-lite",
        validation_passed=True,
        fallback_used=False,
        pdf_path_or_hash=format_pdf_path_or_hash("2020-01", log_id, "a" * 64),
        token_usage={"input_tokens": 500, "output_tokens": 120, "total_tokens": 620, "calls": 1},
    )
    loaded2 = repo.get_report_log(log_id)
    assert loaded2 is not None
    assert loaded2.status == "generated"
    assert loaded2.token_usage == {"input_tokens": 500, "output_tokens": 120, "total_tokens": 620, "calls": 1}

    # Forbidden: DELETE on report_logs, UPDATE on settings, any access to core POS tables
    with psycopg.connect(url) as conn:
        for sql in (
            f"DELETE FROM report_logs WHERE id = '{log_id}'::uuid",
            "UPDATE settings SET value = '[]'::jsonb WHERE key = 'report_recipients'",
            "SELECT * FROM sales LIMIT 1",
            "SELECT * FROM batches LIMIT 1",
            "SELECT * FROM stock_movements LIMIT 1",
            "SELECT * FROM customers LIMIT 1",
        ):
            with pytest.raises(pg_errors.InsufficientPrivilege):
                with conn.cursor() as cur:
                    cur.execute(sql)
            conn.rollback()


def test_postgres_repo_advisory_lock_per_month() -> None:
    url = _require_postgres_or_skip()
    repo_a = PostgresReportLogRepository(url)
    repo_b = PostgresReportLogRepository(url)

    lock_month = "2020-02"
    other_month = "2020-03"

    with repo_a.acquire_month_lock(lock_month) as acquired_a:
        assert acquired_a is True
        # Same month on a second connection MUST fail immediately (non-blocking)
        with repo_b.acquire_month_lock(lock_month) as acquired_b:
            assert acquired_b is False
        # Different month is independent and succeeds
        with repo_b.acquire_month_lock(other_month) as acquired_other:
            assert acquired_other is True

    # Once released by connection A, connection B can acquire the lock
    with repo_b.acquire_month_lock(lock_month) as acquired_after_release:
        assert acquired_after_release is True


def test_postgres_repo_idempotency_and_partial_unique_index() -> None:
    url = _require_postgres_or_skip()
    repo = PostgresReportLogRepository(url)

    period_month = "2020-04"
    rec_hash = _unique_hash("idempotency")
    now = datetime.now(get_colombo_tz())

    assert repo.find_sent_report_id(period_month, rec_hash) is None

    # Test runs do NOT count as sent for idempotency and do not collide
    test_id = repo.create_pending_log(
        period_month=period_month,
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=True,
    )
    repo.mark_sent(test_id, sent_at=now)
    assert repo.is_already_sent(test_id) is True
    assert repo.find_sent_report_id(period_month, rec_hash) is None

    # Real run marked sent -> find_sent_report_id returns its UUID
    real_id = repo.create_pending_log(
        period_month=period_month,
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=False,
    )
    repo.mark_sent(real_id, sent_at=now)
    assert repo.find_sent_report_id(period_month, rec_hash) == real_id
    assert repo.is_already_sent(real_id) is True

    # Partial unique index uq_report_logs_period_recipients_sent blocks a second non-test sent row
    dup_id = repo.create_pending_log(
        period_month=period_month,
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=False,
    )
    with pytest.raises(pg_errors.UniqueViolation):
        repo.mark_sent(dup_id, sent_at=now)
    repo.mark_failed(dup_id, error="Duplicate blocked by unique index")


def test_postgres_repo_missed_run_check() -> None:
    url = _require_postgres_or_skip()
    repo = PostgresReportLogRepository(url)

    # Pick a random unique far-past year/month (1901..1999) so reruns never see a stale sent row
    year = 1901 + (int(uuid4().hex[:4], 16) % 90)
    month = 1 + (int(uuid4().hex[4:6], 16) % 12)
    period_month = f"{year:04d}-{month:02d}"
    rec_hash = _unique_hash("missed-run")
    now = datetime.now(get_colombo_tz())

    assert repo.has_any_sent_report_for_month(period_month) is False

    # Failed non-test row does NOT satisfy missed-run check
    failed_id = repo.create_pending_log(
        period_month=period_month,
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=False,
    )
    repo.mark_failed(failed_id, error="Resend 503")
    assert repo.has_any_sent_report_for_month(period_month) is False

    # Sent test row does NOT satisfy missed-run check
    test_id = repo.create_pending_log(
        period_month=period_month,
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=True,
    )
    repo.mark_sent(test_id, sent_at=now)
    assert repo.has_any_sent_report_for_month(period_month) is False

    # Real sent row satisfies missed-run check
    real_id = repo.create_pending_log(
        period_month=period_month,
        recipients=["owner@pharmacy.lk"],
        recipients_hash=rec_hash,
        forced=False,
        is_test=False,
    )
    repo.mark_sent(real_id, sent_at=now)
    assert repo.has_any_sent_report_for_month(period_month) is True
