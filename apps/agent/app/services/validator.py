from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN, ROUND_HALF_UP
import re
from typing import Any

from app.schemas.insights import InsightItem, InsightsDraft
from app.schemas.report import MonthlyReportData

_NUMERIC_STR_RE = re.compile(r"^[+-]?\d+(?:\.\d+)?$")
_PATH_SEGMENT_RE = re.compile(r"([A-Za-z0-9_]+)|\[(\d+)\]")

# Match numbers in prose: optional sign, optional Rs./LKR, digits with optional commas/decimals,
# and optional scale suffix (k/thousand, M/million/mn, B/billion/bn, %).
# Single-letter suffixes require not being followed by a letter (so '500mg' does not match 'm').
_NUMBER_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])"
    r"(?P<sign1>[+-])?\s*"
    r"(?:(?:Rs\.?|LKR)\s*)?"
    r"(?P<sign2>[+-])?"
    r"(?P<digits>\d{1,3}(?:,\d{3})+|\d+)(?P<frac>\.\d+)?"
    r"(?:\s*(?P<suffix>million|billion|thousand|mn|bn|[kKmMbB](?![A-Za-z])|%))?",
    re.IGNORECASE,
)

# Structural bucket / window expressions directly representing schema buckets in report_data
_STRUCTURAL_WINDOW_PATTERNS = [
    re.compile(r"\b(?:0[-–]30|31[-–]60|61[-–]90|30/60/90)\b", re.IGNORECASE),
    re.compile(r"\b(?:over\s+90|90\+)\s*(?:days?)?\b", re.IGNORECASE),
    re.compile(r"\b(?:within|in|last|past|next)\s+(?:7|30|60|90|180)\s*-?\s*days?\b", re.IGNORECASE),
    re.compile(r"\b(?:7|30|60|90|180)\s*-?\s*day(?:s)?\b", re.IGNORECASE),
]

_MONTH_NAMES = [
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
]
_MONTH_ABBRS = [
    "",
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
]


@dataclass(frozen=True)
class ExtractedNumber:
    """One numeric literal extracted from insight text."""

    raw: str
    value: Decimal
    scale: str  # "unscaled" | "k" | "m" | "b"


@dataclass(frozen=True)
class AllowedNumberForms:
    """Exact and rounded forms for a single numeric value or entire report."""

    unscaled: frozenset[Decimal]
    thousands: frozenset[Decimal]
    millions: frozenset[Decimal]
    billions: frozenset[Decimal]

    def matches(self, token: ExtractedNumber) -> bool:
        val = token.value
        if token.scale == "k":
            return val in self.thousands
        if token.scale == "m":
            return val in self.millions
        if token.scale == "b":
            return val in self.billions
        return val in self.unscaled


@dataclass(frozen=True)
class ValidationResult:
    """Result of validating an LLM insights draft against MonthlyReportData."""

    passed: bool
    errors: list[str] = field(default_factory=list)


def _normalize_decimal(val: Decimal) -> Decimal:
    """Normalize Decimal so Decimal('30.00') == Decimal('30') in set lookups."""
    if val == 0:
        return Decimal("0")
    normalized = val.normalize()
    return Decimal("0") if normalized == 0 else normalized


def _add_rounded_forms(target: set[Decimal], val: Decimal) -> None:
    """Add exact value and 0/1/2-decimal rounded forms (HALF_UP and HALF_EVEN)."""
    target.add(_normalize_decimal(val))
    for quant in (Decimal("1"), Decimal("0.1"), Decimal("0.01")):
        for rounding in (ROUND_HALF_UP, ROUND_HALF_EVEN):
            target.add(_normalize_decimal(val.quantize(quant, rounding=rounding)))


def build_allowed_forms_for_values(values: list[Decimal]) -> AllowedNumberForms:
    """Build exact, rounded (0/1/2 dp), and scaled (k/M/B) allowed lookup sets."""
    unscaled: set[Decimal] = set()
    thousands: set[Decimal] = set()
    millions: set[Decimal] = set()
    billions: set[Decimal] = set()

    for raw_val in values:
        # Include abs(v) for negative deltas ("fell by Rs. 83,711.34 (3.99%)" matches -83711.34 / -3.99)
        candidates = [raw_val, abs(raw_val)] if raw_val < 0 else [raw_val]
        for val in candidates:
            _add_rounded_forms(unscaled, val)
            _add_rounded_forms(thousands, val / Decimal("1000"))
            _add_rounded_forms(millions, val / Decimal("1000000"))
            _add_rounded_forms(billions, val / Decimal("1000000000"))

    return AllowedNumberForms(
        unscaled=frozenset(unscaled),
        thousands=frozenset(thousands),
        millions=frozenset(millions),
        billions=frozenset(billions),
    )


def _parse_numeric_scalar(value: Any) -> Decimal | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, Decimal):
        return value
    if isinstance(value, int):
        return Decimal(value)
    if isinstance(value, str):
        stripped = value.strip()
        if _NUMERIC_STR_RE.match(stripped):
            try:
                return Decimal(stripped)
            except InvalidOperation:
                return None
    return None


def _collect_numeric_values(node: Any, out: list[Decimal]) -> None:
    if isinstance(node, dict):
        for val in node.values():
            _collect_numeric_values(val, out)
    elif isinstance(node, list):
        for item in node:
            _collect_numeric_values(item, out)
    else:
        parsed = _parse_numeric_scalar(node)
        if parsed is not None:
            out.append(parsed)


def resolve_metric_path(report_dict: dict[str, Any], path: str) -> tuple[bool, Any]:
    """Resolve a dot/bracket path (e.g. 'topProducts.byProfit[0].grossProfit') in report_dict.

    Returns (True, scalar_value) if the path resolves to a leaf scalar, else (False, None).
    """
    cleaned = path.strip()
    if not cleaned:
        return False, None

    # Validate that the entire string consists solely of valid path tokens separated by dots
    tokens: list[str | int] = []
    pos = 0
    while pos < len(cleaned):
        if cleaned[pos] == ".":
            if not tokens or pos + 1 >= len(cleaned):
                return False, None
            pos += 1
            continue
        match = _PATH_SEGMENT_RE.match(cleaned, pos)
        if not match:
            return False, None
        key_part, idx_part = match.groups()
        if idx_part is not None:
            tokens.append(int(idx_part))
        else:
            tokens.append(key_part)
        pos = match.end()

    if not tokens:
        return False, None

    current: Any = report_dict
    for token in tokens:
        if isinstance(token, int):
            if not isinstance(current, list) or token < 0 or token >= len(current):
                return False, None
            current = current[token]
        elif isinstance(current, dict) and token in current:
            current = current[token]
        elif isinstance(current, list) and token.isdigit():
            idx = int(token)
            if idx < 0 or idx >= len(current):
                return False, None
            current = current[idx]
        else:
            return False, None

    # Reject container nodes (dict/list); referencedMetrics must point to a concrete metric
    if isinstance(current, (dict, list)):
        return False, None
    return True, current


def _build_date_allow_patterns(data: MonthlyReportData) -> list[re.Pattern[str]]:
    """Build exact regex patterns for calendar dates and month-years present in the report."""
    r = data.report
    report_dates: set[date] = {
        r.period.from_date,
        r.period.to_date,
        r.previous_period.from_date,
        r.previous_period.to_date,
        r.inventory_risk.as_of,
        r.slow_movers.as_of,
        r.credit_outstanding.as_of,
        r.supplier_dues.as_of,
    }
    months: set[tuple[int, int]] = set()
    years: set[int] = set()
    literal_dates: set[str] = {r.month, r.previous_month}

    for d in report_dates:
        literal_dates.add(d.isoformat())
        months.add((d.year, d.month))
        years.add(d.year)

    patterns: list[re.Pattern[str]] = []

    # Exact ISO dates and YYYY-MM strings (longest first)
    for iso_str in sorted(literal_dates, key=len, reverse=True):
        patterns.append(re.compile(rf"(?<!\d){re.escape(iso_str)}(?!\d)"))

    # Human-readable date expressions for dates in the report (e.g. "9 December 2026", "Dec 9, 2026")
    for d in sorted(report_dates):
        m_full = _MONTH_NAMES[d.month]
        m_abbr = _MONTH_ABBRS[d.month]
        day = d.day
        yr = d.year
        patterns.append(
            re.compile(
                rf"\b0?{day}(?:st|nd|rd|th)?\s+(?:{m_full}|{m_abbr})\.?,?\s+{yr}\b",
                re.IGNORECASE,
            )
        )
        patterns.append(
            re.compile(
                rf"\b(?:{m_full}|{m_abbr})\.?\s+0?{day}(?:st|nd|rd|th)?,?\s+{yr}\b",
                re.IGNORECASE,
            )
        )

    # Month + Year expressions for months in the report (e.g. "November 2026", "Oct 2026")
    for yr, mo in sorted(months):
        m_full = _MONTH_NAMES[mo]
        m_abbr = _MONTH_ABBRS[mo]
        patterns.append(re.compile(rf"\b(?:{m_full}|{m_abbr})\.?\s+{yr}\b", re.IGNORECASE))

    # Standalone report years (e.g. "in 2026")
    for yr in sorted(years):
        patterns.append(re.compile(rf"(?<!\d){yr}(?!\d)"))

    return patterns


def _build_entity_names(data: MonthlyReportData) -> list[str]:
    """Collect known product, generic, category, and shop names (which may include dosages like '500mg')."""
    names: set[str] = {data.shop_name}
    for p in data.report.top_products.by_quantity + data.report.top_products.by_profit:
        if p.name:
            names.add(p.name)
        if p.generic_name:
            names.add(p.generic_name)
        if p.category:
            names.add(p.category)
    for c in data.report.categories.categories:
        if c.category:
            names.add(c.category)
    # Longest first so 'Paracetamol 500mg Tablet' masks before 'Paracetamol'
    return sorted((n.strip() for n in names if n and n.strip()), key=len, reverse=True)


def mask_allowed_non_metric_tokens(text: str, data: MonthlyReportData) -> str:
    """Mask exact report entity names, report dates, and schema window labels before number extraction."""
    masked = text

    for entity in _build_entity_names(data):
        masked = re.sub(re.escape(entity), " [ENTITY] ", masked, flags=re.IGNORECASE)

    for pat in _build_date_allow_patterns(data):
        masked = pat.sub(" [DATE] ", masked)

    for pat in _STRUCTURAL_WINDOW_PATTERNS:
        masked = pat.sub(" [WINDOW] ", masked)

    return masked


def extract_numbers(text: str) -> list[ExtractedNumber]:
    """Extract all numeric literals and their scale (unscaled, k, m, b) from text."""
    results: list[ExtractedNumber] = []
    for match in _NUMBER_TOKEN_RE.finditer(text):
        sign = match.group("sign2") or match.group("sign1") or ""
        digits = match.group("digits").replace(",", "")
        frac = match.group("frac") or ""
        suffix = (match.group("suffix") or "").lower()

        num_str = f"{sign}{digits}{frac}"
        try:
            val = _normalize_decimal(Decimal(num_str))
        except InvalidOperation:
            continue

        if suffix in ("k", "thousand"):
            scale = "k"
        elif suffix in ("m", "mn", "million"):
            scale = "m"
        elif suffix in ("b", "bn", "billion"):
            scale = "b"
        else:
            scale = "unscaled"

        results.append(ExtractedNumber(raw=match.group(0).strip(), value=val, scale=scale))

    return results


def build_report_allowed_numbers(data: MonthlyReportData) -> AllowedNumberForms:
    """Build the full set of allowed numeric values (and derived sums) from MonthlyReportData."""
    report_dict = data.report.model_dump(by_alias=True, mode="json")
    values: list[Decimal] = []
    _collect_numeric_values(report_dict, values)

    # Derived aggregate totals exposed as properties on SlowMoversSummary
    sm = data.report.slow_movers
    values.append(Decimal(sm.total_item_count))
    values.append(sm.total_value_at_cost)

    return build_allowed_forms_for_values(values)


def _validate_single_insight(
    index: int,
    insight: InsightItem,
    report_dict: dict[str, Any],
    allowed: AllowedNumberForms,
    data: MonthlyReportData,
) -> list[str]:
    errors: list[str] = []
    combined = f"{insight.title}. {insight.text}"
    masked = mask_allowed_non_metric_tokens(combined, data)
    extracted = extract_numbers(masked)

    # 1. Every insight must cite at least one concrete numeric figure
    if not extracted:
        errors.append(
            f"Insight #{index} ('{insight.title}') contains no numeric figures grounded in the report."
        )

    # 2. Every extracted number must match a computed number in the report (exact, rounded, or k/M/B)
    for token in extracted:
        if not allowed.matches(token):
            errors.append(
                f"Insight #{index} contains unverified number '{token.raw}' "
                f"(parsed={format(token.value, 'f')}, scale={token.scale}) not present in report_data."
            )

    # 3. Every referencedMetrics path must exist, and every numeric referenced metric must appear in text
    for path in insight.referenced_metrics:
        exists, leaf_val = resolve_metric_path(report_dict, path)
        if not exists:
            errors.append(
                f"Insight #{index} references unknown or non-scalar metric path '{path}'."
            )
            continue

        numeric_leaf = _parse_numeric_scalar(leaf_val)
        if numeric_leaf is not None and extracted:
            metric_forms = build_allowed_forms_for_values([numeric_leaf])
            if not any(metric_forms.matches(tok) for tok in extracted):
                errors.append(
                    f"Insight #{index} lists referencedMetric '{path}' (value={leaf_val}) "
                    f"but that figure is missing from the insight text."
                )

    return errors


def validate_insights(draft: InsightsDraft, data: MonthlyReportData) -> ValidationResult:
    """Validate every number and referencedMetrics path in an LLM InsightsDraft."""
    report_dict = data.report.model_dump(by_alias=True, mode="json")
    allowed = build_report_allowed_numbers(data)
    errors: list[str] = []

    if not draft.insights:
        return ValidationResult(passed=False, errors=["Draft contains no insights."])

    for idx, insight in enumerate(draft.insights, start=1):
        errors.extend(_validate_single_insight(idx, insight, report_dict, allowed, data))

    return ValidationResult(passed=len(errors) == 0, errors=errors)
