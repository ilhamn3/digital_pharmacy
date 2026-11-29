from datetime import date
from decimal import Decimal
import pytest
from pydantic import ValidationError

from app.schemas.report import (
    CreditAgeingBucket,
    MonthlyReportData,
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


def test_sales_summary_preserves_decimal_and_rejects_float() -> None:
    summary = SalesSummary(
        period_start=date(2026, 10, 1),
        period_end=date(2026, 10, 31),
        net_sales=Decimal("12500.50"),
        cogs="8000.25",  # type: ignore[arg-type]
        gross_profit=Decimal("4500.25"),
        gross_margin_pct=Decimal("36.00"),
        bill_count=10,
        average_bill=Decimal("1250.05"),
    )
    assert isinstance(summary.net_sales, Decimal)
    assert isinstance(summary.cogs, Decimal)
    assert summary.cogs == Decimal("8000.25")

    with pytest.raises(ValidationError, match="Float is not permitted"):
        SalesSummary(
            period_start=date(2026, 10, 1),
            period_end=date(2026, 10, 31),
            net_sales=12500.50,  # type: ignore[arg-type]
            cogs=Decimal("8000.00"),
            gross_profit=Decimal("4500.50"),
            gross_margin_pct=Decimal("36.00"),
            bill_count=10,
            average_bill=Decimal("1250.05"),
        )


def test_schema_rejects_missing_fields_and_invalid_values() -> None:
    with pytest.raises(ValidationError):
        SalesSummary(  # type: ignore[call-arg]
            period_start=date(2026, 10, 1),
            period_end=date(2026, 10, 31),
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
            margin_pct=Decimal("50.00"),
        )


def test_schema_forbids_extra_pii_fields() -> None:
    with pytest.raises(ValidationError):
        SalesSummary(
            period_start=date(2026, 10, 1),
            period_end=date(2026, 10, 31),
            net_sales=Decimal("100.00"),
            cogs=Decimal("60.00"),
            gross_profit=Decimal("40.00"),
            gross_margin_pct=Decimal("40.00"),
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


def test_mock_report_data_source_returns_synthetic_non_pii_report() -> None:
    ds = MockReportDataSource(today_colombo=date(2026, 11, 29))
    report = ds.get_monthly_report("2026-10", slow_mover_days=90)

    assert isinstance(report, MonthlyReportData)
    assert report.is_synthetic is True
    assert "SYNTHETIC MOCK DATA" in report.shop_name
    assert report.currency == "LKR"
    assert isinstance(report.sales_summary.net_sales, Decimal)
    assert isinstance(report.expiry_risk.expired_value, Decimal)
    assert len(report.top_by_quantity) > 0
    assert len(report.top_by_profit) > 0

    # Ranking check
    qty_list = [p.quantity_sold for p in report.top_by_quantity]
    assert qty_list == sorted(qty_list, reverse=True)

    profit_list = [p.gross_profit for p in report.top_by_profit]
    assert profit_list == sorted(profit_list, reverse=True)

    # Ensure zero PII field names appear in serialized output
    serialized = report.model_dump_json()
    for pii_key in ("customer_name", "customer_phone", "doctor_name", "patient_name"):
        assert pii_key not in serialized


def test_mock_report_data_source_rejects_invalid_by() -> None:
    ds = MockReportDataSource(today_colombo=date(2026, 11, 29))
    with pytest.raises(ValueError, match="by must be"):
        ds.get_top_products(date(2026, 10, 1), date(2026, 10, 31), by="invalid")  # type: ignore[arg-type]
