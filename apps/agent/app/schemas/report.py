from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Any, Literal
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field
from pydantic.alias_generators import to_camel


def _reject_float_decimal(value: Any) -> Any:
    """Reject IEEE-754 floats for monetary and quantity fields to prevent precision drift."""
    if isinstance(value, float):
        raise ValueError("Float is not permitted for financial or quantity fields; use Decimal or str.")
    return value


MoneyDecimal = Annotated[Decimal, BeforeValidator(_reject_float_decimal)]
QuantityDecimal = Annotated[Decimal, BeforeValidator(_reject_float_decimal)]
PercentDecimal = Annotated[Decimal, BeforeValidator(_reject_float_decimal)]


class StrictReportModel(BaseModel):
    """Base schema mirroring the Phase 2/3 camelCase JSON contract.

    - Accepts both camelCase (wire JSON from Node /internal/reports/*) and snake_case (Python).
    - Forbids all unknown fields (including any unexpected PII fields).
    """

    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        alias_generator=to_camel,
        populate_by_name=True,
    )


class ReportPeriod(StrictReportModel):
    """Inclusive Asia/Colombo date range."""

    from_date: date = Field(alias="from")
    to_date: date = Field(alias="to")


class SalesSummary(StrictReportModel):
    """Headline sales and profitability metrics from GET /internal/reports/summary."""

    period: ReportPeriod
    gross_sales: MoneyDecimal = Field(ge=Decimal("0"))
    returns: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_sales: MoneyDecimal
    cogs: MoneyDecimal
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None
    bill_count: int = Field(ge=0)
    average_bill: MoneyDecimal = Field(ge=Decimal("0"))
    tax_collected: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))


class TopProductItem(StrictReportModel):
    """Aggregated product sales row (no customer/patient/doctor data)."""

    product_id: str
    product_name: str
    category: str
    quantity_sold: QuantityDecimal = Field(ge=Decimal("0"))
    revenue: MoneyDecimal = Field(ge=Decimal("0"))
    cogs: MoneyDecimal = Field(ge=Decimal("0"))
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None


class TopProductsReport(StrictReportModel):
    """Response from GET /internal/reports/top-products."""

    period: ReportPeriod
    by: Literal["quantity", "profit"]
    limit: int = Field(ge=1, le=50)
    items: list[TopProductItem] = Field(default_factory=list)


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
    """Response from GET /internal/reports/slow-movers."""

    as_of_date: date
    days_threshold: int = Field(ge=1, le=365)
    total_value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))
    item_count: int = Field(ge=0)
    items: list[SlowMoverItem] = Field(default_factory=list)


class ExpiryBucket(StrictReportModel):
    """Value at cost and batch count for a single expiry risk window."""

    value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))
    batch_count: int = Field(ge=0)


class ExpiryRiskSummary(StrictReportModel):
    """Response from GET /internal/reports/inventory-risk."""

    as_of_date: date
    expiring_in_30_days: ExpiryBucket
    expiring_in_60_days: ExpiryBucket
    expiring_in_90_days: ExpiryBucket
    expired_stock: ExpiryBucket
    low_stock_value: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    low_stock_product_count: int = Field(default=0, ge=0)


class CategoryBreakdownItem(StrictReportModel):
    """Aggregated revenue and profit metrics by product category."""

    category: str
    revenue: MoneyDecimal = Field(ge=Decimal("0"))
    cogs: MoneyDecimal = Field(ge=Decimal("0"))
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None
    share_percent: PercentDecimal | None = Field(default=None, ge=Decimal("0"))
    bill_count: int = Field(ge=0)


class CategoryBreakdownReport(StrictReportModel):
    """Response from GET /internal/reports/categories."""

    period: ReportPeriod
    items: list[CategoryBreakdownItem] = Field(default_factory=list)


class CreditAgeingBucket(StrictReportModel):
    """Non-overlapping aggregated customer credit ageing bucket (zero PII)."""

    bucket: Literal["0-30", "31-60", "61-90", "90+"]
    amount: MoneyDecimal = Field(ge=Decimal("0"))
    customer_count: int = Field(ge=0)


class CreditOutstandingSummary(StrictReportModel):
    """Response from GET /internal/reports/credit-outstanding (strictly aggregated, zero PII)."""

    as_of_date: date
    total_outstanding: MoneyDecimal = Field(ge=Decimal("0"))
    customer_count: int = Field(ge=0)
    ageing_buckets: list[CreditAgeingBucket] = Field(default_factory=list)


class SupplierDueItem(StrictReportModel):
    """Outstanding payable balance for an active supplier."""

    supplier_id: str
    supplier_name: str
    outstanding_balance: MoneyDecimal = Field(ge=Decimal("0"))
    last_payment_date: date | None = None


class SupplierDuesSummary(StrictReportModel):
    """Response from GET /internal/reports/supplier-dues."""

    as_of_date: date
    total_outstanding: MoneyDecimal = Field(ge=Decimal("0"))
    supplier_count: int = Field(ge=0)
    suppliers: list[SupplierDueItem] = Field(default_factory=list)


class MoneyMetricDelta(StrictReportModel):
    """Month-over-month delta for a monetary metric."""

    current: MoneyDecimal
    previous: MoneyDecimal
    change_absolute: MoneyDecimal
    change_percent: PercentDecimal | None = None


class CountMetricDelta(StrictReportModel):
    """Month-over-month delta for an integer count metric."""

    current: int = Field(ge=0)
    previous: int = Field(ge=0)
    change_absolute: int
    change_percent: PercentDecimal | None = None


class MarginMetricDelta(StrictReportModel):
    """Month-over-month delta for margin percentage (in percentage points)."""

    current: PercentDecimal | None = None
    previous: PercentDecimal | None = None
    change_points: PercentDecimal | None = None


class MonthComparison(StrictReportModel):
    """Response from GET /internal/reports/compare."""

    current_month: str
    previous_month: str
    net_sales: MoneyMetricDelta
    gross_profit: MoneyMetricDelta
    margin_percent: MarginMetricDelta
    bill_count: CountMetricDelta
    average_bill: MoneyMetricDelta


class MonthlyReportData(StrictReportModel):
    """Complete structured monthly report assembled from the 8 Phase 2 report endpoints."""

    period_month: str
    period: ReportPeriod
    generated_at: datetime
    shop_name: str
    currency: Literal["LKR"] = "LKR"
    is_synthetic: bool = False
    sales_summary: SalesSummary
    month_comparison: MonthComparison
    top_by_quantity: TopProductsReport
    top_by_profit: TopProductsReport
    slow_movers: SlowMoversSummary
    expiry_risk: ExpiryRiskSummary
    category_breakdown: CategoryBreakdownReport
    credit_outstanding: CreditOutstandingSummary
    supplier_dues: SupplierDuesSummary
