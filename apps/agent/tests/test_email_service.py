import base64
import json

import httpx
import pytest

from app.services.audit_client import AuditClientError, FakeAuditClient, HttpAuditClient
from app.services.email_service import (
    EmailConfigError,
    EmailDeliveryError,
    EmailDeliveryService,
    EmailMessage,
    EmailValidationError,
    FakeEmailProvider,
    InMemoryReportLogStore,
    MAX_ATTACHMENT_BYTES,
    ResendProvider,
    build_report_subject,
    compute_recipients_hash,
    redact_secrets,
    validate_email_address,
    validate_recipients,
)

VALID_SERVICE_TOKEN = "a" * 32 + "_service_token_secret"


def test_email_validation_dedup_hash_and_subject() -> None:
    assert validate_email_address("  Owner@Pharmacy.LK ") == "owner@pharmacy.lk"
    assert validate_recipients(["Owner@Pharmacy.lk", "partner@pharmacy.lk", "owner@pharmacy.lk"]) == [
        "owner@pharmacy.lk",
        "partner@pharmacy.lk",
    ]

    # Canonical hash is order- and case-insensitive
    h1 = compute_recipients_hash(["Owner@Pharmacy.lk", "partner@pharmacy.lk"])
    h2 = compute_recipients_hash(["partner@pharmacy.lk", "owner@pharmacy.lk"])
    assert h1 == h2
    assert len(h1) == 64

    with pytest.raises(EmailValidationError):
        validate_recipients([])
    with pytest.raises(EmailValidationError):
        validate_email_address("not-an-email")
    with pytest.raises(EmailValidationError):
        validate_email_address("owner@pharmacy.lk\r\nBcc: evil@attacker.com")

    assert (
        build_report_subject("2026-10", "Colombo Care Pharmacy")
        == "Monthly Business Report, October 2026, Colombo Care Pharmacy"
    )
    assert "\n" not in build_report_subject("2026-10", "Colombo\r\nCare")


def test_resend_provider_sends_base64_attachment_and_maps_errors() -> None:
    captured: list[httpx.Request] = []

    def ok_handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json={"id": "re_msg_12345"})

    provider = ResendProvider(
        api_key="re_test_key_1234567890",
        transport=httpx.MockTransport(ok_handler),
    )
    msg = EmailMessage(
        from_address="reports@pharmacy.lk",
        to=["owner@pharmacy.lk"],
        cc=["partner@pharmacy.lk"],
        subject="Monthly Business Report, October 2026, Colombo Care",
        html_body="<p>Summary</p>",
        attachments=[],
    )
    msg_id = provider.send_message(msg)
    assert msg_id == "re_msg_12345"
    assert len(captured) == 1
    assert captured[0].headers["Authorization"] == "Bearer re_test_key_1234567890"
    sent_json = json.loads(captured[0].content.decode("utf-8"))
    assert sent_json["to"] == ["owner@pharmacy.lk"]
    assert sent_json["cc"] == ["partner@pharmacy.lk"]

    # Error mappings
    p401 = ResendProvider(api_key="re_bad_key_123456", transport=httpx.MockTransport(lambda _: httpx.Response(401)))
    with pytest.raises(EmailConfigError):
        p401.send_message(msg)

    p422 = ResendProvider(api_key="re_ok_key_1234567", transport=httpx.MockTransport(lambda _: httpx.Response(422)))
    with pytest.raises(EmailValidationError):
        p422.send_message(msg)

    p429 = ResendProvider(api_key="re_ok_key_1234567", transport=httpx.MockTransport(lambda _: httpx.Response(429)))
    with pytest.raises(EmailDeliveryError) as exc_429:
        p429.send_message(msg)
    assert exc_429.value.retryable is True

    def timeout_handler(_req: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timeout")

    p_to = ResendProvider(api_key="re_ok_key_1234567", transport=httpx.MockTransport(timeout_handler))
    with pytest.raises(EmailDeliveryError) as exc_to:
        p_to.send_message(msg)
    assert exc_to.value.retryable is True


def test_delivery_service_individual_and_to_cc_modes_log_status_and_audit() -> None:
    pdf = b"%PDF-1.4 sample report"

    # 1. Individual mode (default): sends separate emails per recipient
    fake_ind = FakeEmailProvider()
    store_ind = InMemoryReportLogStore()
    audit_ind = FakeAuditClient()
    svc_ind = EmailDeliveryService(
        fake_ind,
        from_address="Colombo Care <reports@pharmacy.lk>",
        send_mode="individual",
        log_store=store_ind,
        audit_client=audit_ind,
        sleep_fn=lambda _: None,
    )
    res_ind = svc_ind.send_monthly_report(
        report_log_id="log-001",
        period_month="2026-10",
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk", "partner@pharmacy.lk"],
        email_html="<p>Report</p>",
        pdf_bytes=pdf,
    )

    assert len(fake_ind.sent_messages) == 2
    assert fake_ind.sent_messages[0].to == ["owner@pharmacy.lk"]
    assert fake_ind.sent_messages[0].cc == []
    assert fake_ind.sent_messages[1].to == ["partner@pharmacy.lk"]
    assert fake_ind.sent_messages[0].attachments[0].filename == "monthly-report-2026-10.pdf"
    assert res_ind.message_ids == ["fake-msg-1", "fake-msg-2"]
    assert store_ind.records["log-001"]["status"] == "sent"
    assert store_ind.records["log-001"]["sent_at"] is not None
    assert len(audit_ind.events) == 1
    assert audit_ind.events[0].action == "REPORT_SENT"
    assert audit_ind.events[0].entity_id == "log-001"

    # 2. To + CC mode: sends single email with first recipient in To and rest in CC
    fake_cc = FakeEmailProvider()
    svc_cc = EmailDeliveryService(
        fake_cc,
        from_address="reports@pharmacy.lk",
        send_mode="to_cc",
        sleep_fn=lambda _: None,
    )
    svc_cc.send_monthly_report(
        report_log_id="log-002",
        period_month="2026-10",
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk", "partner1@pharmacy.lk", "partner2@pharmacy.lk"],
        email_html="<p>Report</p>",
        pdf_bytes=pdf,
    )
    assert len(fake_cc.sent_messages) == 1
    assert fake_cc.sent_messages[0].to == ["owner@pharmacy.lk"]
    assert fake_cc.sent_messages[0].cc == ["partner1@pharmacy.lk", "partner2@pharmacy.lk"]


def test_delivery_service_retries_3x_with_backoff_and_succeeds() -> None:
    fake = FakeEmailProvider(
        scripted_errors=[
            EmailDeliveryError("temporary 503", retryable=True),
            EmailDeliveryError("temporary 429", retryable=True),
            None,
        ]
    )
    sleeps: list[float] = []
    store = InMemoryReportLogStore()
    audit = FakeAuditClient()

    svc = EmailDeliveryService(
        fake,
        from_address="reports@pharmacy.lk",
        max_retries=3,
        backoff_base_s=0.5,
        log_store=store,
        audit_client=audit,
        sleep_fn=sleeps.append,
    )
    res = svc.send_monthly_report(
        report_log_id="log-retry-ok",
        period_month="2026-11",
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk"],
        email_html="<p>Report</p>",
        pdf_bytes=b"%PDF-1.4 ok",
    )

    assert fake.call_count == 3
    assert sleeps == [0.5, 1.0]
    assert res.total_attempts == 3
    assert store.records["log-retry-ok"]["status"] == "sent"
    assert audit.events[0].action == "REPORT_SENT"


def test_delivery_service_marks_failed_scrubs_secrets_and_audits_after_3_retries() -> None:
    resend_key = "re_live_SuperSecretKey123456"
    db_url = "postgres://pharmacy_agent:super_secret_pw@postgres:5432/pharmacy_pos"
    leaky_msg = (
        f"Upstream failed with Authorization: Bearer {VALID_SERVICE_TOKEN}, "
        f"key={resend_key}, db={db_url}"
    )

    fake = FakeEmailProvider(
        scripted_errors=[
            EmailDeliveryError(leaky_msg, retryable=True),
            EmailDeliveryError(leaky_msg, retryable=True),
            EmailDeliveryError(leaky_msg, retryable=True),
        ]
    )
    sleeps: list[float] = []
    store = InMemoryReportLogStore()
    audit = FakeAuditClient()

    svc = EmailDeliveryService(
        fake,
        from_address="reports@pharmacy.lk",
        max_retries=3,
        backoff_base_s=0.25,
        log_store=store,
        audit_client=audit,
        secrets_to_redact=[resend_key, VALID_SERVICE_TOKEN],
        sleep_fn=sleeps.append,
    )

    with pytest.raises(EmailDeliveryError) as exc_info:
        svc.send_monthly_report(
            report_log_id="log-fail-1",
            period_month="2026-11",
            shop_name="Colombo Care Pharmacy",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Report</p>",
            pdf_bytes=b"%PDF-1.4 ok",
        )

    assert fake.call_count == 3
    assert sleeps == [0.25, 0.5]
    assert store.records["log-fail-1"]["status"] == "failed"

    stored_error = store.records["log-fail-1"]["error"]
    for secret in (resend_key, VALID_SERVICE_TOKEN, "super_secret_pw"):
        assert secret not in stored_error
        assert secret not in str(exc_info.value)
    assert "[REDACTED]" in stored_error

    assert len(audit.events) == 1
    assert audit.events[0].action == "REPORT_SEND_FAILED"
    assert audit.events[0].entity_id == "log-fail-1"
    assert resend_key not in str(audit.events[0].details)


def test_delivery_service_rejects_oversized_pdf_before_sending() -> None:
    fake = FakeEmailProvider()
    svc = EmailDeliveryService(fake, from_address="reports@pharmacy.lk", sleep_fn=lambda _: None)

    with pytest.raises(EmailValidationError, match="5 MB"):
        svc.send_monthly_report(
            report_log_id="log-big",
            period_month="2026-11",
            shop_name="Colombo Care Pharmacy",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Report</p>",
            pdf_bytes=b"0" * (MAX_ATTACHMENT_BYTES + 1),
        )
    assert fake.call_count == 0


def test_resend_provider_encodes_pdf_attachment_as_base64() -> None:
    captured_body: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(201, json={"id": "re_attach_1"})

    provider = ResendProvider(
        api_key="re_valid_key_123456",
        transport=httpx.MockTransport(handler),
    )
    svc = EmailDeliveryService(provider, from_address="reports@pharmacy.lk", sleep_fn=lambda _: None)
    pdf_bytes = b"%PDF-1.4 attachment-content"
    svc.send_monthly_report(
        report_log_id="log-att",
        period_month="2026-11",
        shop_name="Colombo Care",
        recipients=["owner@pharmacy.lk"],
        email_html="<p>Hi</p>",
        pdf_bytes=pdf_bytes,
    )
    assert captured_body["attachments"][0]["filename"] == "monthly-report-2026-11.pdf"
    assert base64.b64decode(captured_body["attachments"][0]["content"]) == pdf_bytes


def test_http_audit_client_posts_with_bearer_token() -> None:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(201, json={"recorded": True})

    client = HttpAuditClient(
        base_url="http://api:4000",
        service_token=VALID_SERVICE_TOKEN,
        transport=httpx.MockTransport(handler),
    )
    client.emit("REPORT_GENERATED", "log-123", details={"periodMonth": "2026-11"})

    assert len(captured) == 1
    assert captured[0].url == httpx.URL("http://api:4000/api/internal/audit")
    assert captured[0].headers["Authorization"] == f"Bearer {VALID_SERVICE_TOKEN}"
    body = json.loads(captured[0].content.decode("utf-8"))
    assert body == {
        "action": "REPORT_GENERATED",
        "entity": "report_log",
        "entityId": "log-123",
        "details": {"periodMonth": "2026-11"},
    }

    bad_client = HttpAuditClient(
        base_url="http://api:4000",
        service_token=VALID_SERVICE_TOKEN,
        transport=httpx.MockTransport(lambda _: httpx.Response(401)),
    )
    with pytest.raises(AuditClientError, match="HTTP 401"):
        bad_client.emit("REPORT_SENT", "log-123")


def test_redact_secrets_scrubs_known_patterns() -> None:
    raw = "Error Bearer my_secret_tok key=AIzaSyAbcdef123456789 re_1234567890abcdef"
    cleaned = redact_secrets(raw)
    assert "my_secret_tok" not in cleaned
    assert "AIzaSyAbcdef123456789" not in cleaned
    assert "re_1234567890abcdef" not in cleaned
