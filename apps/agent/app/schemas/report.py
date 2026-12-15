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
    """Base schema mirroring GET /api/internal/reports/monthly (camelCase JSON).

    - Accepts both camelCase (wire JSON from Node) and snake_case (Python).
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
    """Headline sales and profitability metrics for a period."""

    period: ReportPeriod
    gross_sales: MoneyDecimal = Field(ge=Decimal("0"))
    returns: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_sales: MoneyDecimal
    cogs: MoneyDecimal
    cogs_before_returns: MoneyDecimal = Field(default=Decimal("0.00"))
    returned_cogs: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None
    bill_count: int = Field(ge=0)
    average_bill: MoneyDecimal | None = None
    tax_collected: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    tax_refunded: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_tax_collected: MoneyDecimal = Field(default=Decimal("0.00"))


class MoneyChange(StrictReportModel):
    """Month-over-month delta for a monetary metric."""

    current: MoneyDecimal | None = None
    previous: MoneyDecimal | None = None
    change: MoneyDecimal | None = None
    change_percent: PercentDecimal | None = None


class CountChange(StrictReportModel):
    """Month-over-month delta for an integer count metric."""

    current: int = Field(ge=0)
    previous: int = Field(ge=0)
    change: int
    change_percent: PercentDecimal | None = None


class MarginChange(StrictReportModel):
    """Month-over-month delta for margin percentage (percentage-point diff)."""

    current: PercentDecimal | None = None
    previous: PercentDecimal | None = None
    change: PercentDecimal | None = None
    change_percent: PercentDecimal | None = None


class SalesChangeSet(StrictReportModel):
    """Month-over-month deltas returned under sales.change."""

    gross_sales: MoneyChange
    returns: MoneyChange
    net_sales: MoneyChange
    cogs: MoneyChange
    gross_profit: MoneyChange
    tax_collected: MoneyChange
    bill_count: CountChange
    average_bill: MoneyChange
    margin_percent: MarginChange


class MonthlySalesSection(StrictReportModel):
    """Current month, previous month, and month-over-month changes."""

    current: SalesSummary
    previous: SalesSummary
    change: SalesChangeSet


class TopProductItem(StrictReportModel):
    """Aggregated product sales row (no customer/patient/doctor data)."""

    product_id: str
    name: str
    generic_name: str | None = None
    category: str
    quantity_sold: QuantityDecimal = Field(ge=Decimal("0"))
    quantity_returned: QuantityDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_quantity: QuantityDecimal
    gross_sales: MoneyDecimal = Field(ge=Decimal("0"))
    returns: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_sales: MoneyDecimal
    cogs: MoneyDecimal
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None
    bill_count: int = Field(ge=0)


class TopProductsSection(StrictReportModel):
    """Top products ranked by quantity and by gross profit."""

    limit: int = Field(ge=1, le=50)
    by_quantity: list[TopProductItem] = Field(default_factory=list)
    by_profit: list[TopProductItem] = Field(default_factory=list)


class CategoryBreakdownItem(StrictReportModel):
    """Aggregated revenue and profit metrics by product category."""

    category: str
    product_count: int = Field(ge=0)
    gross_sales: MoneyDecimal = Field(ge=Decimal("0"))
    returns: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_sales: MoneyDecimal
    cogs: MoneyDecimal
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None
    share_percent: PercentDecimal | None = None


class CategoryTotals(StrictReportModel):
    """Category breakdown totals (reconciles to sales.current)."""

    gross_sales: MoneyDecimal = Field(ge=Decimal("0"))
    returns: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    net_sales: MoneyDecimal
    cogs: MoneyDecimal
    gross_profit: MoneyDecimal
    margin_percent: PercentDecimal | None = None


class CategoryBreakdownSection(StrictReportModel):
    """Category breakdown and reconciling totals."""

    categories: list[CategoryBreakdownItem] = Field(default_factory=list)
    totals: CategoryTotals


class ExpiryBucket(StrictReportModel):
    """Batch count, quantity, and cost value for a single expiry band."""

    batch_count: int = Field(ge=0)
    quantity: QuantityDecimal = Field(ge=Decimal("0"))
    value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))


class ExpiringBands(StrictReportModel):
    """Disjoint expiry bands (0-30, 31-60, 61-90 days)."""

    days_0_to_30: ExpiryBucket = Field(alias="days0to30")
    days_31_to_60: ExpiryBucket = Field(alias="days31to60")
    days_61_to_90: ExpiryBucket = Field(alias="days61to90")


class CumulativeExpiryBands(StrictReportModel):
    """Cumulative expiry bands (within 30, 60, 90 days)."""

    within_30: ExpiryBucket = Field(alias="within30")
    within_60: ExpiryBucket = Field(alias="within60")
    within_90: ExpiryBucket = Field(alias="within90")


class LowStockSummary(StrictReportModel):
    """Aggregated low-stock and out-of-stock metrics."""

    product_count: int = Field(ge=0)
    out_of_stock_count: int = Field(ge=0)
    value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))


class InventoryRiskSummary(StrictReportModel):
    """Current inventory risk as of `as_of` Colombo date."""

    as_of: date
    expiring: ExpiringBands
    cumulative: CumulativeExpiryBands
    expired: ExpiryBucket
    low_stock: LowStockSummary


class SlowMoversSummary(StrictReportModel):
    """Aggregated slow-moving and dead stock totals as of `as_of` (no product rows)."""

    as_of: date
    days: int = Field(ge=1, le=365)
    slow_cover_days: int = Field(ge=1)
    dead_count: int = Field(ge=0)
    slow_count: int = Field(ge=0)
    dead_value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))
    slow_value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))

    @property
    def total_item_count(self) -> int:
        return self.dead_count + self.slow_count

    @property
    def total_value_at_cost(self) -> Decimal:
        return self.dead_value_at_cost + self.slow_value_at_cost


class AgeingBuckets(StrictReportModel):
    """Non-overlapping ageing buckets returned by creditOutstanding and supplierDues."""

    days_0_30: MoneyDecimal = Field(alias="0_30", ge=Decimal("0"))
    days_31_60: MoneyDecimal = Field(alias="31_60", ge=Decimal("0"))
    days_61_90: MoneyDecimal = Field(alias="61_90", ge=Decimal("0"))
    over_90: MoneyDecimal = Field(alias="over_90", ge=Decimal("0"))


class CreditOutstandingSummary(StrictReportModel):
    """Strictly aggregated customer credit totals as of `as_of` (zero PII)."""

    as_of: date
    customer_count: int = Field(ge=0)
    over_limit_count: int = Field(ge=0)
    # Net of store credit (owed minus unapplied credit), so it can be negative.
    balance: MoneyDecimal
    ageing: AgeingBuckets
    unapplied_credit: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))


class SupplierDuesSummary(StrictReportModel):
    """Strictly aggregated supplier payable totals as of `as_of` (no supplier rows)."""

    as_of: date
    supplier_count: int = Field(ge=0)
    # Net of advances paid (owed minus unapplied credit), so it can be negative.
    outstanding_balance: MoneyDecimal
    overdue_amount: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))
    due_in_7_days_amount: MoneyDecimal = Field(
        default=Decimal("0.00"),
        alias="dueIn7DaysAmount",
        ge=Decimal("0"),
    )
    ageing: AgeingBuckets
    unapplied_credit: MoneyDecimal = Field(default=Decimal("0.00"), ge=Decimal("0"))


class MonthlyReportPayload(StrictReportModel):
    """Exact wire response from GET /api/internal/reports/monthly."""

    month: str
    previous_month: str
    period: ReportPeriod
    previous_period: ReportPeriod
    is_current_month: bool
    currency: Literal["LKR"] = "LKR"
    timezone: str = "Asia/Colombo"
    sales: MonthlySalesSection
    top_products: TopProductsSection
    categories: CategoryBreakdownSection
    inventory_risk: InventoryRiskSummary
    slow_movers: SlowMoversSummary
    credit_outstanding: CreditOutstandingSummary
    supplier_dues: SupplierDuesSummary


class MonthlyReportData(StrictReportModel):
    """Monthly report payload enriched with agent-side metadata for PDF/email/LLM."""

    generated_at: datetime
    shop_name: str
    is_synthetic: bool = False
    report: MonthlyReportPayload
