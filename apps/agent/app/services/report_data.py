from __future__ import annotations

from abc import ABC, abstractmethod
import calendar
from datetime import date, datetime, timedelta, timezone, tzinfo
from decimal import Decimal
import re
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.schemas.report import (
    CategoryBreakdownItem,
    CategoryBreakdownReport,
    CountMetricDelta,
    CreditAgeingBucket,
    CreditOutstandingSummary,
    ExpiryBucket,
    ExpiryRiskSummary,
    MarginMetricDelta,
    MoneyMetricDelta,
    MonthComparison,
    MonthlyReportData,
    ReportPeriod,
    SalesSummary,
    SlowMoverItem,
    SlowMoversSummary,
    SupplierDueItem,
    SupplierDuesSummary,
    TopProductItem,
    TopProductsReport,
)

PERIOD_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


def get_colombo_tz() -> tzinfo:
    """Return Asia/Colombo tzinfo, falling back to fixed UTC+05:30 if tzdata is absent."""
    try:
        return ZoneInfo("Asia/Colombo")
    except ZoneInfoNotFoundError:
        return timezone(timedelta(hours=5, minutes=30), name="Asia/Colombo")


def validate_date_range(period_start: date, period_end: date) -> None:
    """Validate that period_end is on or after period_start."""
    if period_end < period_start:
        raise ValueError("period_end must be greater than or equal to period_start")


def validate_period_month(period_month: str, today_colombo: date | None = None) -> tuple[date, date, str]:
    """Validate YYYY-MM and return (period_start, period_end, previous_month_str)."""
    if not PERIOD_MONTH_RE.match(period_month):
        raise ValueError(f"Invalid period_month '{period_month}'. Expected YYYY-MM.")

    year, month = map(int, period_month.split("-"))
    period_start = date(year, month, 1)
    last_day = calendar.monthrange(year, month)[1]
    period_end = date(year, month, last_day)

    ref_today = today_colombo or datetime.now(get_colombo_tz()).date()
    current_month_start = date(ref_today.year, ref_today.month, 1)
    if period_start > current_month_start:
        raise ValueError(f"period_month '{period_month}' cannot be in the future.")

    prev_month = f"{year - 1}-12" if month == 1 else f"{year}-{month - 1:02d}"
    return period_start, period_end, prev_month


def validate_limit(limit: int, max_limit: int = 50) -> int:
    """Validate top-N query limit."""
    if limit < 1 or limit > max_limit:
        raise ValueError(f"limit must be between 1 and {max_limit}")
    return limit


def validate_days(days: int, max_days: int = 365) -> int:
    """Validate lookback days parameter."""
    if days < 1 or days > max_days:
        raise ValueError(f"days must be between 1 and {max_days}")
    return days


class ReportDataSource(ABC):
    """Abstract data contract for Phase 2 report services.

    In production, this will be implemented by an HTTP client calling Node.js
    apps/api /internal/reports/* endpoints. Python must not query financial SQL directly.
    """

    @abstractmethod
    def get_sales_summary(self, period_start: date, period_end: date) -> SalesSummary:
        """Fetch headline sales, COGS, profit, margin, and bill counts."""

    @abstractmethod
    def get_top_products(
        self,
        period_start: date,
        period_end: date,
        by: Literal["quantity", "profit"],
        limit: int = 10,
    ) -> TopProductsReport:
        """Fetch top-selling products ranked by quantity or profit."""

    @abstractmethod
    def get_slow_movers(self, as_of_date: date, days: int = 90) -> SlowMoversSummary:
        """Fetch slow-moving or dead stock valued at cost."""

    @abstractmethod
    def get_expiry_risk(self, as_of_date: date) -> ExpiryRiskSummary:
        """Fetch stock value expiring in 30/60/90 days, already-expired stock, and low stock."""

    @abstractmethod
    def get_category_breakdown(
        self,
        period_start: date,
        period_end: date,
    ) -> CategoryBreakdownReport:
        """Fetch revenue and profit breakdown by category."""

    @abstractmethod
    def get_credit_outstanding(self, as_of_date: date) -> CreditOutstandingSummary:
        """Fetch strictly aggregated customer credit and ageing buckets (zero PII)."""

    @abstractmethod
    def get_supplier_dues(self, as_of_date: date) -> SupplierDuesSummary:
        """Fetch outstanding supplier payable balances."""

    @abstractmethod
    def get_month_comparison(self, period_month: str) -> MonthComparison:
        """Fetch month-over-month deltas in absolute and percentage terms."""

    @abstractmethod
    def get_monthly_report(
        self,
        period_month: str,
        slow_mover_days: int = 90,
    ) -> MonthlyReportData:
        """Fetch the complete structured monthly report payload."""


class MockReportDataSource(ReportDataSource):
    """SYNTHETIC TEST DATA ONLY — for local development and automated tests.

    Never present MockReportDataSource outputs as real pharmacy financial data.
    Replace with HttpReportDataSource once Phase 2 endpoints are available.
    """

    def __init__(self, today_colombo: date | None = None) -> None:
        self._today_colombo = today_colombo

    def get_sales_summary(self, period_start: date, period_end: date) -> SalesSummary:
        validate_date_range(period_start, period_end)
        return SalesSummary(
            period=ReportPeriod(from_date=period_start, to_date=period_end),
            gross_sales=Decimal("455000.00"),
            returns=Decimal("5000.00"),
            net_sales=Decimal("450000.00"),
            cogs=Decimal("315000.00"),
            gross_profit=Decimal("135000.00"),
            margin_percent=Decimal("30.00"),
            bill_count=320,
            average_bill=Decimal("1406.25"),
            tax_collected=Decimal("0.00"),
        )

    def get_top_products(
        self,
        period_start: date,
        period_end: date,
        by: Literal["quantity", "profit"],
        limit: int = 10,
    ) -> TopProductsReport:
        validate_date_range(period_start, period_end)
        validate_limit(limit)
        if by not in ("quantity", "profit"):
            raise ValueError("by must be 'quantity' or 'profit'")

        items = [
            TopProductItem(
                product_id="mock-prod-001",
                product_name="Paracetamol 500mg Tablet",
                category="Analgesics",
                quantity_sold=Decimal("1200.00"),
                revenue=Decimal("6000.00"),
                cogs=Decimal("3600.00"),
                gross_profit=Decimal("2400.00"),
                margin_percent=Decimal("40.00"),
            ),
            TopProductItem(
                product_id="mock-prod-002",
                product_name="Amoxicillin 500mg Capsule",
                category="Antibiotics",
                quantity_sold=Decimal("450.00"),
                revenue=Decimal("22500.00"),
                cogs=Decimal("15750.00"),
                gross_profit=Decimal("6750.00"),
                margin_percent=Decimal("30.00"),
            ),
            TopProductItem(
                product_id="mock-prod-003",
                product_name="Vitamin C 100mg (සින්තටික් / சோதனை)",
                category="Vitamins",
                quantity_sold=Decimal("600.00"),
                revenue=Decimal("9000.00"),
                cogs=Decimal("5400.00"),
                gross_profit=Decimal("3600.00"),
                margin_percent=Decimal("40.00"),
            ),
        ]
        if by == "quantity":
            ranked = sorted(items, key=lambda x: x.quantity_sold, reverse=True)
        else:
            ranked = sorted(items, key=lambda x: x.gross_profit, reverse=True)
        return TopProductsReport(
            period=ReportPeriod(from_date=period_start, to_date=period_end),
            by=by,
            limit=limit,
            items=ranked[:limit],
        )

    def get_slow_movers(self, as_of_date: date, days: int = 90) -> SlowMoversSummary:
        validate_days(days)
        items = [
            SlowMoverItem(
                product_id="mock-prod-slow-001",
                product_name="Multivitamin Syrup 200ml",
                category="Supplements",
                current_quantity=Decimal("24.00"),
                value_at_cost=Decimal("18000.00"),
                last_sale_date=as_of_date - timedelta(days=days + 15),
                days_since_last_sale=days + 15,
            )
        ]
        return SlowMoversSummary(
            as_of_date=as_of_date,
            days_threshold=days,
            total_value_at_cost=Decimal("18000.00"),
            item_count=len(items),
            items=items,
        )

    def get_expiry_risk(self, as_of_date: date) -> ExpiryRiskSummary:
        return ExpiryRiskSummary(
            as_of_date=as_of_date,
            expiring_in_30_days=ExpiryBucket(value_at_cost=Decimal("12500.00"), batch_count=2),
            expiring_in_60_days=ExpiryBucket(value_at_cost=Decimal("24000.00"), batch_count=4),
            expiring_in_90_days=ExpiryBucket(value_at_cost=Decimal("31000.00"), batch_count=5),
            expired_stock=ExpiryBucket(value_at_cost=Decimal("3200.00"), batch_count=1),
            low_stock_value=Decimal("9500.00"),
            low_stock_product_count=3,
        )

    def get_category_breakdown(
        self,
        period_start: date,
        period_end: date,
    ) -> CategoryBreakdownReport:
        validate_date_range(period_start, period_end)
        return CategoryBreakdownReport(
            period=ReportPeriod(from_date=period_start, to_date=period_end),
            items=[
                CategoryBreakdownItem(
                    category="Antibiotics",
                    revenue=Decimal("225000.00"),
                    cogs=Decimal("157500.00"),
                    gross_profit=Decimal("67500.00"),
                    margin_percent=Decimal("30.00"),
                    share_percent=Decimal("50.00"),
                    bill_count=160,
                ),
                CategoryBreakdownItem(
                    category="Analgesics",
                    revenue=Decimal("135000.00"),
                    cogs=Decimal("94500.00"),
                    gross_profit=Decimal("40500.00"),
                    margin_percent=Decimal("30.00"),
                    share_percent=Decimal("30.00"),
                    bill_count=110,
                ),
                CategoryBreakdownItem(
                    category="Vitamins",
                    revenue=Decimal("90000.00"),
                    cogs=Decimal("63000.00"),
                    gross_profit=Decimal("27000.00"),
                    margin_percent=Decimal("30.00"),
                    share_percent=Decimal("20.00"),
                    bill_count=50,
                ),
            ],
        )

    def get_credit_outstanding(self, as_of_date: date) -> CreditOutstandingSummary:
        return CreditOutstandingSummary(
            as_of_date=as_of_date,
            total_outstanding=Decimal("42000.00"),
            customer_count=6,
            ageing_buckets=[
                CreditAgeingBucket(bucket="0-30", amount=Decimal("25000.00"), customer_count=4),
                CreditAgeingBucket(bucket="31-60", amount=Decimal("12000.00"), customer_count=1),
                CreditAgeingBucket(bucket="61-90", amount=Decimal("5000.00"), customer_count=1),
                CreditAgeingBucket(bucket="90+", amount=Decimal("0.00"), customer_count=0),
            ],
        )

    def get_supplier_dues(self, as_of_date: date) -> SupplierDuesSummary:
        return SupplierDuesSummary(
            as_of_date=as_of_date,
            total_outstanding=Decimal("85000.00"),
            supplier_count=2,
            suppliers=[
                SupplierDueItem(
                    supplier_id="mock-sup-001",
                    supplier_name="Synthetic Pharma Distributors",
                    outstanding_balance=Decimal("55000.00"),
                    last_payment_date=as_of_date - timedelta(days=12),
                ),
                SupplierDueItem(
                    supplier_id="mock-sup-002",
                    supplier_name="Mock Med Supplies",
                    outstanding_balance=Decimal("30000.00"),
                    last_payment_date=None,
                ),
            ],
        )

    def get_month_comparison(self, period_month: str) -> MonthComparison:
        _, _, prev_month = validate_period_month(period_month, today_colombo=self._today_colombo)
        return MonthComparison(
            current_month=period_month,
            previous_month=prev_month,
            net_sales=MoneyMetricDelta(
                current=Decimal("450000.00"),
                previous=Decimal("400000.00"),
                change_absolute=Decimal("50000.00"),
                change_percent=Decimal("12.50"),
            ),
            gross_profit=MoneyMetricDelta(
                current=Decimal("135000.00"),
                previous=Decimal("120000.00"),
                change_absolute=Decimal("15000.00"),
                change_percent=Decimal("12.50"),
            ),
            margin_percent=MarginMetricDelta(
                current=Decimal("30.00"),
                previous=Decimal("30.00"),
                change_points=Decimal("0.00"),
            ),
            bill_count=CountMetricDelta(
                current=320,
                previous=290,
                change_absolute=30,
                change_percent=Decimal("10.34"),
            ),
            average_bill=MoneyMetricDelta(
                current=Decimal("1406.25"),
                previous=Decimal("1379.31"),
                change_absolute=Decimal("26.94"),
                change_percent=Decimal("1.95"),
            ),
        )

    def get_monthly_report(
        self,
        period_month: str,
        slow_mover_days: int = 90,
    ) -> MonthlyReportData:
        period_start, period_end, _ = validate_period_month(
            period_month,
            today_colombo=self._today_colombo,
        )
        validate_days(slow_mover_days)

        return MonthlyReportData(
            period_month=period_month,
            period=ReportPeriod(from_date=period_start, to_date=period_end),
            generated_at=datetime.now(get_colombo_tz()),
            shop_name="Lanka Health Pharmacy (SYNTHETIC MOCK DATA)",
            currency="LKR",
            is_synthetic=True,
            sales_summary=self.get_sales_summary(period_start, period_end),
            month_comparison=self.get_month_comparison(period_month),
            top_by_quantity=self.get_top_products(period_start, period_end, by="quantity", limit=10),
            top_by_profit=self.get_top_products(period_start, period_end, by="profit", limit=10),
            slow_movers=self.get_slow_movers(period_end, days=slow_mover_days),
            expiry_risk=self.get_expiry_risk(period_end),
            category_breakdown=self.get_category_breakdown(period_start, period_end),
            credit_outstanding=self.get_credit_outstanding(period_end),
            supplier_dues=self.get_supplier_dues(period_end),
        )
