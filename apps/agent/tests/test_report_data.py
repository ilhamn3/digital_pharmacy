from datetime import date
from decimal import Decimal
import pytest
from pydantic import ValidationError

from app.schemas.report import (
    CreditOutstandingSummary,
    MonthlyReportData,
    MonthlyReportPayload,
    ReportPeriod,
    SalesSummary,
    SupplierDuesSummary,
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


def test_monthly_report_payload_accepts_real_phase2_internal_json() -> None:
    """Exact response shape from GET /api/internal/reports/monthly (docs/api-reports.md §8)."""
    wire_payload = {
        "month": "2026-11",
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
                    "productId": "fce4aba1-f237-405b-a023-ae90bf602ed3",
                    "name": "Metformin 850mg",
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

    parsed = MonthlyReportPayload.model_validate(wire_payload)
    assert parsed.month == "2026-11"
    assert parsed.sales.current.net_sales == Decimal("2013966.81")
    assert parsed.credit_outstanding.ageing.days_0_30 == Decimal("45617.56")
    assert parsed.supplier_dues.due_in_7_days_amount == Decimal("0.00")
    assert parsed.slow_movers.total_item_count == 2
    assert parsed.slow_movers.total_value_at_cost == Decimal("10300.00")


def test_sales_summary_allows_null_margin_and_average_bill_on_zero_sales() -> None:
    summary = SalesSummary.model_validate(
        {
            "period": {"from": "2026-10-01", "to": "2026-10-31"},
            "grossSales": "0.00",
            "returns": "0.00",
            "netSales": "0.00",
            "cogs": "0.00",
            "cogsBeforeReturns": "0.00",
            "returnedCogs": "0.00",
            "grossProfit": "0.00",
            "marginPercent": None,
            "billCount": 0,
            "averageBill": None,
            "taxCollected": "0.00",
            "taxRefunded": "0.00",
            "netTaxCollected": "0.00",
        }
    )
    assert summary.margin_percent is None
    assert summary.average_bill is None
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
        TopProductItem(
            product_id="p-1",
            name="Panadol",
            category="Analgesics",
            quantity_sold=Decimal("-1.00"),
            net_quantity=Decimal("-1.00"),
            gross_sales=Decimal("10.00"),
            net_sales=Decimal("10.00"),
            cogs=Decimal("5.00"),
            gross_profit=Decimal("5.00"),
            margin_percent=Decimal("50.00"),
            bill_count=1,
        )


def test_schema_forbids_extra_pii_fields() -> None:
    with pytest.raises(ValidationError):
        CreditOutstandingSummary.model_validate(
            {
                "asOf": "2026-10-31",
                "customerCount": 1,
                "overLimitCount": 0,
                "balance": "100.00",
                "ageing": {"0_30": "100.00", "31_60": "0.00", "61_90": "0.00", "over_90": "0.00"},
                "unappliedCredit": "0.00",
                "customers": [{"name": "John Doe", "phone": "0771234567"}],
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
    data = ds.get_monthly_report("2026-10")

    assert isinstance(data, MonthlyReportData)
    assert data.is_synthetic is True
    assert "SYNTHETIC MOCK DATA" in data.shop_name
    assert data.report.currency == "LKR"
    assert isinstance(data.report.sales.current.net_sales, Decimal)
    assert isinstance(data.report.inventory_risk.expired.value_at_cost, Decimal)
    assert len(data.report.top_products.by_quantity) > 0
    assert len(data.report.top_products.by_profit) > 0

    # Ranking check
    qty_list = [p.net_quantity for p in data.report.top_products.by_quantity]
    assert qty_list == sorted(qty_list, reverse=True)

    profit_list = [p.gross_profit for p in data.report.top_products.by_profit]
    assert profit_list == sorted(profit_list, reverse=True)

    # Ensure zero PII field names appear in serialized output (both camelCase and snake_case)
    serialized = data.model_dump_json(by_alias=True)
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


def test_net_balances_accept_negative_totals_from_store_credit_and_advances() -> None:
    # The API nets unapplied credit against what is owed, so store credit
    # (customers) or advances paid (suppliers) can push the total below zero.
    credit = CreditOutstandingSummary.model_validate(
        {
            "asOf": "2026-12-09",
            "customerCount": 2,
            "overLimitCount": 0,
            "balance": "-1250.00",
            "ageing": {"0_30": "250.00", "31_60": "0.00", "61_90": "0.00", "over_90": "0.00"},
            "unappliedCredit": "1500.00",
        }
    )
    assert credit.balance == Decimal("-1250.00")

    dues = SupplierDuesSummary.model_validate(
        {
            "asOf": "2026-12-09",
            "supplierCount": 1,
            "outstandingBalance": "-5000.00",
            "overdueAmount": "0.00",
            "dueIn7DaysAmount": "0.00",
            "ageing": {"0_30": "0.00", "31_60": "0.00", "61_90": "0.00", "over_90": "0.00"},
            "unappliedCredit": "5000.00",
        }
    )
    assert dues.outstanding_balance == Decimal("-5000.00")


def test_ageing_buckets_and_unapplied_credit_still_reject_negatives() -> None:
    base = {
        "asOf": "2026-12-09",
        "customerCount": 1,
        "overLimitCount": 0,
        "balance": "100.00",
        "ageing": {"0_30": "100.00", "31_60": "0.00", "61_90": "0.00", "over_90": "0.00"},
        "unappliedCredit": "0.00",
    }
    with pytest.raises(ValidationError):
        CreditOutstandingSummary.model_validate(
            {**base, "ageing": {**base["ageing"], "0_30": "-1.00"}}
        )
    with pytest.raises(ValidationError):
        CreditOutstandingSummary.model_validate({**base, "unappliedCredit": "-1.00"})
