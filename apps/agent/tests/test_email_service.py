import base64
from datetime import datetime
import json

import httpx
import pytest

from app.services.audit_client import AuditClientError, FakeAuditClient, HttpAuditClient
from app.services.email_service import (
    EmailAlreadySentError,
    EmailConfigError,
    EmailDeliveryError,
    EmailDeliveryService,
    EmailMessage,
    EmailValidationError,
    FakeEmailProvider,
    InMemoryReportLogStore,
    MAX_ATTACHMENT_BYTES,
    ResendProvider,
    build_idempotency_key,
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


def test_resend_provider_preserves_error_name_retry_after_and_quota_non_retry() -> None:
    msg = EmailMessage(
        from_address="reports@pharmacy.lk",
        to=["owner@pharmacy.lk"],
        subject="Monthly Business Report, October 2026, Colombo Care",
        html_body="<p>Summary</p>",
        idempotency_key="report-abc123",
    )

    # 403 unverified domain preserves Resend error name & message (not mislabeled as bad credentials)
    p403 = ResendProvider(
        api_key="re_valid_key_123456",
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                403,
                json={"statusCode": 403, "name": "validation_error", "message": "The pharmacy.lk domain is not verified."},
            )
        ),
    )
    with pytest.raises(EmailConfigError) as exc_403:
        p403.send_message(msg)
    assert "validation_error" in str(exc_403.value)
    assert "not verified" in str(exc_403.value)

    # 429 rate limit honors Retry-After header
    p429_rl = ResendProvider(
        api_key="re_valid_key_123456",
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                429,
                headers={"Retry-After": "30"},
                json={"name": "rate_limit_exceeded", "message": "Too many requests"},
            )
        ),
    )
    with pytest.raises(EmailDeliveryError) as exc_rl:
        p429_rl.send_message(msg)
    assert exc_rl.value.retryable is True
    assert exc_rl.value.retry_after_s == 30.0

    # 429 daily quota exceeded is NOT retryable
    p429_quota = ResendProvider(
        api_key="re_valid_key_123456",
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                429,
                headers={"Retry-After": "30"},
                json={"name": "daily_quota_exceeded", "message": "Daily email sending quota exceeded"},
            )
        ),
    )
    with pytest.raises(EmailDeliveryError) as exc_quota:
        p429_quota.send_message(msg)
    assert exc_quota.value.retryable is False
    assert "daily_quota_exceeded" in str(exc_quota.value)


def test_idempotency_key_sent_and_stable_across_timeout_retries() -> None:
    keys_seen: list[str] = []
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        keys_seen.append(request.headers.get("Idempotency-Key", ""))
        if attempts < 3:
            raise httpx.ReadTimeout("slow server reply")
        return httpx.Response(200, json={"id": "re_idem_ok"})

    provider = ResendProvider(api_key="re_valid_key_123456", transport=httpx.MockTransport(handler))
    svc = EmailDeliveryService(
        provider,
        from_address="reports@pharmacy.lk",
        max_retries=3,
        backoff_base_s=0.1,
        sleep_fn=lambda _: None,
    )
    svc.send_monthly_report(
        report_log_id="log-idem-1",
        period_month="2026-11",
        shop_name="Colombo Care",
        recipients=["owner@pharmacy.lk"],
        email_html="<p>Report</p>",
        pdf_bytes=b"%PDF-1.4 content",
    )

    assert attempts == 3
    assert len(set(keys_seen)) == 1
    assert keys_seen[0].startswith("report-")

    # Different PDF/HTML produces a distinct idempotency key (avoids 409 on regenerated re-run)
    k1 = build_idempotency_key("log-1", ["owner@pharmacy.lk"], "<p>v1</p>", b"pdf-v1")
    k2 = build_idempotency_key("log-1", ["owner@pharmacy.lk"], "<p>v2</p>", b"pdf-v2")
    assert k1 != k2


def test_partial_recipient_failure_still_delivers_others_and_rerun_avoids_duplicates() -> None:
    """PR #20 review point 1: B fails (422) -> A and C still receive; re-run sends only to B."""
    fake = FakeEmailProvider(
        scripted_errors=[
            None,  # A succeeds
            EmailValidationError("Resend rejected email payload with HTTP 422 (validation_error)"),  # B fails
            None,  # C still tried and succeeds
        ]
    )
    store = InMemoryReportLogStore()
    audit = FakeAuditClient()
    svc = EmailDeliveryService(
        fake,
        from_address="reports@pharmacy.lk",
        send_mode="individual",
        log_store=store,
        audit_client=audit,
        sleep_fn=lambda _: None,
    )

    with pytest.raises(EmailDeliveryError) as exc_info:
        svc.send_monthly_report(
            report_log_id="log-partial-1",
            period_month="2026-11",
            shop_name="Colombo Care",
            recipients=["a@pharmacy.lk", "b@pharmacy.lk", "c@pharmacy.lk"],
            email_html="<p>Report</p>",
            pdf_bytes=b"%PDF-1.4 ok",
        )

    assert [m.to[0] for m in fake.sent_messages] == ["a@pharmacy.lk", "c@pharmacy.lk"]
    assert exc_info.value.delivered_recipients == ["a@pharmacy.lk", "c@pharmacy.lk"]
    assert list(exc_info.value.failed_recipients.keys()) == ["b@pharmacy.lk"]
    assert store.records["log-partial-1"]["status"] == "failed"
    assert audit.events[-1].action == "REPORT_SEND_FAILED"
    assert audit.events[-1].details["deliveredCount"] == 2
    assert audit.events[-1].details["failedCount"] == 1

    # Re-run passing already_sent_recipients only sends to B (no duplicates to A or C)
    fake_rerun = FakeEmailProvider()
    svc_rerun = EmailDeliveryService(
        fake_rerun,
        from_address="reports@pharmacy.lk",
        send_mode="individual",
        log_store=store,
        audit_client=audit,
        sleep_fn=lambda _: None,
    )
    res = svc_rerun.send_monthly_report(
        report_log_id="log-partial-1",
        period_month="2026-11",
        shop_name="Colombo Care",
        recipients=["a@pharmacy.lk", "b@pharmacy.lk", "c@pharmacy.lk"],
        email_html="<p>Report</p>",
        pdf_bytes=b"%PDF-1.4 ok",
        already_sent_recipients=exc_info.value.delivered_recipients,
    )
    assert [m.to[0] for m in fake_rerun.sent_messages] == ["b@pharmacy.lk"]
    assert store.records["log-partial-1"]["status"] == "sent"
    assert [o.status for o in res.outcomes] == ["skipped", "sent", "skipped"]


def test_pre_send_validation_and_config_errors_are_recorded_and_audited() -> None:
    """PR #20 review point 3: empty recipients, invalid email, missing EMAIL_FROM, >5MB PDF are recorded."""
    # Empty recipients
    store1 = InMemoryReportLogStore()
    audit1 = FakeAuditClient()
    svc1 = EmailDeliveryService(
        FakeEmailProvider(), from_address="reports@pharmacy.lk", log_store=store1, audit_client=audit1
    )
    with pytest.raises(EmailValidationError):
        svc1.send_monthly_report(
            report_log_id="log-empty",
            period_month="2026-11",
            shop_name="Shop",
            recipients=[],
            email_html="<p>Hi</p>",
            pdf_bytes=b"%PDF-1.4",
        )
    assert store1.records["log-empty"]["status"] == "failed"
    assert audit1.events[0].action == "REPORT_SEND_FAILED"

    # Missing EMAIL_FROM
    store2 = InMemoryReportLogStore()
    audit2 = FakeAuditClient()
    svc2 = EmailDeliveryService(
        FakeEmailProvider(), from_address="", log_store=store2, audit_client=audit2
    )
    with pytest.raises(EmailConfigError):
        svc2.send_monthly_report(
            report_log_id="log-nofrom",
            period_month="2026-11",
            shop_name="Shop",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Hi</p>",
            pdf_bytes=b"%PDF-1.4",
        )
    assert store2.records["log-nofrom"]["status"] == "failed"
    assert audit2.events[0].action == "REPORT_SEND_FAILED"

    # Oversized PDF
    store3 = InMemoryReportLogStore()
    audit3 = FakeAuditClient()
    fake3 = FakeEmailProvider()
    svc3 = EmailDeliveryService(
        fake3, from_address="reports@pharmacy.lk", log_store=store3, audit_client=audit3
    )
    with pytest.raises(EmailValidationError, match="5 MB"):
        svc3.send_monthly_report(
            report_log_id="log-big",
            period_month="2026-11",
            shop_name="Shop",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Hi</p>",
            pdf_bytes=b"0" * (MAX_ATTACHMENT_BYTES + 1),
        )
    assert fake3.call_count == 0
    assert store3.records["log-big"]["status"] == "failed"
    assert audit3.events[0].action == "REPORT_SEND_FAILED"


def test_retry_honors_retry_after_and_does_not_retry_daily_quota() -> None:
    """PR #20 review point 5: honor Retry-After on 429 and skip retry on daily_quota_exceeded."""
    sleeps: list[float] = []
    fake_rl = FakeEmailProvider(
        scripted_errors=[
            EmailDeliveryError("rate_limit_exceeded", retryable=True, retry_after_s=30.0),
            None,
        ]
    )
    svc_rl = EmailDeliveryService(
        fake_rl,
        from_address="reports@pharmacy.lk",
        max_retries=3,
        backoff_base_s=1.0,
        sleep_fn=sleeps.append,
    )
    svc_rl.send_monthly_report(
        report_log_id="log-ra",
        period_month="2026-11",
        shop_name="Shop",
        recipients=["owner@pharmacy.lk"],
        email_html="<p>Hi</p>",
        pdf_bytes=b"%PDF-1.4",
    )
    assert sleeps == [30.0]

    # Daily quota exceeded fails immediately on attempt 1 (no retries)
    fake_q = FakeEmailProvider(
        scripted_errors=[EmailDeliveryError("daily_quota_exceeded", retryable=False)]
    )
    svc_q = EmailDeliveryService(
        fake_q, from_address="reports@pharmacy.lk", max_retries=3, sleep_fn=lambda _: None
    )
    with pytest.raises(EmailDeliveryError):
        svc_q.send_monthly_report(
            report_log_id="log-quota",
            period_month="2026-11",
            shop_name="Shop",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Hi</p>",
            pdf_bytes=b"%PDF-1.4",
        )
    assert fake_q.call_count == 1


def test_already_sent_guard_and_post_send_audit_before_mark_sent() -> None:
    """PR #20 review point 6: pre-send guard avoids duplicates; audit is recorded even if mark_sent throws."""
    store = InMemoryReportLogStore()
    store.mark_sent("log-done", sent_at=datetime.now())
    fake = FakeEmailProvider()
    svc = EmailDeliveryService(fake, from_address="reports@pharmacy.lk", log_store=store)
    with pytest.raises(EmailAlreadySentError):
        svc.send_monthly_report(
            report_log_id="log-done",
            period_month="2026-11",
            shop_name="Shop",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Hi</p>",
            pdf_bytes=b"%PDF-1.4",
        )
    assert fake.call_count == 0

    class FailingMarkSentStore:
        def mark_sent(self, report_log_id: str, *, sent_at: datetime) -> None:
            raise RuntimeError("unique_violation")

        def mark_failed(self, report_log_id: str, *, error: str) -> None:
            pass

    audit = FakeAuditClient()
    svc2 = EmailDeliveryService(
        FakeEmailProvider(),
        from_address="reports@pharmacy.lk",
        log_store=FailingMarkSentStore(),
        audit_client=audit,
    )
    with pytest.raises(RuntimeError, match="unique_violation"):
        svc2.send_monthly_report(
            report_log_id="log-dup-db",
            period_month="2026-11",
            shop_name="Shop",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Hi</p>",
            pdf_bytes=b"%PDF-1.4",
        )
    # Audit event was still recorded because the email actually went out
    assert len(audit.events) == 1
    assert audit.events[0].action == "REPORT_SENT"


def test_delivery_service_to_cc_mode_and_secret_scrubbing() -> None:
    fake_cc = FakeEmailProvider()
    svc_cc = EmailDeliveryService(
        fake_cc, from_address="reports@pharmacy.lk", send_mode="to_cc", sleep_fn=lambda _: None
    )
    svc_cc.send_monthly_report(
        report_log_id="log-cc",
        period_month="2026-10",
        shop_name="Colombo Care Pharmacy",
        recipients=["owner@pharmacy.lk", "partner1@pharmacy.lk", "partner2@pharmacy.lk"],
        email_html="<p>Report</p>",
        pdf_bytes=b"%PDF-1.4 ok",
    )
    assert len(fake_cc.sent_messages) == 1
    assert fake_cc.sent_messages[0].to == ["owner@pharmacy.lk"]
    assert fake_cc.sent_messages[0].cc == ["partner1@pharmacy.lk", "partner2@pharmacy.lk"]

    resend_key = "re_live_SuperSecretKey123456"
    db_url = "postgres://pharmacy_agent:super_secret_pw@postgres:5432/pharmacy_pos"
    leaky_msg = f"Failed Bearer {VALID_SERVICE_TOKEN} key={resend_key} db={db_url}"
    fake_fail = FakeEmailProvider(
        scripted_errors=[EmailDeliveryError(leaky_msg, retryable=True)] * 3
    )
    store = InMemoryReportLogStore()
    audit = FakeAuditClient()
    svc_fail = EmailDeliveryService(
        fake_fail,
        from_address="reports@pharmacy.lk",
        max_retries=3,
        log_store=store,
        audit_client=audit,
        secrets_to_redact=[resend_key, VALID_SERVICE_TOKEN],
        sleep_fn=lambda _: None,
    )
    with pytest.raises(EmailDeliveryError) as exc:
        svc_fail.send_monthly_report(
            report_log_id="log-fail-1",
            period_month="2026-11",
            shop_name="Shop",
            recipients=["owner@pharmacy.lk"],
            email_html="<p>Report</p>",
            pdf_bytes=b"%PDF-1.4 ok",
        )
    for secret in (resend_key, VALID_SERVICE_TOKEN, "super_secret_pw"):
        assert secret not in store.records["log-fail-1"]["error"]
        assert secret not in str(exc.value)
        assert secret not in str(audit.events[0].details)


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
