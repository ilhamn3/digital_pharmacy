from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Literal

from pydantic import Field

from app.schemas.report import MoneyDecimal, QuantityDecimal, StrictReportModel


class ExpiryAlertSettings(StrictReportModel):
    """Global near-expiry return window defaults (days before expiry)."""

    start_days: int = Field(ge=0)
    urgent_days: int = Field(ge=0)
    deadline_days: int = Field(ge=0)


class ExpiryAlertGroupTotal(StrictReportModel):
    """Aggregated batch count, quantity, and value at cost for one alert group."""

    batch_count: int = Field(ge=0)
    quantity: QuantityDecimal = Field(ge=Decimal("0"))
    value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))


class ExpiryAlertGroups(StrictReportModel):
    """Totals across ALL batches in each alert group (even if `items` is capped at 50)."""

    return_window: ExpiryAlertGroupTotal
    urgent: ExpiryAlertGroupTotal
    past_deadline: ExpiryAlertGroupTotal
    expired: ExpiryAlertGroupTotal


class ExpiryAlertItem(StrictReportModel):
    """One near-expiry or expired batch row (supplier name only; no customer/patient/doctor PII)."""

    group: Literal["urgent", "return_window", "past_deadline", "expired"]
    product_name: str
    batch_no: str
    expiry_date: date
    days_to_expiry: int
    days_to_return_deadline: int
    quantity: QuantityDecimal = Field(ge=Decimal("0"))
    value_at_cost: MoneyDecimal = Field(ge=Decimal("0"))
    supplier_name: str | None = None
    supplier_return_open: bool


class ExpiryAlertsPayload(StrictReportModel):
    """Exact mirror of Node GET /api/internal/reports/expiry-alerts (docs/phase-3-expiry-alerts-contract.md)."""

    as_of: date
    currency: Literal["LKR"] = "LKR"
    timezone: Literal["Asia/Colombo"] = "Asia/Colombo"
    settings: ExpiryAlertSettings
    groups: ExpiryAlertGroups
    item_limit: int = Field(ge=1)
    total_items: int = Field(ge=0)
    items: list[ExpiryAlertItem] = Field(default_factory=list)

    @property
    def has_alerts(self) -> bool:
        """True if any batch exists in return_window, urgent, past_deadline, or expired."""
        g = self.groups
        return (
            self.total_items > 0
            or g.return_window.batch_count > 0
            or g.urgent.batch_count > 0
            or g.past_deadline.batch_count > 0
            or g.expired.batch_count > 0
        )

    @property
    def is_truncated(self) -> bool:
        """True when there are more batches than `item_limit`."""
        return self.total_items > self.item_limit
