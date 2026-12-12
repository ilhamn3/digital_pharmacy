from datetime import date
import logging

import pytest
from pydantic import ValidationError

from app.schemas.report import MonthlyReportData
from app.services.report_builder import ReportBuilder
from app.services.report_data import (
    MockReportDataSource,
    ReportDataSource,
    previous_completed_colombo_month,
)
from app.tools.report_tools import ReportToolkit


class CountingDataSource(ReportDataSource):
    """Wraps a ReportDataSource and counts upstream get_monthly_report calls."""

    def __init__(self, inner: ReportDataSource) -> None:
        self._inner = inner
        self.call_count = 0

    def get_monthly_report(self, period_month: str) -> MonthlyReportData:
        self.call_count += 1
        return self._inner.get_monthly_report(period_month)


def test_toolkit_validates_arguments_and_refuses_invalid_ranges() -> None:
    today = date(2026, 11, 29)
    toolkit = ReportToolkit(MockReportDataSource(today_colombo=today), today_colombo=today)

    # Invalid month format
    with pytest.raises(ValidationError):
        toolkit.get_sales_summary("2026-13")

    with pytest.raises(ValidationError):
        toolkit.get_sales_summary("2026/10")

    # Future month
    with pytest.raises(ValidationError, match="cannot be in the future"):
        toolkit.get_sales_summary("2026-12")

    # Older than 24 months (2024-10 is 25 months before 2026-11)
    with pytest.raises(ValidationError, match="24-month limit"):
        toolkit.get_sales_summary("2024-10")

    # Boundary: exactly 24 months back (2024-11) is allowed
    summary_24m = toolkit.get_sales_summary("2024-11")
    assert summary_24m.period.from_date == date(2024, 11, 1)

    # Invalid limit bounds for get_top_products
    with pytest.raises(ValidationError):
        toolkit.get_top_products("2026-10", by="quantity", limit=0)
    with pytest.raises(ValidationError):
        toolkit.get_top_products("2026-10", by="quantity", limit=51)
    with pytest.raises(ValidationError):
        toolkit.get_top_products("2026-10", by="invalid", limit=10)  # type: ignore[arg-type]

    # Invalid days bounds for get_slow_movers
    with pytest.raises(ValidationError):
        toolkit.get_slow_movers("2026-10", days=0)
    with pytest.raises(ValidationError):
        toolkit.get_slow_movers("2026-10", days=366)


def test_all_eight_tools_log_calls_and_return_aggregated_only_data(
    caplog: pytest.LogCaptureFixture,
) -> None:
    today = date(2026, 11, 29)
    counting = CountingDataSource(MockReportDataSource(today_colombo=today))
    toolkit = ReportToolkit(counting, today_colombo=today)

    with caplog.at_level(logging.INFO, logger="pharmacy_agent.tools"):
        summary = toolkit.get_sales_summary("2026-10")
        top_qty = toolkit.get_top_products("2026-10", by="quantity", limit=2)
        top_profit = toolkit.get_top_products("2026-10", by="profit", limit=2)
        slow = toolkit.get_slow_movers("2026-10", days=90)
        risk = toolkit.get_expiry_risk("2026-10")
        cats = toolkit.get_category_breakdown("2026-10")
        credit = toolkit.get_credit_outstanding("2026-10")
        dues = toolkit.get_supplier_dues("2026-10")
        comp = toolkit.get_month_comparison("2026-10")

    # All 8 tools (9 calls) shared a single upstream fetch
    assert counting.call_count == 1
    assert len(top_qty) == 2
    assert len(top_profit) == 2
    assert comp.current == summary
    assert slow.total_item_count >= 0
    assert risk.cumulative.within_90.value_at_cost >= risk.cumulative.within_30.value_at_cost
    assert len(cats.categories) > 0
    assert credit.customer_count >= 0
    assert dues.supplier_count >= 0

    # Every tool call logged name, args, duration_ms, status=ok
    expected_tools = [
        "get_sales_summary",
        "get_top_products",
        "get_slow_movers",
        "get_expiry_risk",
        "get_category_breakdown",
        "get_credit_outstanding",
        "get_supplier_dues",
        "get_month_comparison",
    ]
    for name in expected_tools:
        assert f"tool_call name={name} " in caplog.text
    assert "duration_ms=" in caplog.text
    assert "status=ok" in caplog.text


def test_report_builder_assembles_report_with_exact_source_headline_numbers() -> None:
    today = date(2026, 11, 29)
    source = MockReportDataSource(today_colombo=today)
    expected = source.get_monthly_report("2026-10")

    counting = CountingDataSource(source)
    builder = ReportBuilder(counting, today_colombo=today)
    built = builder.build("2026-10")

    assert counting.call_count == 1
    assert built.report.month == expected.report.month == "2026-10"
    assert built.report.sales.current == expected.report.sales.current
    assert built.report.sales.change == expected.report.sales.change
    assert built.report.categories == expected.report.categories
    assert built.report.inventory_risk == expected.report.inventory_risk
    assert built.report.slow_movers == expected.report.slow_movers
    assert built.report.credit_outstanding == expected.report.credit_outstanding
    assert built.report.supplier_dues == expected.report.supplier_dues

    # Ensure zero PII keys appear anywhere in assembled JSON
    serialized = built.model_dump_json(by_alias=True)
    for forbidden in ("customerName", "customerPhone", "doctorName", "patientName", "customers"):
        assert forbidden not in serialized


def test_previous_completed_colombo_month_handles_year_boundary() -> None:
    assert previous_completed_colombo_month(date(2026, 1, 1)) == "2025-12"
    assert previous_completed_colombo_month(date(2026, 12, 1)) == "2026-11"

    builder = ReportBuilder(
        MockReportDataSource(today_colombo=date(2026, 1, 1)),
        today_colombo=date(2026, 1, 1),
    )
    built = builder.build_previous_completed_month()
    assert built.report.month == "2025-12"
    assert built.report.previous_month == "2025-11"
