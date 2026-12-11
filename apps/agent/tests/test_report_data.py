from datetime import date
from decimal import Decimal
import pytest
from pydantic import ValidationError

from app.schemas.report import (
    CreditAgeingBucket,
    CreditOutstandingSummary,
    MonthlyReportData,
    ReportPeriod,
    SalesSummary,
    TopProductItem,
)
from app.services.report_data import (
    MockReportDataSource,
    ReportDataSource,
    validate_date_range,
    validate_days,
    validate_limit,
    validate_period_month,
)


def test_report_data_source_is_abstract() -> None:
    with pytest.raises(TypeError):
        ReportDataSource()  # type: ignore[abstract]

    mock_ds = MockReportDataSource(today_colombo=date(2026, 11, 29))
    assert isinstance(mock_ds, ReportDataSource)


def test_sales_summary_accepts_phase2_camel_case_wire_json() -> None:
    """Exact example JSON from docs/phase-2-reports.md §6 must validate cleanly."""
    wire_payload = {
        "period": {"from": "2026-10-01", "to": "2026-10-31"},
        "grossSales": "1850000.00",
        "returns": "21500.00",
        "netSales": "1828500.00",
        "cogs": "1402300.45",
        "grossProfit": "426199.55",
        "marginPercent": "23.31",
        "billCount": 2210,
        "averageBill": "827.38",
        "taxCollected": "0.00",
    }
    summary = SalesSummary.model_validate(wire_payload)
    assert summary.period.from_date == date(2026, 10, 1)
    assert summary.period.to_date == date(2026, 10, 31)
    assert summary.net_sales == Decimal("1828500.00")
    assert summary.margin_percent == Decimal("23.31")
    assert summary.bill_count == 2210
    assert summary.model_dump(by_alias=True, mode="json") == wire_payload


def test_sales_summary_allows_null_margin_on_zero_sales() -> None:
    summary = SalesSummary.model_validate(
        {
            "period": {"from": "2026-10-01", "to": "2026-10-31"},
            "grossSales": "0.00",
            "returns": "0.00",
            "netSales": "0.00",
            "cogs": "0.00",
            "grossProfit": "0.00",
            "marginPercent": None,
            "billCount": 0,
            "averageBill": "0.00",
            "taxCollected": "0.00",
        }
    )
    assert summary.margin_percent is None
    assert summary.bill_count == 0


def test_sales_summary_preserves_decimal_and_rejects_float() -> None:
    summary = SalesSummary(
        period=ReportPeriod(from_date=date(2026, 10, 1), to_date=date(2026, 10, 31)),
        gross_sales=Decimal("12500.50"),
        net_sales=Decimal("12500.50"),
        cogs="8000.25",  # type: ignore[arg-type]
        gross_profit=Decimal("4500.25"),
        margin_percent=Decimal("36.00"),
        bill_count=10,
        average_bill=Decimal("1250.05"),
    )
    assert isinstance(summary.net_sales, Decimal)
    assert isinstance(summary.cogs, Decimal)
    assert summary.cogs == Decimal("8000.25")

    with pytest.raises(ValidationError, match="Float is not permitted"):
        SalesSummary(
            period=ReportPeriod(from_date=date(2026, 10, 1), to_date=date(2026, 10, 31)),
            gross_sales=Decimal("12500.50"),
            net_sales=12500.50,  # type: ignore[arg-type]
            cogs=Decimal("8000.00"),
            gross_profit=Decimal("4500.50"),
            margin_percent=Decimal("36.00"),
            bill_count=10,
            average_bill=Decimal("1250.05"),
        )


def test_schema_rejects_missing_fields_and_invalid_values() -> None:
    with pytest.raises(ValidationError):
        SalesSummary(  # type: ignore[call-arg]
            period=ReportPeriod(from_date=date(2026, 10, 1), to_date=date(2026, 10, 31)),
        )

    with pytest.raises(ValidationError):
        CreditAgeingBucket(
            bucket="invalid_bucket",  # type: ignore[arg-type]
            amount=Decimal("100.00"),
            customer_count=1,
        )

    with pytest.raises(ValidationError):
        TopProductItem(
            product_id="p-1",
            product_name="Panadol",
            category="Analgesics",
            quantity_sold=Decimal("-1.00"),
            revenue=Decimal("10.00"),
            cogs=Decimal("5.00"),
            gross_profit=Decimal("5.00"),
            margin_percent=Decimal("50.00"),
        )


def test_schema_forbids_extra_pii_fields() -> None:
    with pytest.raises(ValidationError):
        CreditOutstandingSummary.model_validate(
            {
                "asOfDate": "2026-10-31",
                "totalOutstanding": "100.00",
                "customerCount": 1,
                "ageingBuckets": [],
                "customerName": "John Doe",
            }
        )

    with pytest.raises(ValidationError):
        SalesSummary(
            period=ReportPeriod(from_date=date(2026, 10, 1), to_date=date(2026, 10, 31)),
            gross_sales=Decimal("100.00"),
            net_sales=Decimal("100.00"),
            cogs=Decimal("60.00"),
            gross_profit=Decimal("40.00"),
            margin_percent=Decimal("40.00"),
            bill_count=1,
            average_bill=Decimal("100.00"),
            customer_name="John Doe",  # type: ignore[call-arg]
        )


def test_parameter_validation_helpers() -> None:
    start, end, prev = validate_period_month("2026-01", today_colombo=date(2026, 11, 29))
    assert start == date(2026, 1, 1)
    assert end == date(2026, 1, 31)
    assert prev == "2025-12"

    with pytest.raises(ValueError, match="Invalid period_month"):
        validate_period_month("2026-13", today_colombo=date(2026, 11, 29))

    with pytest.raises(ValueError, match="cannot be in the future"):
        validate_period_month("2026-12", today_colombo=date(2026, 11, 29))

    with pytest.raises(ValueError, match="period_end"):
        validate_date_range(date(2026, 10, 31), date(2026, 10, 1))

    with pytest.raises(ValueError, match="limit"):
        validate_limit(0)

    with pytest.raises(ValueError, match="limit"):
        validate_limit(51)

    with pytest.raises(ValueError, match="days"):
        validate_days(0)

    with pytest.raises(ValueError, match="days"):
        validate_days(366)


def test_mock_report_data_source_returns_synthetic_non_pii_report() -> None:
    ds = MockReportDataSource(today_colombo=date(2026, 11, 29))
    report = ds.get_monthly_report("2026-10", slow_mover_days=90)

    assert isinstance(report, MonthlyReportData)
    assert report.is_synthetic is True
    assert "SYNTHETIC MOCK DATA" in report.shop_name
    assert report.currency == "LKR"
    assert isinstance(report.sales_summary.net_sales, Decimal)
    assert isinstance(report.expiry_risk.expired_stock.value_at_cost, Decimal)
    assert len(report.top_by_quantity.items) > 0
    assert len(report.top_by_profit.items) > 0

    # Ranking check
    qty_list = [p.quantity_sold for p in report.top_by_quantity.items]
    assert qty_list == sorted(qty_list, reverse=True)

    profit_list = [p.gross_profit for p in report.top_by_profit.items]
    assert profit_list == sorted(profit_list, reverse=True)

    # Ensure zero PII field names appear in serialized output (both camelCase and snake_case)
    serialized = report.model_dump_json(by_alias=True)
    for pii_key in (
        "customer_name",
        "customerName",
        "customer_phone",
        "customerPhone",
        "doctor_name",
        "doctorName",
        "patient_name",
        "patientName",
    ):
        assert pii_key not in serialized


def test_mock_report_data_source_rejects_invalid_by() -> None:
    ds = MockReportDataSource(today_colombo=date(2026, 11, 29))
    with pytest.raises(ValueError, match="by must be"):
        ds.get_top_products(date(2026, 10, 1), date(2026, 10, 31), by="invalid")  # type: ignore[arg-type]
