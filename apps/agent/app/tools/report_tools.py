from __future__ import annotations

from collections.abc import Callable
from datetime import date
import logging
import time
from typing import Any, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator

from app.schemas.report import (
    CategoryBreakdownSection,
    CreditOutstandingSummary,
    InventoryRiskSummary,
    MonthlyReportData,
    MonthlySalesSection,
    SalesSummary,
    SlowMoversSummary,
    SupplierDuesSummary,
    TopProductItem,
)
from app.services.report_data import (
    MAX_MONTHS_BACK,
    ReportDataSource,
    validate_period_month,
)

logger = logging.getLogger("pharmacy_agent.tools")

T = TypeVar("T")


class MonthToolArgs(BaseModel):
    """Strict validated arguments for month-scoped read-only tools."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    month: str = Field(..., description="Calendar month in YYYY-MM (Asia/Colombo)")

    @field_validator("month")
    @classmethod
    def _validate_month(cls, value: str, info: ValidationInfo) -> str:
        today_colombo = info.context.get("today_colombo") if info.context else None
        validate_period_month(value, today_colombo=today_colombo, max_months_back=MAX_MONTHS_BACK)
        return value


class TopProductsToolArgs(MonthToolArgs):
    """Strict validated arguments for get_top_products."""

    by: Literal["quantity", "profit"] = "quantity"
    limit: int = Field(default=10, ge=1, le=50)


class SlowMoversToolArgs(MonthToolArgs):
    """Strict validated arguments for get_slow_movers."""

    days: int = Field(default=90, ge=1, le=365)


class ReportToolkit:
    """The 8 read-only report data tools from Phase 3 spec §6.

    Each tool:
    - Validates all arguments with strict Pydantic models (YYYY-MM, <= 24 months back,
      not in the future; days in [1, 365]; limit in [1, 50]).
    - Logs its name, validated arguments, status, and duration in ms (never PII or secrets).
    - Returns strictly aggregated Pydantic models (extra='forbid').
    - Shares a per-month cache over ReportDataSource so invoking all 8 tools for a month
      performs a single HTTP call to Node's GET /api/internal/reports/monthly.
    """

    def __init__(
        self,
        data_source: ReportDataSource,
        *,
        today_colombo: date | None = None,
    ) -> None:
        self._data_source = data_source
        self._today_colombo = today_colombo
        self._cache: dict[str, MonthlyReportData] = {}

    def _validation_context(self) -> dict[str, Any]:
        return {"today_colombo": self._today_colombo}

    def _load_month(self, month: str) -> MonthlyReportData:
        if month not in self._cache:
            self._cache[month] = self._data_source.get_monthly_report(month)
        return self._cache[month]

    def _execute(
        self,
        tool_name: str,
        raw_args: dict[str, Any],
        args_model: type[BaseModel],
        fn: Callable[[Any], T],
    ) -> T:
        started = time.monotonic()
        try:
            validated = args_model.model_validate(raw_args, context=self._validation_context())
            result = fn(validated)
            duration_ms = round((time.monotonic() - started) * 1000, 2)
            logger.info(
                "tool_call name=%s args=%s duration_ms=%.2f status=ok",
                tool_name,
                validated.model_dump(),
                duration_ms,
            )
            return result
        except Exception as exc:
            duration_ms = round((time.monotonic() - started) * 1000, 2)
            logger.warning(
                "tool_call name=%s args=%s duration_ms=%.2f status=error error_type=%s",
                tool_name,
                raw_args,
                duration_ms,
                type(exc).__name__,
            )
            raise

    def get_sales_summary(self, month: str) -> SalesSummary:
        """Tool 1: Headline sales, returns, COGS, gross profit, margin %, and bill counts."""
        return self._execute(
            "get_sales_summary",
            {"month": month},
            MonthToolArgs,
            lambda args: self._load_month(args.month).report.sales.current,
        )

    def get_top_products(
        self,
        month: str,
        by: Literal["quantity", "profit"] = "quantity",
        limit: int = 10,
    ) -> list[TopProductItem]:
        """Tool 2: Top products ranked by net quantity sold or gross profit."""
        def _run(args: TopProductsToolArgs) -> list[TopProductItem]:
            top = self._load_month(args.month).report.top_products
            items = top.by_quantity if args.by == "quantity" else top.by_profit
            return list(items[: args.limit])

        return self._execute(
            "get_top_products",
            {"month": month, "by": by, "limit": limit},
            TopProductsToolArgs,
            _run,
        )

    def get_slow_movers(self, month: str, days: int = 90) -> SlowMoversSummary:
        """Tool 3: Aggregated dead/slow stock counts and cost values (as of API asOf date)."""
        return self._execute(
            "get_slow_movers",
            {"month": month, "days": days},
            SlowMoversToolArgs,
            lambda args: self._load_month(args.month).report.slow_movers,
        )

    def get_expiry_risk(self, month: str) -> InventoryRiskSummary:
        """Tool 4: Stock value expiring in 30/60/90 days, already expired stock, and low stock."""
        return self._execute(
            "get_expiry_risk",
            {"month": month},
            MonthToolArgs,
            lambda args: self._load_month(args.month).report.inventory_risk,
        )

    def get_category_breakdown(self, month: str) -> CategoryBreakdownSection:
        """Tool 5: Revenue, COGS, profit, margin %, and share % by category."""
        return self._execute(
            "get_category_breakdown",
            {"month": month},
            MonthToolArgs,
            lambda args: self._load_month(args.month).report.categories,
        )

    def get_credit_outstanding(self, month: str) -> CreditOutstandingSummary:
        """Tool 6: Aggregated customer credit totals and ageing buckets (zero PII)."""
        return self._execute(
            "get_credit_outstanding",
            {"month": month},
            MonthToolArgs,
            lambda args: self._load_month(args.month).report.credit_outstanding,
        )

    def get_supplier_dues(self, month: str) -> SupplierDuesSummary:
        """Tool 7: Aggregated supplier payable balances, overdue totals, and ageing."""
        return self._execute(
            "get_supplier_dues",
            {"month": month},
            MonthToolArgs,
            lambda args: self._load_month(args.month).report.supplier_dues,
        )

    def get_month_comparison(self, month: str) -> MonthlySalesSection:
        """Tool 8: Current month versus previous month with absolute and percentage deltas."""
        return self._execute(
            "get_month_comparison",
            {"month": month},
            MonthToolArgs,
            lambda args: self._load_month(args.month).report.sales,
        )

    def get_envelope_metadata(self, month: str) -> MonthlyReportData:
        """Return cached envelope metadata (generated_at, shop_name, period bounds)."""
        validated = MonthToolArgs.model_validate({"month": month}, context=self._validation_context())
        return self._load_month(validated.month)
