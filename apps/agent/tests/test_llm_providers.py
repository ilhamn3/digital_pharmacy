"""Tests for multi-provider LLM support (gemini | anthropic | openai_compatible),
3-attempt cap, token usage persistence in report_logs, and LLM_ALLOW_FREE_TIER_DATA gate.
"""

from __future__ import annotations

from datetime import date
import json
import logging
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.agent.llm_client import (
    AnthropicLLMClient,
    GeminiLLMClient,
    OpenAICompatibleLLMClient,
    create_llm_client,
)
from app.config import Settings, get_settings
from app.main import create_app, lifespan
from app.schemas.insights import InsightGenerationResult
from app.schemas.report import MonthlyReportData
from app.services.email_service import EmailDeliveryService, FakeEmailProvider
from app.services.insight_generator import FALLBACK_NOTE, InsightGenerator
from app.services.pdf_generator import (
    GeneratedReportArtifacts,
    ReportPdfGenerator,
    _safe_report_path,
)
from app.services.report_builder import ReportBuilder
from app.services.report_data import MockReportDataSource
from app.services.report_log_repo import InMemoryReportLogRepository
from app.services.report_service import ReportService


def _mock_report() -> MonthlyReportData:
    return MockReportDataSource(today_colombo=date(2026, 11, 29)).get_monthly_report("2026-10")


def _valid_insights_json() -> str:
    return json.dumps(
        {
            "insights": [
                {
                    "title": "October 2026 net sales rose 12.5% to Rs. 450,000",
                    "text": (
                        "Net sales reached Rs. 450,000.00 across 320 bills, up Rs. 50,000.00 (12.50%) "
                        "versus September 2026, maintaining a 30.00% gross margin."
                    ),
                    "referencedMetrics": [
                        "sales.current.netSales",
                        "sales.current.billCount",
                        "sales.change.netSales.change",
                        "sales.change.netSales.changePercent",
                        "sales.current.marginPercent",
                    ],
                }
            ]
        }
    )


def _wrong_number_insights_json() -> str:
    return json.dumps(
        {
            "insights": [
                {
                    "title": "October sales surged to Rs. 999,999.00",
                    "text": "Net sales jumped to Rs. 999,999.00 with an invented 75.00% margin.",
                    "referencedMetrics": ["sales.current.netSales", "sales.current.marginPercent"],
                }
            ]
        }
    )


class _FastPdfGenerator(ReportPdfGenerator):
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
        pdf_bytes = f"%PDF-1.4\n% {data.report.month}\n%%EOF\n".encode("utf-8")
        target = _safe_report_path(Path(reports_dir), data.report.month, report_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(pdf_bytes)
        return GeneratedReportArtifacts(
            pdf_bytes=pdf_bytes,
            pdf_path=target,
            pdf_sha256="a" * 64,
            pdf_size_bytes=len(pdf_bytes),
            email_html=email_html,
            report_html=report_html,
        )


def test_create_llm_client_factory_selects_all_three_providers() -> None:
    gem = create_llm_client(
        Settings(
            _env_file=None,
            LLM_ENABLED=True,
            LLM_PROVIDER="gemini",
            GEMINI_API_KEY="AIzaSyFakeKey12345",
            GEMINI_MODEL="gemini-3.5-flash-lite",
        )
    )
    assert isinstance(gem, GeminiLLMClient)

    anth = create_llm_client(
        Settings(
            _env_file=None,
            LLM_ENABLED=True,
            LLM_PROVIDER="anthropic",
            ANTHROPIC_API_KEY="sk-ant-fake-key-12345",
            ANTHROPIC_MODEL="claude-sonnet-4-20250514",
        )
    )
    assert isinstance(anth, AnthropicLLMClient)

    oai = create_llm_client(
        Settings(
            _env_file=None,
            LLM_ENABLED=True,
            LLM_PROVIDER="openai_compatible",
            LLM_BASE_URL="https://integrate.api.nvidia.com/v1",
            LLM_API_KEY="nvapi-fake-key-12345",
            LLM_MODEL="meta/llama-3.3-70b-instruct",
        )
    )
    assert isinstance(oai, OpenAICompatibleLLMClient)

    # Missing LLM_BASE_URL for openai_compatible -> not configured
    missing_url = Settings(
        _env_file=None,
        LLM_ENABLED=True,
        LLM_PROVIDER="openai_compatible",
        LLM_API_KEY="nvapi-fake-key-12345",
        LLM_MODEL="meta/llama-3.3-70b-instruct",
    )
    assert missing_url.llm_configured is False
    assert create_llm_client(missing_url) is None


def test_openai_compatible_mock_server_valid_response_and_report_logs_token_usage(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Mocked OpenAI-compatible server returns valid insights; token usage is recorded in report_logs."""
    secret_key = "nvapi-super-secret-never-log-this"
    seen_requests: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url == httpx.URL("https://mock-nim.local/v1/chat/completions")
        assert request.headers["Authorization"] == f"Bearer {secret_key}"
        seen_requests.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-1",
                "model": "meta/llama-3.3-70b-instruct",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": f"```json\n{_valid_insights_json()}\n```",
                        },
                    }
                ],
                "usage": {"prompt_tokens": 1110, "completion_tokens": 240, "total_tokens": 1350},
            },
        )

    client = OpenAICompatibleLLMClient(
        base_url="https://mock-nim.local/v1",
        api_key=secret_key,
        model="meta/llama-3.3-70b-instruct",
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )

    repo = InMemoryReportLogRepository(shop_name="Colombo Care Pharmacy", recipients=["owner@pharmacy.lk"])
    fake_email = FakeEmailProvider()
    service = ReportService(
        report_builder=ReportBuilder(
            MockReportDataSource(today_colombo=date(2026, 11, 29)),
            today_colombo=date(2026, 11, 29),
        ),
        insight_generator=InsightGenerator(client, llm_enabled=True),
        pdf_generator=_FastPdfGenerator(),
        email_service=EmailDeliveryService(
            fake_email,
            from_address="reports@pharmacy.lk",
            log_store=repo,
            sleep_fn=lambda _: None,
        ),
        repository=repo,
        reports_dir=tmp_path,
        today_colombo=date(2026, 11, 29),
    )

    with caplog.at_level(logging.INFO, logger="pharmacy_agent.llm"):
        result = service.run_month("2026-10")

    assert result.status == "sent"
    assert result.validation_passed is True
    assert result.fallback_used is False
    assert len(seen_requests) == 1
    assert seen_requests[0]["model"] == "meta/llama-3.3-70b-instruct"

    rec = repo.get_report_log(result.report_log_id or "")
    assert rec is not None
    assert rec.llm_model == "meta/llama-3.3-70b-instruct"
    assert rec.token_usage == {
        "input_tokens": 1110,
        "output_tokens": 240,
        "total_tokens": 1350,
        "calls": 1,
    }
    assert secret_key not in caplog.text
    assert "input_tokens=1110" in caplog.text
    assert "output_tokens=240" in caplog.text


def test_openai_compatible_wrong_number_rejected_max_3_attempts_and_fallback_sent(tmp_path: Path) -> None:
    """Wrong number from OpenAI-compatible server is rejected, capped at 3 attempts, and fallback is sent."""
    http_calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal http_calls
        http_calls += 1
        return httpx.Response(
            200,
            json={
                "model": "llama-3.3-70b",
                "choices": [{"message": {"role": "assistant", "content": _wrong_number_insights_json()}}],
                "usage": {"prompt_tokens": 900, "completion_tokens": 100, "total_tokens": 1000},
            },
        )

    client = OpenAICompatibleLLMClient(
        base_url="https://mock-groq.local/openai/v1",
        api_key="gsk_fake_key_12345",
        model="llama-3.3-70b",
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )

    repo = InMemoryReportLogRepository(shop_name="Colombo Care Pharmacy", recipients=["owner@pharmacy.lk"])
    fake_email = FakeEmailProvider()
    service = ReportService(
        report_builder=ReportBuilder(
            MockReportDataSource(today_colombo=date(2026, 11, 29)),
            today_colombo=date(2026, 11, 29),
        ),
        # Even if caller passes max_validation_retries=5, total attempts are capped at 3 per report
        insight_generator=InsightGenerator(client, llm_enabled=True, max_validation_retries=5),
        pdf_generator=_FastPdfGenerator(),
        email_service=EmailDeliveryService(
            fake_email,
            from_address="reports@pharmacy.lk",
            log_store=repo,
            sleep_fn=lambda _: None,
        ),
        repository=repo,
        reports_dir=tmp_path,
        today_colombo=date(2026, 11, 29),
    )

    result = service.run_month("2026-10")
    assert http_calls == 3
    assert result.status == "sent"
    assert result.validation_passed is False
    assert result.fallback_used is True

    # Fallback report still sent without the invented number
    assert len(fake_email.sent_messages) == 1
    assert FALLBACK_NOTE in fake_email.sent_messages[0].html_body
    assert "999,999" not in fake_email.sent_messages[0].html_body

    rec = repo.get_report_log(result.report_log_id or "")
    assert rec is not None
    assert rec.fallback_used is True
    assert rec.token_usage is not None
    assert rec.token_usage["calls"] == 3
    assert rec.token_usage["total_tokens"] == 3000


def test_combined_transport_and_validation_retries_never_exceed_3_attempts() -> None:
    """1 transport 429 retry + 1 wrong-number response + 1 final attempt = 3 HTTP calls max."""
    http_calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal http_calls
        http_calls += 1
        if http_calls == 1:
            return httpx.Response(429, json={"error": "rate_limited"})
        return httpx.Response(
            200,
            json={
                "model": "llama-3.3-70b",
                "choices": [{"message": {"role": "assistant", "content": _wrong_number_insights_json()}}],
                "usage": {"prompt_tokens": 500, "completion_tokens": 80},
            },
        )

    client = OpenAICompatibleLLMClient(
        base_url="https://mock-openrouter.local/api/v1",
        api_key="or-fake-key",
        model="llama-3.3-70b",
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )
    gen = InsightGenerator(client, llm_enabled=True, max_validation_retries=2)
    result = gen.generate(_mock_report())

    assert http_calls == 3
    assert result.attempts == 3
    assert result.fallback_used is True


def test_anthropic_client_parses_messages_response_and_tokens() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["x-api-key"] == "sk-ant-test-key"
        return httpx.Response(
            200,
            json={
                "id": "msg_1",
                "model": "claude-sonnet-4-20250514",
                "content": [{"type": "text", "text": _valid_insights_json()}],
                "usage": {"input_tokens": 1200, "output_tokens": 250},
            },
        )

    client = AnthropicLLMClient(
        api_key="sk-ant-test-key",
        model="claude-sonnet-4-20250514",
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )
    gen = InsightGenerator(client, llm_enabled=True)
    result = gen.generate(_mock_report())

    assert result.validation_passed is True
    assert result.fallback_used is False
    assert result.llm_model == "claude-sonnet-4-20250514"
    assert result.token_usage.total_tokens == 1450


@pytest.mark.asyncio
async def test_production_refuses_to_start_with_llm_unless_free_tier_flag_acknowledged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """In production with LLM_ENABLED=true, agent refuses to start while LLM_ALLOW_FREE_TIER_DATA=false."""
    # 1. Production + LLM_ENABLED=true + LLM_ALLOW_FREE_TIER_DATA=false -> REFUSES TO START
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("LLM_ENABLED", "true")
    monkeypatch.setenv("LLM_ALLOW_FREE_TIER_DATA", "false")
    monkeypatch.setenv("SCHEDULER_ENABLED", "false")
    get_settings.cache_clear()
    try:
        app = create_app()
        with pytest.raises(RuntimeError, match="LLM_ALLOW_FREE_TIER_DATA"):
            async with lifespan(app):
                pass
    finally:
        get_settings.cache_clear()

    # 2. Production + LLM_ENABLED=true + LLM_ALLOW_FREE_TIER_DATA=true -> STARTS
    monkeypatch.setenv("LLM_ALLOW_FREE_TIER_DATA", "true")
    get_settings.cache_clear()
    try:
        app_ok = create_app()
        async with lifespan(app_ok):
            assert app_ok.state.is_ready is True
    finally:
        get_settings.cache_clear()

    # 3. Production + LLM_ENABLED=false + LLM_ALLOW_FREE_TIER_DATA=false -> STARTS (numbers-only)
    monkeypatch.setenv("LLM_ENABLED", "false")
    monkeypatch.setenv("LLM_ALLOW_FREE_TIER_DATA", "false")
    get_settings.cache_clear()
    try:
        app_no_llm = create_app()
        async with lifespan(app_no_llm):
            assert app_no_llm.state.is_ready is True
    finally:
        get_settings.cache_clear()
