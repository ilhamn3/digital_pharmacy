from __future__ import annotations

from datetime import date

from app.schemas.report import (
    MonthlyReportData,
    MonthlyReportPayload,
    TopProductsSection,
)
from app.services.report_data import (
    ReportDataSource,
    previous_completed_colombo_month,
)
from app.tools.report_tools import ReportToolkit


class ReportBuilder:
    """Assembles one validated MonthlyReportData for a Colombo calendar month using the 8 tools."""

    def __init__(
        self,
        data_source: ReportDataSource,
        *,
        today_colombo: date | None = None,
        top_products_limit: int = 10,
        slow_mover_days: int = 90,
    ) -> None:
        self._data_source = data_source
        self._today_colombo = today_colombo
        self._top_products_limit = top_products_limit
        self._slow_mover_days = slow_mover_days

    def build(self, period_month: str) -> MonthlyReportData:
        """Fetch and assemble the complete structured MonthlyReportData for YYYY-MM."""
        toolkit = ReportToolkit(self._data_source, today_colombo=self._today_colombo)

        # Invoke all 8 read-only tools (logged individually; backed by 1 cached source fetch)
        sales_summary = toolkit.get_sales_summary(period_month)
        sales_comparison = toolkit.get_month_comparison(period_month)
        top_by_quantity = toolkit.get_top_products(
            period_month, by="quantity", limit=self._top_products_limit
        )
        top_by_profit = toolkit.get_top_products(
            period_month, by="profit", limit=self._top_products_limit
        )
        slow_movers = toolkit.get_slow_movers(period_month, days=self._slow_mover_days)
        expiry_risk = toolkit.get_expiry_risk(period_month)
        categories = toolkit.get_category_breakdown(period_month)
        credit_outstanding = toolkit.get_credit_outstanding(period_month)
        supplier_dues = toolkit.get_supplier_dues(period_month)

        envelope = toolkit.get_envelope_metadata(period_month)
        src = envelope.report

        # Sanity invariant: summary returned by tool 1 equals current sales in tool 8
        if sales_summary != sales_comparison.current:
            raise ValueError("Inconsistent sales summary between get_sales_summary and get_month_comparison.")

        assembled_payload = MonthlyReportPayload(
            month=src.month,
            previous_month=src.previous_month,
            period=src.period,
            previous_period=src.previous_period,
            is_current_month=src.is_current_month,
            currency=src.currency,
            timezone=src.timezone,
            sales=sales_comparison,
            top_products=TopProductsSection(
                limit=self._top_products_limit,
                by_quantity=top_by_quantity,
                by_profit=top_by_profit,
            ),
            categories=categories,
            inventory_risk=expiry_risk,
            slow_movers=slow_movers,
            credit_outstanding=credit_outstanding,
            supplier_dues=supplier_dues,
        )

        return MonthlyReportData(
            generated_at=envelope.generated_at,
            shop_name=envelope.shop_name,
            is_synthetic=envelope.is_synthetic,
            report=assembled_payload,
        )

    def build_previous_completed_month(self) -> MonthlyReportData:
        """Build the report for the previous completed Asia/Colombo calendar month."""
        prev_month = previous_completed_colombo_month(today_colombo=self._today_colombo)
        return self.build(prev_month)
