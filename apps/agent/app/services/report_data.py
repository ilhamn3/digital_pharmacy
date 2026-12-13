from __future__ import annotations

from abc import ABC, abstractmethod
import calendar
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone, tzinfo
from decimal import Decimal
import logging
import re
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from pydantic import ValidationError

from app.schemas.report import (
    AgeingBuckets,
    CategoryBreakdownItem,
    CategoryBreakdownSection,
    CategoryTotals,
    CountChange,
    CreditOutstandingSummary,
    CumulativeExpiryBands,
    ExpiryBucket,
    ExpiringBands,
    InventoryRiskSummary,
    LowStockSummary,
    MarginChange,
    MoneyChange,
    MonthlyReportData,
    MonthlyReportPayload,
    MonthlySalesSection,
    ReportPeriod,
    SalesChangeSet,
    SalesSummary,
    SlowMoversSummary,
    SupplierDuesSummary,
    TopProductItem,
    TopProductsSection,
)

logger = logging.getLogger("pharmacy_agent.report_data")

PERIOD_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
MIN_SERVICE_TOKEN_LEN = 32
MAX_MONTHS_BACK = 24
MAX_RETRY_AFTER_S = 10.0


class ReportDataError(Exception):
    """Base error raised when fetching or validating monthly report data."""


class ReportConfigError(ReportDataError):
    """Non-retryable configuration/auth/network error (401, 403, 503, missing or short token)."""


class ReportValidationError(ReportDataError):
    """Non-retryable validation or contract violation (400 or schema/PII rejection)."""


class ReportUpstreamError(ReportDataError):
    """Retryable upstream failure after exhausting retries (429, 5xx, timeouts, network errors)."""


def get_colombo_tz() -> tzinfo:
    """Return Asia/Colombo tzinfo, falling back to fixed UTC+05:30 if tzdata is absent."""
    try:
        return ZoneInfo("Asia/Colombo")
    except ZoneInfoNotFoundError:
        return timezone(timedelta(hours=5, minutes=30), name="Asia/Colombo")


def previous_completed_colombo_month(today_colombo: date | None = None) -> str:
    """Return the previous completed Colombo calendar month as YYYY-MM."""
    ref_today = today_colombo or datetime.now(get_colombo_tz()).date()
    if ref_today.month == 1:
        return f"{ref_today.year - 1}-12"
    return f"{ref_today.year}-{ref_today.month - 1:02d}"


def month_bounds(period_month: str) -> tuple[date, date]:
    """Return inclusive (first_day, last_day) for a valid YYYY-MM string."""
    if not PERIOD_MONTH_RE.match(period_month):
        raise ValueError(f"Invalid period_month '{period_month}'. Expected YYYY-MM.")
    year, month = map(int, period_month.split("-"))
    last_day = calendar.monthrange(year, month)[1]
    return date(year, month, 1), date(year, month, last_day)


def validate_date_range(period_start: date, period_end: date) -> None:
    """Validate that period_end is on or after period_start."""
    if period_end < period_start:
        raise ValueError("period_end must be greater than or equal to period_start")


def validate_period_month(
    period_month: str,
    today_colombo: date | None = None,
    max_months_back: int = MAX_MONTHS_BACK,
) -> tuple[date, date, str]:
    """Validate YYYY-MM (not in future, at most 24 months back) and return (start, end, prev_month)."""
    if not PERIOD_MONTH_RE.match(period_month):
        raise ValueError(f"Invalid period_month '{period_month}'. Expected YYYY-MM.")

    year, month = map(int, period_month.split("-"))
    period_start, period_end = month_bounds(period_month)

    ref_today = today_colombo or datetime.now(get_colombo_tz()).date()
    months_diff = (ref_today.year - year) * 12 + (ref_today.month - month)
    if months_diff < 0:
        raise ValueError(f"period_month '{period_month}' cannot be in the future.")
    if months_diff > max_months_back:
        raise ValueError(
            f"period_month '{period_month}' is older than the {max_months_back}-month limit."
        )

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
    """Abstract data contract for Phase 2's GET /api/internal/reports/monthly endpoint.

    In production, this is implemented by HttpReportDataSource calling Node.js
    apps/api /api/internal/reports/monthly. Python must not query financial SQL directly.
    """

    @abstractmethod
    def get_monthly_report(self, period_month: str) -> MonthlyReportData:
        """Fetch the complete structured monthly report payload for YYYY-MM."""


class HttpReportDataSource(ReportDataSource):
    """HTTP client for Node API's GET /api/internal/reports/monthly endpoint.

    - Authenticates with Authorization: Bearer <AGENT_SERVICE_TOKEN> (never logged).
    - Always passes ?month=YYYY-MM explicitly.
    - Retries 429, 5xx (except 503), and transient network/timeout errors with backoff.
    - Fails fast without retries on 400, 401, 403, and 503 (INTERNAL_API_DISABLED).
    - Enforces strict Pydantic validation (extra='forbid', no floats, no PII).
    """

    def __init__(
        self,
        base_url: str,
        service_token: str,
        *,
        shop_name: str = "Digital Pharmacy",
        timeout_s: float = 30.0,
        max_retries: int = 3,
        backoff_base_s: float = 0.5,
        today_colombo: date | None = None,
        transport: httpx.BaseTransport | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._service_token = service_token.strip()
        self._shop_name = shop_name
        self._timeout_s = timeout_s
        self._max_retries = max(1, max_retries)
        self._backoff_base_s = backoff_base_s
        self._today_colombo = today_colombo
        self._transport = transport
        self._sleep = sleep_fn

    def _check_config(self) -> None:
        if not self._base_url:
            raise ReportConfigError("NODE_API_INTERNAL_URL is not configured.")
        if len(self._service_token) < MIN_SERVICE_TOKEN_LEN:
            raise ReportConfigError(
                f"AGENT_SERVICE_TOKEN must be at least {MIN_SERVICE_TOKEN_LEN} characters."
            )

    def _retry_delay(self, attempt: int, response: httpx.Response | None = None) -> float:
        if response is not None:
            retry_after = response.headers.get("Retry-After")
            if retry_after is not None:
                try:
                    return min(max(float(retry_after), 0.0), MAX_RETRY_AFTER_S)
                except ValueError:
                    pass
        return self._backoff_base_s * (2 ** attempt)

    def get_monthly_report(self, period_month: str) -> MonthlyReportData:
        self._check_config()
        validate_period_month(period_month, today_colombo=self._today_colombo)

        url = f"{self._base_url}/api/internal/reports/monthly"
        headers = {
            "Authorization": f"Bearer {self._service_token}",
            "Accept": "application/json",
        }
        timeout = httpx.Timeout(timeout=self._timeout_s, connect=min(5.0, self._timeout_s))

        last_error: Exception | None = None
        start_time = time.monotonic()

        with httpx.Client(timeout=timeout, transport=self._transport) as client:
            for attempt in range(self._max_retries):
                try:
                    response = client.get(url, params={"month": period_month}, headers=headers)
                except (httpx.TimeoutException, httpx.RequestError) as exc:
                    last_error = exc
                    logger.warning(
                        "Internal report request failed (attempt %d/%d, month=%s, error=%s)",
                        attempt + 1,
                        self._max_retries,
                        period_month,
                        type(exc).__name__,
                    )
                    if attempt + 1 < self._max_retries:
                        self._sleep(self._retry_delay(attempt))
                        continue
                    raise ReportUpstreamError(
                        f"Internal report API unreachable after {self._max_retries} attempts: {type(exc).__name__}"
                    ) from exc

                status_code = response.status_code

                if status_code == 200:
                    try:
                        raw_data = response.json()
                    except ValueError as exc:
                        raise ReportValidationError("Internal report API returned invalid JSON.") from exc

                    try:
                        payload = MonthlyReportPayload.model_validate(raw_data)
                    except ValidationError as exc:
                        raise ReportValidationError(
                            f"Internal report API response failed contract validation: {exc.error_count()} error(s)"
                        ) from exc

                    if payload.month != period_month:
                        raise ReportValidationError(
                            f"Requested month '{period_month}' but API returned '{payload.month}'."
                        )

                    duration_ms = round((time.monotonic() - start_time) * 1000, 1)
                    logger.info(
                        "Fetched internal monthly report (month=%s, duration_ms=%.1f)",
                        period_month,
                        duration_ms,
                    )
                    return MonthlyReportData(
                        generated_at=datetime.now(get_colombo_tz()),
                        shop_name=self._shop_name,
                        is_synthetic=False,
                        report=payload,
                    )

                # Non-retryable configuration / validation errors
                if status_code == 400:
                    raise ReportValidationError(f"Internal report API rejected month '{period_month}' (400).")
                if status_code == 401:
                    raise ReportConfigError("Internal report API rejected AGENT_SERVICE_TOKEN (401).")
                if status_code == 403:
                    raise ReportConfigError("Internal report API denied caller network (403).")
                if status_code == 503:
                    raise ReportConfigError(
                        "Internal report API is disabled (503); verify AGENT_SERVICE_TOKEN on the API."
                    )

                # Retryable status codes: 429 and other 5xx
                if status_code == 429 or status_code >= 500:
                    logger.warning(
                        "Internal report API returned %d (attempt %d/%d, month=%s)",
                        status_code,
                        attempt + 1,
                        self._max_retries,
                        period_month,
                    )
                    if attempt + 1 < self._max_retries:
                        self._sleep(self._retry_delay(attempt, response=response))
                        continue
                    raise ReportUpstreamError(
                        f"Internal report API returned HTTP {status_code} after {self._max_retries} attempts."
                    )

                # Any other unexpected 4xx
                raise ReportUpstreamError(f"Internal report API returned unexpected HTTP {status_code}.")

        raise ReportUpstreamError(f"Internal report API failed: {last_error}")


class MockReportDataSource(ReportDataSource):
    """SYNTHETIC TEST DATA ONLY — for local development and automated tests.

    Never present MockReportDataSource outputs as real pharmacy financial data.
    """

    def __init__(self, today_colombo: date | None = None) -> None:
        self._today_colombo = today_colombo

    def get_monthly_report(self, period_month: str) -> MonthlyReportData:
        period_start, period_end, prev_month = validate_period_month(
            period_month,
            today_colombo=self._today_colombo,
        )
        prev_start, prev_end = month_bounds(prev_month)
        ref_today = self._today_colombo or datetime.now(get_colombo_tz()).date()
        is_current = (period_start.year, period_start.month) == (ref_today.year, ref_today.month)

        current_summary = SalesSummary(
            period=ReportPeriod(from_date=period_start, to_date=period_end),
            gross_sales=Decimal("455000.00"),
            returns=Decimal("5000.00"),
            net_sales=Decimal("450000.00"),
            cogs=Decimal("315000.00"),
            cogs_before_returns=Decimal("318500.00"),
            returned_cogs=Decimal("3500.00"),
            gross_profit=Decimal("135000.00"),
            margin_percent=Decimal("30.00"),
            bill_count=320,
            average_bill=Decimal("1406.25"),
            tax_collected=Decimal("0.00"),
            tax_refunded=Decimal("0.00"),
            net_tax_collected=Decimal("0.00"),
        )
        previous_summary = SalesSummary(
            period=ReportPeriod(from_date=prev_start, to_date=prev_end),
            gross_sales=Decimal("404000.00"),
            returns=Decimal("4000.00"),
            net_sales=Decimal("400000.00"),
            cogs=Decimal("280000.00"),
            cogs_before_returns=Decimal("282800.00"),
            returned_cogs=Decimal("2800.00"),
            gross_profit=Decimal("120000.00"),
            margin_percent=Decimal("30.00"),
            bill_count=290,
            average_bill=Decimal("1379.31"),
            tax_collected=Decimal("0.00"),
            tax_refunded=Decimal("0.00"),
            net_tax_collected=Decimal("0.00"),
        )

        products = [
            TopProductItem(
                product_id="mock-prod-001",
                name="Paracetamol 500mg Tablet",
                generic_name="Paracetamol",
                category="Analgesics",
                quantity_sold=Decimal("1200.00"),
                quantity_returned=Decimal("0.00"),
                net_quantity=Decimal("1200.00"),
                gross_sales=Decimal("6000.00"),
                returns=Decimal("0.00"),
                net_sales=Decimal("6000.00"),
                cogs=Decimal("3600.00"),
                gross_profit=Decimal("2400.00"),
                margin_percent=Decimal("40.00"),
                bill_count=120,
            ),
            TopProductItem(
                product_id="mock-prod-002",
                name="Amoxicillin 500mg Capsule",
                generic_name="Amoxicillin",
                category="Antibiotics",
                quantity_sold=Decimal("450.00"),
                quantity_returned=Decimal("0.00"),
                net_quantity=Decimal("450.00"),
                gross_sales=Decimal("22500.00"),
                returns=Decimal("0.00"),
                net_sales=Decimal("22500.00"),
                cogs=Decimal("15750.00"),
                gross_profit=Decimal("6750.00"),
                margin_percent=Decimal("30.00"),
                bill_count=90,
            ),
            TopProductItem(
                product_id="mock-prod-003",
                name="Vitamin C 100mg (සින්තටික් / சோதனை)",
                generic_name="Ascorbic Acid",
                category="Vitamins",
                quantity_sold=Decimal("600.00"),
                quantity_returned=Decimal("0.00"),
                net_quantity=Decimal("600.00"),
                gross_sales=Decimal("9000.00"),
                returns=Decimal("0.00"),
                net_sales=Decimal("9000.00"),
                cogs=Decimal("5400.00"),
                gross_profit=Decimal("3600.00"),
                margin_percent=Decimal("40.00"),
                bill_count=60,
            ),
        ]

        payload = MonthlyReportPayload(
            month=period_month,
            previous_month=prev_month,
            period=ReportPeriod(from_date=period_start, to_date=period_end),
            previous_period=ReportPeriod(from_date=prev_start, to_date=prev_end),
            is_current_month=is_current,
            currency="LKR",
            timezone="Asia/Colombo",
            sales=MonthlySalesSection(
                current=current_summary,
                previous=previous_summary,
                change=SalesChangeSet(
                    gross_sales=MoneyChange(
                        current=Decimal("455000.00"),
                        previous=Decimal("404000.00"),
                        change=Decimal("51000.00"),
                        change_percent=Decimal("12.62"),
                    ),
                    returns=MoneyChange(
                        current=Decimal("5000.00"),
                        previous=Decimal("4000.00"),
                        change=Decimal("1000.00"),
                        change_percent=Decimal("25.00"),
                    ),
                    net_sales=MoneyChange(
                        current=Decimal("450000.00"),
                        previous=Decimal("400000.00"),
                        change=Decimal("50000.00"),
                        change_percent=Decimal("12.50"),
                    ),
                    cogs=MoneyChange(
                        current=Decimal("315000.00"),
                        previous=Decimal("280000.00"),
                        change=Decimal("35000.00"),
                        change_percent=Decimal("12.50"),
                    ),
                    gross_profit=MoneyChange(
                        current=Decimal("135000.00"),
                        previous=Decimal("120000.00"),
                        change=Decimal("15000.00"),
                        change_percent=Decimal("12.50"),
                    ),
                    tax_collected=MoneyChange(
                        current=Decimal("0.00"),
                        previous=Decimal("0.00"),
                        change=Decimal("0.00"),
                        change_percent=None,
                    ),
                    bill_count=CountChange(
                        current=320,
                        previous=290,
                        change=30,
                        change_percent=Decimal("10.34"),
                    ),
                    average_bill=MoneyChange(
                        current=Decimal("1406.25"),
                        previous=Decimal("1379.31"),
                        change=Decimal("26.94"),
                        change_percent=Decimal("1.95"),
                    ),
                    margin_percent=MarginChange(
                        current=Decimal("30.00"),
                        previous=Decimal("30.00"),
                        change=Decimal("0.00"),
                        change_percent=None,
                    ),
                ),
            ),
            top_products=TopProductsSection(
                limit=10,
                by_quantity=sorted(products, key=lambda x: x.net_quantity, reverse=True),
                by_profit=sorted(products, key=lambda x: x.gross_profit, reverse=True),
            ),
            categories=CategoryBreakdownSection(
                categories=[
                    CategoryBreakdownItem(
                        category="Antibiotics",
                        product_count=4,
                        gross_sales=Decimal("227500.00"),
                        returns=Decimal("2500.00"),
                        net_sales=Decimal("225000.00"),
                        cogs=Decimal("157500.00"),
                        gross_profit=Decimal("67500.00"),
                        margin_percent=Decimal("30.00"),
                        share_percent=Decimal("50.00"),
                    ),
                    CategoryBreakdownItem(
                        category="Analgesics",
                        product_count=3,
                        gross_sales=Decimal("136500.00"),
                        returns=Decimal("1500.00"),
                        net_sales=Decimal("135000.00"),
                        cogs=Decimal("94500.00"),
                        gross_profit=Decimal("40500.00"),
                        margin_percent=Decimal("30.00"),
                        share_percent=Decimal("30.00"),
                    ),
                    CategoryBreakdownItem(
                        category="Vitamins",
                        product_count=2,
                        gross_sales=Decimal("91000.00"),
                        returns=Decimal("1000.00"),
                        net_sales=Decimal("90000.00"),
                        cogs=Decimal("63000.00"),
                        gross_profit=Decimal("27000.00"),
                        margin_percent=Decimal("30.00"),
                        share_percent=Decimal("20.00"),
                    ),
                ],
                totals=CategoryTotals(
                    gross_sales=Decimal("455000.00"),
                    returns=Decimal("5000.00"),
                    net_sales=Decimal("450000.00"),
                    cogs=Decimal("315000.00"),
                    gross_profit=Decimal("135000.00"),
                    margin_percent=Decimal("30.00"),
                ),
            ),
            inventory_risk=InventoryRiskSummary(
                as_of=ref_today,
                expiring=ExpiringBands(
                    days_0_to_30=ExpiryBucket(batch_count=2, quantity=Decimal("100.00"), value_at_cost=Decimal("12500.00")),
                    days_31_to_60=ExpiryBucket(batch_count=2, quantity=Decimal("90.00"), value_at_cost=Decimal("11500.00")),
                    days_61_to_90=ExpiryBucket(batch_count=1, quantity=Decimal("60.00"), value_at_cost=Decimal("7000.00")),
                ),
                cumulative=CumulativeExpiryBands(
                    within_30=ExpiryBucket(batch_count=2, quantity=Decimal("100.00"), value_at_cost=Decimal("12500.00")),
                    within_60=ExpiryBucket(batch_count=4, quantity=Decimal("190.00"), value_at_cost=Decimal("24000.00")),
                    within_90=ExpiryBucket(batch_count=5, quantity=Decimal("250.00"), value_at_cost=Decimal("31000.00")),
                ),
                expired=ExpiryBucket(batch_count=1, quantity=Decimal("20.00"), value_at_cost=Decimal("3200.00")),
                low_stock=LowStockSummary(product_count=3, out_of_stock_count=0, value_at_cost=Decimal("9500.00")),
            ),
            slow_movers=SlowMoversSummary(
                as_of=ref_today,
                days=90,
                slow_cover_days=180,
                dead_count=1,
                slow_count=0,
                dead_value_at_cost=Decimal("18000.00"),
                slow_value_at_cost=Decimal("0.00"),
            ),
            credit_outstanding=CreditOutstandingSummary(
                as_of=ref_today,
                customer_count=6,
                over_limit_count=0,
                balance=Decimal("42000.00"),
                ageing=AgeingBuckets(
                    days_0_30=Decimal("25000.00"),
                    days_31_60=Decimal("12000.00"),
                    days_61_90=Decimal("5000.00"),
                    over_90=Decimal("0.00"),
                ),
                unapplied_credit=Decimal("0.00"),
            ),
            supplier_dues=SupplierDuesSummary(
                as_of=ref_today,
                supplier_count=2,
                outstanding_balance=Decimal("85000.00"),
                overdue_amount=Decimal("20000.00"),
                due_in_7_days_amount=Decimal("0.00"),
                ageing=AgeingBuckets(
                    days_0_30=Decimal("65000.00"),
                    days_31_60=Decimal("20000.00"),
                    days_61_90=Decimal("0.00"),
                    over_90=Decimal("0.00"),
                ),
                unapplied_credit=Decimal("0.00"),
            ),
        )

        return MonthlyReportData(
            generated_at=datetime.now(get_colombo_tz()),
            shop_name="Lanka Health Pharmacy (SYNTHETIC MOCK DATA)",
            is_synthetic=True,
            report=payload,
        )
