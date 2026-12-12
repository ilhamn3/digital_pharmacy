from copy import deepcopy
from datetime import date
from decimal import Decimal
import logging
from typing import Any

import httpx
import pytest

from app.services.report_data import (
    HttpReportDataSource,
    ReportConfigError,
    ReportUpstreamError,
    ReportValidationError,
)

VALID_TOKEN = "a" * 32 + "_secret_token_never_log_me"


def _sample_wire_payload(month: str = "2026-11") -> dict[str, Any]:
    return {
        "month": month,
        "previousMonth": "2026-10",
        "period": {"from": "2026-11-01", "to": "2026-11-30"},
        "previousPeriod": {"from": "2026-10-01", "to": "2026-10-31"},
        "isCurrentMonth": False,
        "currency": "LKR",
        "timezone": "Asia/Colombo",
        "sales": {
            "current": {
                "period": {"from": "2026-11-01", "to": "2026-11-30"},
                "grossSales": "2019343.26",
                "returns": "5376.45",
                "netSales": "2013966.81",
                "cogs": "1433652.20",
                "cogsBeforeReturns": "1436145.61",
                "returnedCogs": "2493.41",
                "grossProfit": "580314.61",
                "marginPercent": "28.81",
                "billCount": 3817,
                "averageBill": "527.63",
                "taxCollected": "0.00",
                "taxRefunded": "0.00",
                "netTaxCollected": "0.00",
            },
            "previous": {
                "period": {"from": "2026-10-01", "to": "2026-10-31"},
                "grossSales": "2100000.00",
                "returns": "2321.85",
                "netSales": "2097678.15",
                "cogs": "1490000.00",
                "cogsBeforeReturns": "1491000.00",
                "returnedCogs": "1000.00",
                "grossProfit": "607678.15",
                "marginPercent": "28.96",
                "billCount": 3949,
                "averageBill": "531.19",
                "taxCollected": "0.00",
                "taxRefunded": "0.00",
                "netTaxCollected": "0.00",
            },
            "change": {
                "grossSales": {"current": "2019343.26", "previous": "2100000.00", "change": "-80656.74", "changePercent": "-3.84"},
                "returns": {"current": "5376.45", "previous": "2321.85", "change": "3054.60", "changePercent": "131.56"},
                "netSales": {"current": "2013966.81", "previous": "2097678.15", "change": "-83711.34", "changePercent": "-3.99"},
                "cogs": {"current": "1433652.20", "previous": "1490000.00", "change": "-56347.80", "changePercent": "-3.78"},
                "grossProfit": {"current": "580314.61", "previous": "607678.15", "change": "-27363.54", "changePercent": "-4.50"},
                "taxCollected": {"current": "0.00", "previous": "0.00", "change": "0.00", "changePercent": None},
                "billCount": {"current": 3817, "previous": 3949, "change": -132, "changePercent": "-3.34"},
                "averageBill": {"current": "527.63", "previous": "531.19", "change": "-3.56", "changePercent": "-0.67"},
                "marginPercent": {"current": "28.81", "previous": "28.96", "change": "-0.15", "changePercent": None},
            },
        },
        "topProducts": {
            "limit": 10,
            "byQuantity": [
                {
                    "productId": "prod-1",
                    "name": "Metformin 850mg (මෙට්ෆෝමින් / மெட்ஃபார்மின்)",
                    "genericName": "Metformin Hydrochloride",
                    "category": "Antidiabetic",
                    "quantitySold": "15199.00",
                    "quantityReturned": "0.00",
                    "netQuantity": "15199.00",
                    "grossSales": "90842.94",
                    "returns": "0.00",
                    "netSales": "90842.94",
                    "cogs": "65340.50",
                    "grossProfit": "25502.44",
                    "marginPercent": "28.07",
                    "billCount": 343,
                }
            ],
            "byProfit": [],
        },
        "categories": {
            "categories": [
                {
                    "category": "Antidiabetic",
                    "productCount": 4,
                    "grossSales": "431843.29",
                    "returns": "340.00",
                    "netSales": "431503.29",
                    "cogs": "319591.63",
                    "grossProfit": "111911.66",
                    "marginPercent": "25.94",
                    "sharePercent": "21.43",
                }
            ],
            "totals": {
                "grossSales": "2019343.26",
                "returns": "5376.45",
                "netSales": "2013966.81",
                "cogs": "1433652.20",
                "grossProfit": "580314.61",
                "marginPercent": "28.81",
            },
        },
        "inventoryRisk": {
            "asOf": "2026-12-09",
            "expiring": {
                "days0to30": {"batchCount": 1, "quantity": "10.00", "valueAtCost": "100.00"},
                "days31to60": {"batchCount": 1, "quantity": "15.00", "valueAtCost": "150.00"},
                "days61to90": {"batchCount": 2, "quantity": "44.00", "valueAtCost": "57563.31"},
            },
            "cumulative": {
                "within30": {"batchCount": 1, "quantity": "10.00", "valueAtCost": "100.00"},
                "within60": {"batchCount": 2, "quantity": "25.00", "valueAtCost": "250.00"},
                "within90": {"batchCount": 4, "quantity": "69.00", "valueAtCost": "57813.31"},
            },
            "expired": {"batchCount": 2, "quantity": "112.00", "valueAtCost": "8805.00"},
            "lowStock": {"productCount": 3, "outOfStockCount": 0, "valueAtCost": "9339.80"},
        },
        "slowMovers": {
            "asOf": "2026-12-09",
            "days": 90,
            "slowCoverDays": 180,
            "deadCount": 2,
            "slowCount": 0,
            "deadValueAtCost": "10300.00",
            "slowValueAtCost": "0.00",
        },
        "creditOutstanding": {
            "asOf": "2026-12-09",
            "customerCount": 20,
            "overLimitCount": 0,
            "balance": "87126.22",
            "ageing": {"0_30": "45617.56", "31_60": "4762.79", "61_90": "8263.50", "over_90": "28482.37"},
            "unappliedCredit": "0.00",
        },
        "supplierDues": {
            "asOf": "2026-12-09",
            "supplierCount": 4,
            "outstandingBalance": "1797422.71",
            "overdueAmount": "548638.40",
            "dueIn7DaysAmount": "0.00",
            "ageing": {"0_30": "1248784.31", "31_60": "548638.40", "61_90": "0.00", "over_90": "0.00"},
            "unappliedCredit": "0.00",
        },
    }


def test_http_data_source_fetches_and_parses_exact_headline_numbers() -> None:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_sample_wire_payload("2026-11"))

    ds = HttpReportDataSource(
        base_url="http://api:4000/",
        service_token=VALID_TOKEN,
        shop_name="Colombo Care Pharmacy",
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )

    result = ds.get_monthly_report("2026-11")

    assert len(captured) == 1
    assert captured[0].url == httpx.URL("http://api:4000/api/internal/reports/monthly?month=2026-11")
    assert captured[0].headers["Authorization"] == f"Bearer {VALID_TOKEN}"
    assert result.is_synthetic is False
    assert result.shop_name == "Colombo Care Pharmacy"
    assert result.report.sales.current.net_sales == Decimal("2013966.81")
    assert result.report.sales.current.gross_profit == Decimal("580314.61")
    assert result.report.sales.current.margin_percent == Decimal("28.81")
    assert result.report.sales.current.bill_count == 3817
    assert result.report.sales.current.average_bill == Decimal("527.63")


def test_http_data_source_rejects_missing_url_or_short_token_without_request() -> None:
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=_sample_wire_payload())

    short_ds = HttpReportDataSource(
        base_url="http://api:4000",
        service_token="too-short",
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(ReportConfigError, match="at least 32 characters"):
        short_ds.get_monthly_report("2026-11")
    assert called is False

    no_url_ds = HttpReportDataSource(
        base_url="",
        service_token=VALID_TOKEN,
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(ReportConfigError, match="NODE_API_INTERNAL_URL"):
        no_url_ds.get_monthly_report("2026-11")
    assert called is False


@pytest.mark.parametrize(
    ("status_code", "expected_exc"),
    [
        (400, ReportValidationError),
        (401, ReportConfigError),
        (403, ReportConfigError),
        (503, ReportConfigError),
    ],
)
def test_http_data_source_fails_fast_without_retry_on_config_and_validation_errors(
    status_code: int,
    expected_exc: type[Exception],
    caplog: pytest.LogCaptureFixture,
) -> None:
    attempts = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        return httpx.Response(status_code, json={"error": "FAIL"})

    ds = HttpReportDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        max_retries=3,
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )

    with caplog.at_level(logging.DEBUG, logger="pharmacy_agent.report_data"):
        with pytest.raises(expected_exc) as exc_info:
            ds.get_monthly_report("2026-11")

    assert attempts == 1
    assert VALID_TOKEN not in str(exc_info.value)
    assert VALID_TOKEN not in caplog.text


def test_http_data_source_retries_on_429_5xx_and_timeout_then_succeeds() -> None:
    attempts = 0
    sleeps: list[float] = []

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(429, headers={"Retry-After": "1.5"}, json={"error": "RATE_LIMIT_EXCEEDED"})
        if attempts == 2:
            raise httpx.ReadTimeout("timed out")
        return httpx.Response(200, json=_sample_wire_payload("2026-11"))

    ds = HttpReportDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        max_retries=3,
        backoff_base_s=0.25,
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(handler),
        sleep_fn=sleeps.append,
    )

    result = ds.get_monthly_report("2026-11")
    assert attempts == 3
    assert sleeps == [1.5, 0.5]
    assert result.report.month == "2026-11"


def test_http_data_source_raises_upstream_error_after_exhausting_retries() -> None:
    attempts = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        return httpx.Response(502, json={"error": "BAD_GATEWAY"})

    ds = HttpReportDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        max_retries=3,
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    )

    with pytest.raises(ReportUpstreamError, match="HTTP 502 after 3 attempts"):
        ds.get_monthly_report("2026-11")
    assert attempts == 3


def test_http_data_source_rejects_pii_fields_and_mismatched_month() -> None:
    # 1. Injected PII field rejected by extra="forbid"
    pii_payload = deepcopy(_sample_wire_payload("2026-11"))
    pii_payload["creditOutstanding"]["customers"] = [{"name": "Nimal Perera", "phone": "0771234567"}]

    ds_pii = HttpReportDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=pii_payload)),
    )
    with pytest.raises(ReportValidationError, match="contract validation"):
        ds_pii.get_monthly_report("2026-11")

    # 2. Mismatched month in payload
    ds_mismatch = HttpReportDataSource(
        base_url="http://api:4000",
        service_token=VALID_TOKEN,
        today_colombo=date(2026, 12, 10),
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=_sample_wire_payload("2026-10"))),
    )
    with pytest.raises(ReportValidationError, match="API returned '2026-10'"):
        ds_mismatch.get_monthly_report("2026-11")
