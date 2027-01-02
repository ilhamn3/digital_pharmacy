from datetime import date, datetime, timezone
import hashlib
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import get_settings
from app.main import create_app
from app.scheduler.monthly_scheduler import (
    MONTHLY_JOB_ID,
    MonthlyReportScheduler,
    should_run_missed_monthly_report,
)
from app.schemas.insights import InsightGenerationResult
from app.schemas.report import MonthlyReportData
from app.services.audit_client import FakeAuditClient
from app.services.email_service import EmailDeliveryService, FakeEmailProvider
from app.services.insight_generator import InsightGenerator
from app.services.pdf_generator import (
    GeneratedReportArtifacts,
    ReportPdfGenerator,
    _safe_report_path,
)
from app.services.report_builder import ReportBuilder
from app.services.report_data import MockReportDataSource, get_colombo_tz
from app.services.report_log_repo import InMemoryReportLogRepository
from app.services.report_service import ReportService

VALID_TOKEN = "s" * 32 + "_agent_job_service_token"


class StubPdfGenerator(ReportPdfGenerator):
    """Generates real HTML email + minimal %PDF-1.4 bytes so scheduler tests run on all OSes."""

    def generate_and_save(
        self,
        data: MonthlyReportData,
        insights_result: InsightGenerationResult | None,
        *,
        report_id: str,
        reports_dir: Path | str,
    ) -> GeneratedReportArtifacts:
        email_html = self.render_email_html(data, insights_result)
        report_html = self.render_report_html(data, insights_result)
        pdf_bytes = f"%PDF-1.4\n% {data.report.month} {data.shop_name}\n%%EOF\n".encode("utf-8")
        pdf_sha256 = hashlib.sha256(pdf_bytes).hexdigest()
        target = _safe_report_path(Path(reports_dir), data.report.month, report_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(pdf_bytes)
        return GeneratedReportArtifacts(
            pdf_bytes=pdf_bytes,
            pdf_path=target,
            pdf_sha256=pdf_sha256,
            pdf_size_bytes=len(pdf_bytes),
            email_html=email_html,
            report_html=report_html,
        )


def _build_test_stack(
    tmp_path: Path,
    *,
    today_colombo: date = date(2026, 12, 2),
    recipients: list[str] | None = None,
) -> tuple[ReportService, InMemoryReportLogRepository, FakeEmailProvider, FakeAuditClient]:
    repo = InMemoryReportLogRepository(
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk", "partner@pharmacy.lk"] if recipients is None else recipients,
    )
    fake_email = FakeEmailProvider()
    fake_audit = FakeAuditClient()
    email_svc = EmailDeliveryService(
        fake_email,
        from_address="reports@pharmacy.lk",
        send_mode="individual",
        log_store=repo,
        audit_client=fake_audit,
        sleep_fn=lambda _: None,
    )
    report_svc = ReportService(
        report_builder=ReportBuilder(MockReportDataSource(today_colombo=today_colombo), today_colombo=today_colombo),
        insight_generator=InsightGenerator(None, llm_enabled=False),
        pdf_generator=StubPdfGenerator(),
        email_service=email_svc,
        repository=repo,
        reports_dir=tmp_path,
        audit_client=fake_audit,
        today_colombo=today_colombo,
    )
    return report_svc, repo, fake_email, fake_audit


def test_idempotency_running_twice_sends_one_email_and_force_resends(tmp_path: Path) -> None:
    svc, repo, fake_email, fake_audit = _build_test_stack(tmp_path)

    # First run sends to both recipients (2 individual emails)
    r1 = svc.run_month("2026-11")
    assert r1.status == "sent"
    assert r1.report_log_id is not None
    assert r1.fallback_used is True
    assert r1.pdf_path is not None and r1.pdf_path.exists()
    assert len(fake_email.sent_messages) == 2
    assert [e.action for e in fake_audit.events] == ["REPORT_GENERATED", "REPORT_SENT"]

    # Second run without force is skipped (zero duplicate emails)
    r2 = svc.run_month("2026-11")
    assert r2.status == "skipped_already_sent"
    assert r2.report_log_id == r1.report_log_id
    assert len(fake_email.sent_messages) == 2

    # Explicit force=True resends cleanly without unique-index collision
    r3 = svc.run_month("2026-11", force=True)
    assert r3.status == "sent"
    assert r3.forced is True
    assert r3.report_log_id == r1.report_log_id
    assert len(fake_email.sent_messages) == 4
    rec = repo.get_report_log(r1.report_log_id)
    assert rec is not None and rec.forced is True and rec.status == "sent"


def test_advisory_lock_prevents_overlapping_runs(tmp_path: Path) -> None:
    svc, repo, fake_email, _ = _build_test_stack(tmp_path)

    with repo.acquire_month_lock("2026-11") as acquired:
        assert acquired is True
        r = svc.run_month("2026-11")
        assert r.status == "skipped_locked"
        assert len(fake_email.sent_messages) == 0


def test_test_run_does_not_block_real_scheduled_run(tmp_path: Path) -> None:
    svc, repo, fake_email, _ = _build_test_stack(tmp_path)

    test_res = svc.run_month("2026-11", test_recipient="owner@pharmacy.lk")
    assert test_res.status == "sent"
    assert test_res.is_test is True
    assert len(fake_email.sent_messages) == 1
    assert repo.has_any_sent_report_for_month("2026-11") is False

    real_res = svc.run_month("2026-11")
    assert real_res.status == "sent"
    assert real_res.is_test is False
    assert len(fake_email.sent_messages) == 3
    assert repo.has_any_sent_report_for_month("2026-11") is True


def test_colombo_boundaries_and_missed_run_detection(tmp_path: Path) -> None:
    colombo = get_colombo_tz()

    # 05:59 Colombo on 1st -> BEFORE 06:00 schedule cutoff -> no missed run
    assert should_run_missed_monthly_report(
        datetime(2026, 12, 1, 5, 59, tzinfo=colombo), has_sent_last_month=False
    ) is None

    # UTC equivalent of 05:59 Colombo (00:29 UTC) -> no missed run
    assert should_run_missed_monthly_report(
        datetime(2026, 12, 1, 0, 29, tzinfo=timezone.utc), has_sent_last_month=False
    ) is None

    # UTC equivalent of 06:00 Colombo (00:30 UTC) -> missed run for 2026-11
    assert should_run_missed_monthly_report(
        datetime(2026, 12, 1, 0, 30, tzinfo=timezone.utc), has_sent_last_month=False
    ) == "2026-11"

    # Already sent -> no missed run
    assert should_run_missed_monthly_report(
        datetime(2026, 12, 3, 10, 0, tzinfo=colombo), has_sent_last_month=True
    ) is None

    # Colombo year boundary: 2026-01-01 00:30 UTC = 2026-01-01 06:00 Colombo -> 2025-12
    assert should_run_missed_monthly_report(
        datetime(2026, 1, 1, 0, 30, tzinfo=timezone.utc), has_sent_last_month=False
    ) == "2025-12"

    # 2025-12-31 18:29 UTC = 2025-12-31 23:59 Colombo -> still Dec 31, NOT Jan 1!
    assert should_run_missed_monthly_report(
        datetime(2025, 12, 31, 18, 29, tzinfo=timezone.utc), has_sent_last_month=False
    ) == "2025-11"

    # End-to-end scheduler missed-run check runs once, then skips on second startup
    svc, repo, fake_email, _ = _build_test_stack(tmp_path, today_colombo=date(2026, 12, 2))
    sched = MonthlyReportScheduler(report_service=svc, repository=repo)

    res1 = sched.check_and_run_missed(now=datetime(2026, 12, 2, 9, 0, tzinfo=colombo))
    assert res1 is not None
    assert res1.status == "sent"
    assert res1.period_month == "2026-11"
    assert len(fake_email.sent_messages) == 2

    res2 = sched.check_and_run_missed(now=datetime(2026, 12, 2, 10, 0, tzinfo=colombo))
    assert res2 is None
    assert len(fake_email.sent_messages) == 2


@pytest.mark.asyncio
async def test_scheduler_registers_first_of_month_0600_colombo_cron_job(tmp_path: Path) -> None:
    svc, repo, _, _ = _build_test_stack(tmp_path)
    sched = MonthlyReportScheduler(report_service=svc, repository=repo)
    sched.start()
    try:
        job = sched.scheduler.get_job(MONTHLY_JOB_ID)
        assert job is not None
        trigger_str = str(job.trigger)
        assert "day='1-5'" in trigger_str
        assert "hour='6'" in trigger_str
        assert "minute='0'" in trigger_str
    finally:
        sched.shutdown()


def test_scheduler_retries_daily_days_1_to_5_and_sends_failure_notice_after_day_5(tmp_path: Path) -> None:
    """Item 2: Retry daily on days 1-5 (idempotent) and email failure notice only after day 5 fails."""
    colombo = get_colombo_tz()
    repo = InMemoryReportLogRepository(
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk"],
    )
    notice_provider = FakeEmailProvider()
    notice_email_svc = EmailDeliveryService(
        notice_provider,
        from_address="reports@pharmacy.lk",
        send_mode="individual",
        sleep_fn=lambda _: None,
    )

    # Case A: Day 1 fails -> Day 2 succeeds -> Days 3-5 skip with zero extra emails and no failure notice
    class _FlakyBuilder(ReportBuilder):
        def __init__(self) -> None:
            super().__init__(MockReportDataSource(today_colombo=date(2026, 12, 5)), today_colombo=date(2026, 12, 5))
            self.calls = 0

        def build(self, period_month: str) -> MonthlyReportData:
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("Transient Node API 503 on day 1")
            return super().build(period_month)

    report_email_provider = FakeEmailProvider()
    report_email_svc = EmailDeliveryService(
        report_email_provider,
        from_address="reports@pharmacy.lk",
        log_store=repo,
        sleep_fn=lambda _: None,
    )
    svc = ReportService(
        report_builder=_FlakyBuilder(),
        insight_generator=InsightGenerator(None, llm_enabled=False),
        pdf_generator=StubPdfGenerator(),
        email_service=report_email_svc,
        repository=repo,
        reports_dir=tmp_path / "case_a",
        today_colombo=date(2026, 12, 5),
    )
    sched = MonthlyReportScheduler(
        report_service=svc,
        repository=repo,
        email_service=notice_email_svc,
    )

    day1 = sched._run_previous_month_sync(datetime(2026, 12, 1, 6, 0, tzinfo=colombo))
    assert day1.status == "failed"
    assert len(notice_provider.sent_messages) == 0  # Not day 5 yet

    day2 = sched._run_previous_month_sync(datetime(2026, 12, 2, 6, 0, tzinfo=colombo))
    assert day2.status == "sent"
    assert len(report_email_provider.sent_messages) == 1
    assert len(notice_provider.sent_messages) == 0

    for d in (3, 4, 5):
        res = sched._run_previous_month_sync(datetime(2026, 12, d, 6, 0, tzinfo=colombo))
        assert res.status == "skipped_already_sent"
    assert len(report_email_provider.sent_messages) == 1
    assert len(notice_provider.sent_messages) == 0

    # Case B: Fails on days 1..5 -> failure notice sent ONLY after day 5 fails
    repo_b = InMemoryReportLogRepository(
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk"],
    )

    class _AlwaysFailingBuilder(ReportBuilder):
        def __init__(self) -> None:
            super().__init__(MockReportDataSource(today_colombo=date(2026, 12, 5)), today_colombo=date(2026, 12, 5))

        def build(self, period_month: str) -> MonthlyReportData:
            raise RuntimeError("Upstream down with Bearer secret_token_1234567890")

    svc_b = ReportService(
        report_builder=_AlwaysFailingBuilder(),
        insight_generator=InsightGenerator(None, llm_enabled=False),
        pdf_generator=StubPdfGenerator(),
        email_service=EmailDeliveryService(
            FakeEmailProvider(),
            from_address="reports@pharmacy.lk",
            log_store=repo_b,
            sleep_fn=lambda _: None,
        ),
        repository=repo_b,
        reports_dir=tmp_path / "case_b",
        today_colombo=date(2026, 12, 5),
    )
    sched_b = MonthlyReportScheduler(
        report_service=svc_b,
        repository=repo_b,
        email_service=notice_email_svc,
    )

    for d in (1, 2, 3, 4):
        r = sched_b._run_previous_month_sync(datetime(2026, 12, d, 6, 0, tzinfo=colombo))
        assert r.status == "failed"
        assert len(notice_provider.sent_messages) == 0

    r5 = sched_b._run_previous_month_sync(datetime(2026, 12, 5, 6, 0, tzinfo=colombo))
    assert r5.status == "failed"
    assert len(notice_provider.sent_messages) == 1
    notice = notice_provider.sent_messages[0]
    assert notice.to == ["owner@pharmacy.lk"]
    assert "Monthly Business Report Failed" in notice.subject
    assert "November 2026" in notice.subject
    assert "days 1 to 5" in notice.html_body
    assert "secret_token_1234567890" not in notice.html_body
    assert "[REDACTED]" in notice.html_body


@pytest.mark.asyncio
async def test_agent_job_and_pdf_endpoints_enforce_service_token_and_work_end_to_end(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_ENV", "test")
    monkeypatch.setenv("SCHEDULER_ENABLED", "false")
    monkeypatch.setenv("AGENT_SERVICE_TOKEN", VALID_TOKEN)
    get_settings.cache_clear()

    svc, repo, fake_email, _ = _build_test_stack(tmp_path, today_colombo=date(2026, 12, 16))
    app = create_app()
    app.state.report_service = svc
    app.state.report_repo = repo
    app.state.reports_dir = tmp_path

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            # 1. Missing / wrong service token -> 401
            r_no_auth = await client.post("/jobs/monthly", json={"month": "2026-11"})
            assert r_no_auth.status_code == 401

            r_bad_auth = await client.post(
                "/jobs/monthly",
                headers={"Authorization": "Bearer " + "x" * 40},
                json={"month": "2026-11"},
            )
            assert r_bad_auth.status_code == 401

            auth_headers = {"Authorization": f"Bearer {VALID_TOKEN}"}

            # 2. POST /jobs/monthly -> 200 sent, then duplicate -> skipped_already_sent
            r_send = await client.post(
                "/jobs/monthly",
                headers=auth_headers,
                json={"month": "2026-11", "force": False},
            )
            assert r_send.status_code == 200, r_send.text
            body = r_send.json()
            assert body["status"] == "sent"
            assert body["period_month"] == "2026-11"
            log_id = body["report_log_id"]
            assert log_id

            r_dup = await client.post(
                "/jobs/monthly",
                headers=auth_headers,
                json={"month": "2026-11", "force": False},
            )
            assert r_dup.status_code == 200
            assert r_dup.json()["status"] == "skipped_already_sent"

            # 3. GET /reports/{id}/pdf -> streams PDF bytes
            r_pdf = await client.get(f"/reports/{log_id}/pdf", headers=auth_headers)
            assert r_pdf.status_code == 200
            assert r_pdf.headers["content-type"] == "application/pdf"
            assert r_pdf.content.startswith(b"%PDF-1.4")

            # Unknown ID -> 404
            r_missing = await client.get("/reports/nonexistent-id/pdf", headers=auth_headers)
            assert r_missing.status_code == 404

            # 4. POST /jobs/test -> 200 is_test=True; invalid email -> 400
            r_test = await client.post(
                "/jobs/test",
                headers=auth_headers,
                json={"month": "2026-11", "email": "owner@pharmacy.lk"},
            )
            assert r_test.status_code == 200
            assert r_test.json()["status"] == "sent"
            assert r_test.json()["is_test"] is True

            r_bad_email = await client.post(
                "/jobs/test",
                headers=auth_headers,
                json={"month": "2026-11", "email": "not-an-email"},
            )
            assert r_bad_email.status_code == 400

            # 5. Short token in env -> 503 INTERNAL_API_DISABLED
            monkeypatch.setenv("AGENT_SERVICE_TOKEN", "short")
            get_settings.cache_clear()
            r_disabled = await client.post(
                "/jobs/monthly",
                headers={"Authorization": "Bearer short"},
                json={"month": "2026-11"},
            )
            assert r_disabled.status_code == 503
    finally:
        get_settings.cache_clear()

    assert len(fake_email.sent_messages) == 3  # 2 from real run + 1 from test run
