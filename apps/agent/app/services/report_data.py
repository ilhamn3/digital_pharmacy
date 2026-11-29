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
    CreditAgeingBucket,
    CreditOutstandingSummary,
    ExpiryRiskSummary,
    MonthComparison,
    MonthlyReportData,
    SalesSummary,
    SlowMoverItem,
    SlowMoversSummary,
    SupplierDueItem,
    SupplierDuesSummary,
    TopProductItem,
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


def validate_days(days: int, max_days: int = 3650) -> int:
    """Validate lookback days parameter."""
    if days < 1 or days > max_days:
        raise ValueError(f"days must be between 1 and {max_days}")
    return days


class ReportDataSource(ABC):
    """Abstract data contract for Phase 2 report services.

    In production, this will be implemented by an HTTP client calling Node.js
    apps/api Phase 2 report endpoints. Python must not query financial SQL directly.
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
    ) -> list[TopProductItem]:
        """Fetch top-selling products ranked by quantity or profit."""

    @abstractmethod
    def get_slow_movers(self, as_of_date: date, days: int = 90) -> SlowMoversSummary:
        """Fetch slow-moving or dead stock valued at cost."""

    @abstractmethod
    def get_expiry_risk(self, as_of_date: date) -> ExpiryRiskSummary:
        """Fetch stock value expiring in 30/60/90 days and already-expired stock."""

    @abstractmethod
    def get_category_breakdown(
        self,
        period_start: date,
        period_end: date,
    ) -> list[CategoryBreakdownItem]:
        """Fetch revenue and profit breakdown by category."""

    @abstractmethod
    def get_credit_outstanding(self, as_of_date: date) -> CreditOutstandingSummary:
        """Fetch strictly aggregated customer credit and ageing buckets (zero PII)."""

    @abstractmethod
    def get_supplier_dues(self) -> SupplierDuesSummary:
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
    Replace with NodeApiReportDataSource once Phase 2 endpoints are available.
    """

    def __init__(self, today_colombo: date | None = None) -> None:
        self._today_colombo = today_colombo

    def get_sales_summary(self, period_start: date, period_end: date) -> SalesSummary:
        validate_date_range(period_start, period_end)
        return SalesSummary(
            period_start=period_start,
            period_end=period_end,
            net_sales=Decimal("450000.00"),
            tax_amount=Decimal("0.00"),
            gross_revenue=Decimal("450000.00"),
            cogs=Decimal("315000.00"),
            gross_profit=Decimal("135000.00"),
            gross_margin_pct=Decimal("30.00"),
            total_discount=Decimal("12500.00"),
            bill_count=320,
            voided_bill_count=4,
            average_bill=Decimal("1406.25"),
            sales_returns_total=Decimal("0.00"),
        )

    def get_top_products(
        self,
        period_start: date,
        period_end: date,
        by: Literal["quantity", "profit"],
        limit: int = 10,
    ) -> list[TopProductItem]:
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
                margin_pct=Decimal("40.00"),
            ),
            TopProductItem(
                product_id="mock-prod-002",
                product_name="Amoxicillin 500mg Capsule",
                category="Antibiotics",
                quantity_sold=Decimal("450.00"),
                revenue=Decimal("22500.00"),
                cogs=Decimal("15750.00"),
                gross_profit=Decimal("6750.00"),
                margin_pct=Decimal("30.00"),
            ),
            TopProductItem(
                product_id="mock-prod-003",
                product_name="Vitamin C 100mg (සින්තටික් / சோதனை)",
                category="Vitamins",
                quantity_sold=Decimal("600.00"),
                revenue=Decimal("9000.00"),
                cogs=Decimal("5400.00"),
                gross_profit=Decimal("3600.00"),
                margin_pct=Decimal("40.00"),
            ),
        ]
        if by == "quantity":
            ranked = sorted(items, key=lambda x: x.quantity_sold, reverse=True)
        else:
            ranked = sorted(items, key=lambda x: x.gross_profit, reverse=True)
        return ranked[:limit]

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
            days_threshold=days,
            total_value_at_cost=Decimal("18000.00"),
            item_count=len(items),
            items=items,
        )

    def get_expiry_risk(self, as_of_date: date) -> ExpiryRiskSummary:
        return ExpiryRiskSummary(
            expiring_30_days_value=Decimal("12500.00"),
            expiring_30_days_batches=2,
            expiring_60_days_value=Decimal("24000.00"),
            expiring_60_days_batches=4,
            expiring_90_days_value=Decimal("31000.00"),
            expiring_90_days_batches=5,
            expired_value=Decimal("3200.00"),
            expired_batches=1,
        )

    def get_category_breakdown(
        self,
        period_start: date,
        period_end: date,
    ) -> list[CategoryBreakdownItem]:
        validate_date_range(period_start, period_end)
        return [
            CategoryBreakdownItem(
                category="Antibiotics",
                revenue=Decimal("225000.00"),
                cogs=Decimal("157500.00"),
                gross_profit=Decimal("67500.00"),
                margin_pct=Decimal("30.00"),
                pct_of_revenue=Decimal("50.00"),
                bill_count=160,
            ),
            CategoryBreakdownItem(
                category="Analgesics",
                revenue=Decimal("135000.00"),
                cogs=Decimal("94500.00"),
                gross_profit=Decimal("40500.00"),
                margin_pct=Decimal("30.00"),
                pct_of_revenue=Decimal("30.00"),
                bill_count=110,
            ),
            CategoryBreakdownItem(
                category="Vitamins",
                revenue=Decimal("90000.00"),
                cogs=Decimal("63000.00"),
                gross_profit=Decimal("27000.00"),
                margin_pct=Decimal("30.00"),
                pct_of_revenue=Decimal("20.00"),
                bill_count=50,
            ),
        ]

    def get_credit_outstanding(self, as_of_date: date) -> CreditOutstandingSummary:
        return CreditOutstandingSummary(
            total_outstanding=Decimal("42000.00"),
            customer_count=6,
            ageing_buckets=[
                CreditAgeingBucket(bucket="0_30_days", amount=Decimal("25000.00"), customer_count=4),
                CreditAgeingBucket(bucket="31_60_days", amount=Decimal("12000.00"), customer_count=1),
                CreditAgeingBucket(bucket="61_90_days", amount=Decimal("5000.00"), customer_count=1),
                CreditAgeingBucket(bucket="over_90_days", amount=Decimal("0.00"), customer_count=0),
            ],
        )

    def get_supplier_dues(self) -> SupplierDuesSummary:
        return SupplierDuesSummary(
            total_outstanding=Decimal("85000.00"),
            supplier_count=2,
            suppliers=[
                SupplierDueItem(supplier_name="Synthetic Pharma Distributors", outstanding_balance=Decimal("55000.00")),
                SupplierDueItem(supplier_name="Mock Med Supplies", outstanding_balance=Decimal("30000.00")),
            ],
        )

    def get_month_comparison(self, period_month: str) -> MonthComparison:
        _, _, prev_month = validate_period_month(period_month, today_colombo=self._today_colombo)
        return MonthComparison(
            current_month=period_month,
            previous_month=prev_month,
            previous_net_sales=Decimal("400000.00"),
            net_sales_change_abs=Decimal("50000.00"),
            net_sales_change_pct=Decimal("12.50"),
            previous_gross_profit=Decimal("120000.00"),
            gross_profit_change_abs=Decimal("15000.00"),
            gross_profit_change_pct=Decimal("12.50"),
            previous_bill_count=290,
            bill_count_change_abs=30,
            bill_count_change_pct=Decimal("10.34"),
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
            period_start=period_start,
            period_end=period_end,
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
            supplier_dues=self.get_supplier_dues(),
        )
