from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Any, Literal
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field


def _reject_float_decimal(value: Any) -> Any:
    """Reject IEEE-754 floats for monetary and quantity fields to prevent precision drift."""
    if isinstance(value, float):
        raise ValueError("Float is not permitted for financial or quantity fields; use Decimal or str.")
    return value


MoneyDecimal = Annotated[Decimal, BeforeValidator(_reject_float_decimal)]
QuantityDecimal = Annotated[Decimal, BeforeValidator(_reject_float_decimal)]
PercentDecimal = Annotated[Decimal, BeforeValidator(_reject_float_decimal)]


class StrictReportModel(BaseModel):
    """Base schema rejecting unknown fields (including any unexpected PII fields)."""

    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
    )


class SalesSummary(StrictReportModel):
    """Headline sales and profitability metrics from Phase 2 report services."""

    period_start: date
    period_end: date
    net_sales: MoneyDecimal
    tax_amount: MoneyDecimal = Decimal("0.00")
    gross_revenue: MoneyDecimal = Decimal("0.00")
    cogs: MoneyDecimal
    gross_profit: MoneyDecimal
    gross_margin_pct: PercentDecimal
    total_discount: MoneyDecimal = Decimal("0.00")
    bill_count: int = Field(ge=0)
    voided_bill_count: int = Field(default=0, ge=0)
    average_bill: MoneyDecimal
    sales_returns_total: MoneyDecimal = Decimal("0.00")


class MonthComparison(StrictReportModel):
    """Month-over-month comparison in absolute and percentage terms."""

    current_month: str
    previous_month: str
    previous_net_sales: MoneyDecimal
    net_sales_change_abs: MoneyDecimal
    net_sales_change_pct: PercentDecimal | None = None
    previous_gross_profit: MoneyDecimal
    gross_profit_change_abs: MoneyDecimal
    gross_profit_change_pct: PercentDecimal | None = None
    previous_bill_count: int = Field(ge=0)
    bill_count_change_abs: int
    bill_count_change_pct: PercentDecimal | None = None


class TopProductItem(StrictReportModel):
    """Aggregated product sales row (no customer/patient/doctor data)."""

    product_id: str
    product_name: str
    category: str
    quantity_sold: QuantityDecimal = Field(ge=Decimal("0"))
    revenue: MoneyDecimal = Field(ge=Decimal("0"))
    cogs: MoneyDecimal = Field(ge=Decimal("0"))
    gross_profit: MoneyDecimal
    margin_pct: PercentDecimal


class SlowMoverItem(StrictReportModel):
    """Slow-moving or dead stock item valued at cost."""

    product_id: str
    product_name: str
    category: str
    current_quantity: QuantityDecimal = Field(ge=Decimal("0"))
    value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))
    last_sale_date: date | None = None
    days_since_last_sale: int | None = Field(default=None, ge=0)


class SlowMoversSummary(StrictReportModel):
    """Aggregated slow/dead stock summary."""

    days_threshold: int = Field(ge=1)
    total_value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))
    item_count: int = Field(ge=0)
    items: list[SlowMoverItem] = Field(default_factory=list)


class ExpiryRiskSummary(StrictReportModel):
    """Stock value at cost across expiry risk windows and expired stock."""

    expiring_30_days_value: MoneyDecimal = Field(ge=Decimal("0"))
    expiring_30_days_batches: int = Field(ge=0)
    expiring_60_days_value: MoneyDecimal = Field(ge=Decimal("0"))
    expiring_60_days_batches: int = Field(ge=0)
    expiring_90_days_value: MoneyDecimal = Field(ge=Decimal("0"))
    expiring_90_days_batches: int = Field(ge=0)
    expired_value: MoneyDecimal = Field(ge=Decimal("0"))
    expired_batches: int = Field(ge=0)


class CategoryBreakdownItem(StrictReportModel):
    """Aggregated revenue and profit metrics by product category."""

    category: str
    revenue: MoneyDecimal = Field(ge=Decimal("0"))
    cogs: MoneyDecimal = Field(ge=Decimal("0"))
    gross_profit: MoneyDecimal
    margin_pct: PercentDecimal
    pct_of_revenue: PercentDecimal = Field(ge=Decimal("0"))
    bill_count: int = Field(ge=0)


class CreditAgeingBucket(StrictReportModel):
    """Aggregated customer credit ageing bucket (no PII)."""

    bucket: Literal["0_30_days", "31_60_days", "61_90_days", "over_90_days"]
    amount: MoneyDecimal = Field(ge=Decimal("0"))
    customer_count: int = Field(ge=0)


class CreditOutstandingSummary(StrictReportModel):
    """Strictly aggregated customer credit and ageing (zero names/phones/IDs)."""

    total_outstanding: MoneyDecimal = Field(ge=Decimal("0"))
    customer_count: int = Field(ge=0)
    ageing_buckets: list[CreditAgeingBucket] = Field(default_factory=list)


class SupplierDueItem(StrictReportModel):
    """Outstanding payable balance for an active supplier."""

    supplier_name: str
    outstanding_balance: MoneyDecimal = Field(ge=Decimal("0"))


class SupplierDuesSummary(StrictReportModel):
    """Total supplier payables summary."""

    total_outstanding: MoneyDecimal = Field(ge=Decimal("0"))
    supplier_count: int = Field(ge=0)
    suppliers: list[SupplierDueItem] = Field(default_factory=list)


class MonthlyReportData(StrictReportModel):
    """Provisional monthly report payload from Phase 2 report services or mock source."""

    period_month: str
    period_start: date
    period_end: date
    generated_at: datetime
    shop_name: str
    currency: str = "LKR"
    is_synthetic: bool = False
    sales_summary: SalesSummary
    month_comparison: MonthComparison
    top_by_quantity: list[TopProductItem] = Field(default_factory=list)
    top_by_profit: list[TopProductItem] = Field(default_factory=list)
    slow_movers: SlowMoversSummary
    expiry_risk: ExpiryRiskSummary
    category_breakdown: list[CategoryBreakdownItem] = Field(default_factory=list)
    credit_outstanding: CreditOutstandingSummary
    supplier_dues: SupplierDuesSummary
