"""Contract, idempotency, scheduler, and endpoint tests for weekly expiry alert emails."""

from __future__ import annotations

from datetime import datetime
import json
from pathlib import Path
import re
from typing import Any

import httpx
from pydantic import ValidationError
import pytest

from app.config import get_settings
from app.main import create_app
from app.scheduler.monthly_scheduler import (
    WEEKLY_EXPIRY_JOB_ID,
    MonthlyReportScheduler,
)
from app.schemas.expiry_alerts import ExpiryAlertsPayload
from app.services.audit_client import FakeAuditClient
from app.services.email_service import EmailDeliveryService, FakeEmailProvider
from app.services.expiry_alerts_service import (
    ExpiryAlertsDataSource,
    ExpiryAlertsService,
    FileExpiryAlertStateStore,
    HttpExpiryAlertsDataSource,
    InMemoryExpiryAlertStateStore,
    render_expiry_alert_html,
)
from app.services.report_data import ReportValidationError, get_colombo_tz
from app.services.report_log_repo import InMemoryReportLogRepository

REPO_ROOT = Path(__file__).resolve().parents[3]
CONTRACT_DOC_PATH = REPO_ROOT / "docs" / "phase-3-expiry-alerts-contract.md"
VALID_TOKEN = "w" * 32 + "_expiry_alerts_service_token"


def _load_documented_contract_example() -> dict[str, Any]:
    """Parse the exact JSON example from docs/phase-3-expiry-alerts-contract.md."""
    assert CONTRACT_DOC_PATH.exists(), f"Missing contract doc: {CONTRACT_DOC_PATH}"
    text = CONTRACT_DOC_PATH.read_text(encoding="utf-8")
    match = re.search(r"```json\s*(\{.*?\})\s*```", text, re.DOTALL)
    assert match is not None, "Could not locate JSON example block in expiry alerts contract doc."
    return json.loads(match.group(1))


def _zero_alerts_payload() -> dict[str, Any]:
    return {
        "asOf": "2027-01-04",
        "currency": "LKR",
        "timezone": "Asia/Colombo",
        "settings": {"startDays": 90, "urgentDays": 70, "deadlineDays": 60},
        "groups": {
            "returnWindow": {"batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00"},
            "urgent": {"batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00"},
            "pastDeadline": {"batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00"},
            "expired": {"batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00"},
        },
        "itemLimit": 50,
        "totalItems": 0,
        "items": [],
    }


class _StaticExpirySource(ExpiryAlertsDataSource):
    def __init__(self, payload: dict[str, Any]) -> None:
        self._payload = payload

    def get_expiry_alerts(self) -> ExpiryAlertsPayload:
        return ExpiryAlertsPayload.model_validate(self._payload)


def test_expiry_alerts_schema_matches_documented_contract_example_and_forbids_extra() -> None:
    example = _load_documented_contract_example()
    parsed = ExpiryAlertsPayload.model_validate(example)

    assert parsed.as_of.isoformat() == "2027-01-01"
    assert parsed.settings.start_days == 90
    assert parsed.settings.urgent_days == 70
    assert parsed.settings.deadline_days == 60
    assert parsed.groups.urgent.batch_count == 1
    assert parsed.groups.return_window.batch_count == 1
    assert parsed.groups.past_deadline.batch_count == 0
    assert parsed.groups.expired.batch_count == 0
    assert parsed.item_limit == 50
    assert parsed.total_items == 2
    assert parsed.has_alerts is True
    assert parsed.is_truncated is False
    assert len(parsed.items) == 2
    assert parsed.items[0].supplier_name == "ABC Pharma"
    assert parsed.items[1].supplier_name is None

    # extra="forbid" rejects unexpected / PII fields at root and item level
    bad_root = dict(example, customerName="Ruwan Bandara")
    with pytest.raises(ValidationError):
        ExpiryAlertsPayload.model_validate(bad_root)

    bad_item = json.loads(json.dumps(example))
    bad_item["items"][0]["supplierPhone"] = "+94 11 555 0101"
    with pytest.raises(ValidationError):
        ExpiryAlertsPayload.model_validate(bad_item)


def test_http_expiry_alerts_data_source_sends_no_query_params_and_validates() -> None:
    example = _load_documented_contract_example()
    seen_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        assert request.headers["Authorization"] == f"Bearer {VALID_TOKEN}"
        assert request.url.query == b""
        return httpx.Response(200, json=example)

    source = HttpExpiryAlertsDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        transport=httpx.MockTransport(handler),
    )
    payload = source.get_expiry_alerts()
    assert seen_urls == ["http://api:4000/api/internal/reports/expiry-alerts"]
    assert payload.total_items == 2

    # Drifted extra field from server -> ReportValidationError
    drifted = dict(example, unexpectedField=123)
    bad_source = HttpExpiryAlertsDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, json=drifted)),
    )
    with pytest.raises(ReportValidationError):
        bad_source.get_expiry_alerts()


def test_zero_items_sends_no_email_for_weekly_and_test() -> None:
    repo = InMemoryReportLogRepository(
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk", "partner@pharmacy.lk"],
    )
    fake_email = FakeEmailProvider()
    email_svc = EmailDeliveryService(fake_email, from_address="reports@pharmacy.lk", sleep_fn=lambda _: None)
    service = ExpiryAlertsService(
        data_source=_StaticExpirySource(_zero_alerts_payload()),
        email_service=email_svc,
        repository=repo,
        state_store=InMemoryExpiryAlertStateStore(),
    )

    monday = datetime(2027, 1, 4, 8, 0, tzinfo=get_colombo_tz())
    res = service.run_weekly(force=False, now=monday)
    assert res.status == "skipped_empty"
    assert res.total_items == 0
    assert res.recipient_count == 0
    assert len(fake_email.sent_messages) == 0

    test_res = service.run_weekly(force=True, test_recipient="owner@pharmacy.lk", now=monday)
    assert test_res.status == "skipped_empty"
    assert len(fake_email.sent_messages) == 0


def test_weekly_expiry_alerts_idempotency_lock_truncation_and_file_store(tmp_path: Path) -> None:
    example = _load_documented_contract_example()
    # Mark totalItems > itemLimit to verify truncation banner in email HTML
    example["totalItems"] = 65

    repo = InMemoryReportLogRepository(
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk", "partner@pharmacy.lk"],
    )
    fake_email = FakeEmailProvider()
    fake_audit = FakeAuditClient()
    email_svc = EmailDeliveryService(fake_email, from_address="reports@pharmacy.lk", sleep_fn=lambda _: None)
    state_store = FileExpiryAlertStateStore(tmp_path)
    service = ExpiryAlertsService(
        data_source=_StaticExpirySource(example),
        email_service=email_svc,
        repository=repo,
        state_store=state_store,
        audit_client=fake_audit,
    )

    monday = datetime(2027, 1, 4, 8, 0, tzinfo=get_colombo_tz())

    # Test run does not block the real weekly run
    t_res = service.run_weekly(force=True, test_recipient="owner@pharmacy.lk", now=monday)
    assert t_res.status == "sent"
    assert t_res.is_test is True
    assert len(fake_email.sent_messages) == 1

    # Advisory lock prevents overlapping runs
    with repo.acquire_named_lock(f"pharmacy_weekly_expiry_alert:{t_res.week_key}") as acquired:
        assert acquired is True
        locked_res = service.run_weekly(force=False, now=monday)
        assert locked_res.status == "skipped_locked"

    # First real run sends to both saved recipients
    r1 = service.run_weekly(force=False, now=monday)
    assert r1.status == "sent"
    assert r1.total_items == 65
    assert r1.recipient_count == 2
    assert len(fake_email.sent_messages) == 3

    msg = fake_email.sent_messages[-1]
    assert "Panadol 500mg" in msg.html_body
    assert "ABC Pharma" in msg.html_body
    assert "Showing the top 50 of 65" in msg.html_body
    assert "contains no AI insights" in msg.html_body
    assert msg.attachments == []

    # Second run same week -> skipped_already_sent (even with a brand new FileExpiryAlertStateStore!)
    service_restarted = ExpiryAlertsService(
        data_source=_StaticExpirySource(example),
        email_service=email_svc,
        repository=repo,
        state_store=FileExpiryAlertStateStore(tmp_path),
    )
    r2 = service_restarted.run_weekly(force=False, now=monday)
    assert r2.status == "skipped_already_sent"
    assert len(fake_email.sent_messages) == 3

    # Force=True resends cleanly
    r3 = service_restarted.run_weekly(force=True, now=monday)
    assert r3.status == "sent"
    assert len(fake_email.sent_messages) == 5


@pytest.mark.asyncio
async def test_scheduler_registers_monday_0800_colombo_expiry_alerts_job_and_endpoints(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    example = _load_documented_contract_example()
    repo = InMemoryReportLogRepository(
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk"],
    )
    fake_email = FakeEmailProvider()
    email_svc = EmailDeliveryService(fake_email, from_address="reports@pharmacy.lk", sleep_fn=lambda _: None)
    expiry_svc = ExpiryAlertsService(
        data_source=_StaticExpirySource(example),
        email_service=email_svc,
        repository=repo,
        state_store=InMemoryExpiryAlertStateStore(),
    )

    # Verify Monday 08:00 Asia/Colombo CronTrigger registration
    sched = MonthlyReportScheduler(
        report_service=None,  # type: ignore[arg-type]
        repository=repo,
        email_service=email_svc,
        expiry_alerts_service=expiry_svc,
    )
    sched.start()
    try:
        job = sched.scheduler.get_job(WEEKLY_EXPIRY_JOB_ID)
        assert job is not None
        trigger_str = str(job.trigger)
        assert "day_of_week='mon'" in trigger_str
        assert "hour='8'" in trigger_str
        assert "minute='0'" in trigger_str
    finally:
        sched.shutdown()

    # Verify POST /jobs/expiry-alerts and POST /jobs/expiry-alerts/test endpoints
    monkeypatch.setenv("APP_ENV", "test")
    monkeypatch.setenv("SCHEDULER_ENABLED", "false")
    monkeypatch.setenv("AGENT_SERVICE_TOKEN", VALID_TOKEN)
    get_settings.cache_clear()

    app = create_app()
    app.state.expiry_alerts_service = expiry_svc
    app.state.report_repo = repo
    app.state.reports_dir = tmp_path

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            assert (await client.post("/jobs/expiry-alerts", json={"force": False})).status_code == 401

            headers = {"Authorization": f"Bearer {VALID_TOKEN}"}
            r_test = await client.post(
                "/jobs/expiry-alerts/test",
                headers=headers,
                json={"email": "owner@pharmacy.lk"},
            )
            assert r_test.status_code == 200, r_test.text
            assert r_test.json()["status"] == "sent"
            assert r_test.json()["is_test"] is True

            r_now = await client.post("/jobs/expiry-alerts", headers=headers, json={"force": False})
            assert r_now.status_code == 200, r_now.text
            assert r_now.json()["status"] == "sent"

            r_dup = await client.post("/jobs/expiry-alerts", headers=headers, json={"force": False})
            assert r_dup.status_code == 200
            assert r_dup.json()["status"] == "skipped_already_sent"
    finally:
        get_settings.cache_clear()
