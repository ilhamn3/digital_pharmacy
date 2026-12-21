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

# Match numbers in prose: optional immediately-attached sign (no whitespace after sign1, so a dash
# separator like "Net sales - Rs. 2,081,123.07" is NOT misread as a minus sign), optional Rs./LKR,
# optional sign immediately before digits ("Rs. -83,711.34"), digits with optional commas/decimals,
# and optional scale suffix (k/thousand, M/million/mn, B/billion/bn, %).
_NUMBER_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])"
    r"(?:(?P<sign1>[+-])(?=(?:Rs\.?|LKR)\s*\d|\d))?"
    r"(?:(?:Rs\.?|LKR)\s*)?"
    r"(?P<sign2>[+-])?"
    r"(?P<digits>\d{1,3}(?:,\d{3})+|\d+)(?P<frac>\.\d+)?"
    r"(?:\s*(?P<suffix>million|billion|thousand|mn|bn|[kKmMbB](?![A-Za-z])|%))?",
    re.IGNORECASE,
)

# Clause splitter for local directional-sign verification on sales.change.* metrics.
# Periods only split when followed by whitespace/end and NOT after "Rs", so currency prefixes
# ("Rs. 2,640,894.65") and decimals stay in the same clause as the direction verb.
# Non-numeric commas also split clauses so an unrelated leading clause ("Despite lower footfall, ...")
# does not bleed into a subsequent metric clause.
_CLAUSE_SPLIT_RE = re.compile(
    r"(?<!\bRs)\.(?=\s|$)|[;!?\n]|(?<!\d),(?!\d)|\b(?:while|whereas|although|however|but)\b",
    re.IGNORECASE,
)

_UPWARD_WORD_RE = re.compile(
    r"(?<!tie )(?<!ties )(?<!tied )(?<!follow )(?<!follow-)(?<!set )(?<!pick )(?<!build )"
    r"\b(?:rose|risen|rise|rising|grew|grow|growing|growth|increased|increase|increasing|"
    r"jumped|jump|surged|surge|climbed|climb|higher|gained|gain|improved|improve|"
    r"expanded|expand|rebounded|rebound|stronger|strengthened|strengthening|up)\b",
    re.IGNORECASE,
)
_DOWNWARD_WORD_RE = re.compile(
    r"\b(?:fell|fallen|fall|falling|dropped|drop|dropping|declined|decline|declining|"
    r"decreased|decrease|decreasing|dipped|dip|dipping|slipped|slip|shrank|shrink|"
    r"lower|lost|loss|contracted|reduced|reduce|weaker|weakened|weakening|softer|down)\b",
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

_OFFICIAL_METRIC_LABELS: dict[str, tuple[str, str]] = {
    "sales.current.grossSales": ("Gross Sales", "lkr"),
    "sales.current.returns": ("Customer Returns", "lkr"),
    "sales.current.netSales": ("Net Sales", "lkr"),
    "sales.current.cogs": ("Net COGS", "lkr"),
    "sales.current.grossProfit": ("Gross Profit", "lkr"),
    "sales.current.marginPercent": ("Gross Margin", "pct"),
    "sales.current.billCount": ("Completed Bills", "int"),
    "sales.current.averageBill": ("Average Bill", "lkr"),
    "sales.current.netTaxCollected": ("Net Tax Collected", "lkr"),
    "sales.previous.netSales": ("Previous Month Net Sales", "lkr"),
    "sales.previous.grossProfit": ("Previous Month Gross Profit", "lkr"),
    "sales.change.netSales.change": ("Net Sales MoM Change", "lkr"),
    "sales.change.netSales.changePercent": ("Net Sales MoM %", "pct"),
    "sales.change.grossProfit.change": ("Gross Profit MoM Change", "lkr"),
    "sales.change.grossProfit.changePercent": ("Gross Profit MoM %", "pct"),
    "sales.change.billCount.change": ("Bill Count MoM Change", "int"),
    "sales.change.billCount.changePercent": ("Bill Count MoM %", "pct"),
    "sales.change.marginPercent.change": ("Margin MoM Change (pp)", "pp"),
    "sales.change.averageBill.change": ("Average Bill MoM Change", "lkr"),
    "sales.change.averageBill.changePercent": ("Average Bill MoM %", "pct"),
    "inventoryRisk.cumulative.within30.valueAtCost": ("Expiring ≤30d Value", "lkr"),
    "inventoryRisk.cumulative.within60.valueAtCost": ("Expiring ≤60d Value", "lkr"),
    "inventoryRisk.cumulative.within90.valueAtCost": ("Expiring ≤90d Value", "lkr"),
    "inventoryRisk.expired.valueAtCost": ("Expired Stock Value", "lkr"),
    "inventoryRisk.lowStock.valueAtCost": ("Low Stock Value", "lkr"),
    "slowMovers.deadValueAtCost": ("Dead Stock Value", "lkr"),
    "slowMovers.slowValueAtCost": ("Slow Stock Value", "lkr"),
    "creditOutstanding.balance": ("Customer Credit Net Balance", "lkr"),
    "creditOutstanding.ageing.over_90": ("Customer Credit >90d", "lkr"),
    "supplierDues.outstandingBalance": ("Supplier Dues Net Balance", "lkr"),
    "supplierDues.overdueAmount": ("Supplier Dues Overdue", "lkr"),
    "supplierDues.dueIn7DaysAmount": ("Supplier Dues Due in 7d", "lkr"),
}


@dataclass(frozen=True)
class ExtractedNumber:
    """One numeric literal extracted from insight text."""

    raw: str
    value: Decimal
    scale: str  # "unscaled" | "k" | "m" | "b"
    explicit_sign: str = ""  # "+", "-", or ""
    span: tuple[int, int] = (0, 0)


@dataclass(frozen=True)
class MetricCitation:
    """Official POS label and formatted value for one referencedMetrics path."""

    path: str
    label: str
    value: str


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
        # Include abs(v) for negative deltas ("fell by Rs. 83,711.34 (3.99%)" matches -83711.34 / -3.99);
        # directional sign consistency is enforced separately on sales.change.* metrics.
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

    if isinstance(current, (dict, list)):
        return False, None
    return True, current


def _format_citation_value(raw_val: Any, kind: str) -> str:
    if raw_val is None:
        return "—"
    dec = _parse_numeric_scalar(raw_val)
    if dec is None:
        return str(raw_val)
    if kind == "lkr":
        return f"-Rs. {abs(dec):,.2f}" if dec < 0 else f"Rs. {dec:,.2f}"
    if kind == "pct":
        return f"{dec:.2f}%"
    if kind == "pp":
        return f"{dec:+.2f} pp"
    if kind == "int":
        return f"{int(dec):,}"
    return format(dec, "f")


def build_metric_citations(insight: InsightItem, data: MonthlyReportData) -> list[MetricCitation]:
    """Return official POS labels & formatted values for an insight's referencedMetrics."""
    report_dict = data.report.model_dump(by_alias=True, mode="json")
    citations: list[MetricCitation] = []
    for path in insight.referenced_metrics:
        exists, val = resolve_metric_path(report_dict, path)
        if not exists:
            continue
        if path in _OFFICIAL_METRIC_LABELS:
            label, kind = _OFFICIAL_METRIC_LABELS[path]
        else:
            label = path
            kind = "raw"
        citations.append(MetricCitation(path=path, label=label, value=_format_citation_value(val, kind)))
    return citations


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

    for iso_str in sorted(literal_dates, key=len, reverse=True):
        patterns.append(re.compile(rf"(?<!\d){re.escape(iso_str)}(?!\d)"))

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

    for yr, mo in sorted(months):
        m_full = _MONTH_NAMES[mo]
        m_abbr = _MONTH_ABBRS[mo]
        patterns.append(re.compile(rf"\b(?:{m_full}|{m_abbr})\.?\s+{yr}\b", re.IGNORECASE))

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
    """Extract all numeric literals, their scale (unscaled, k, m, b), sign, and span from text."""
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

        results.append(
            ExtractedNumber(
                raw=match.group(0).strip(),
                value=val,
                scale=scale,
                explicit_sign=sign,
                span=match.span(),
            )
        )

    return results


def build_report_allowed_numbers(data: MonthlyReportData) -> AllowedNumberForms:
    """Build the full set of allowed numeric values (and derived sums) from MonthlyReportData."""
    report_dict = data.report.model_dump(by_alias=True, mode="json")
    values: list[Decimal] = []
    _collect_numeric_values(report_dict, values)

    sm = data.report.slow_movers
    values.append(Decimal(sm.total_item_count))
    values.append(sm.total_value_at_cost)

    return build_allowed_forms_for_values(values)


def _clause_span_containing(text: str, pos: int) -> tuple[int, str]:
    """Return (clause_start_offset, clause_text) for the local clause containing `pos`."""
    start = 0
    for match in _CLAUSE_SPLIT_RE.finditer(text):
        if match.end() <= pos:
            start = match.end()
        elif match.start() >= pos:
            return start, text[start : match.start()]
    return start, text[start:]


def _local_direction_cue(clause: str, token_offset: int) -> str | None:
    """Return 'up', 'down', or None for the direction word governing `token_offset` inside `clause`.

    Uses the nearest preceding direction cue in the clause (so compound clauses like
    'Net sales fell by X% and gross profit rose by Y%' bind each metric to its own verb),
    falling back to the nearest following cue when none precedes the number
    (e.g. 'Net sales were 26.90% weaker than last month').
    """
    cues: list[tuple[int, int, str]] = []
    for m in _UPWARD_WORD_RE.finditer(clause):
        cues.append((m.start(), m.end(), "up"))
    for m in _DOWNWARD_WORD_RE.finditer(clause):
        cues.append((m.start(), m.end(), "down"))
    if not cues:
        return None

    preceding = [c for c in cues if c[1] <= token_offset]
    if preceding:
        # Pick the closest cue ending before the number
        return max(preceding, key=lambda c: c[1])[2]

    following = [c for c in cues if c[0] >= token_offset]
    if following:
        # Pick the closest cue starting after the number
        return min(following, key=lambda c: c[0])[2]

    return None


def _is_change_delta_path(path: str) -> bool:
    """True when `path` points to a month-over-month change or changePercent delta."""
    return path.startswith("sales.change.") and (
        path.endswith(".change") or path.endswith(".changePercent")
    )


def _collect_sales_change_deltas(report_dict: dict[str, Any]) -> list[tuple[str, Decimal, AllowedNumberForms]]:
    """Collect all non-zero sales.change.* (.change and .changePercent) paths and allowed forms."""
    sales = report_dict.get("sales")
    if not isinstance(sales, dict):
        return []
    change_set = sales.get("change")
    if not isinstance(change_set, dict):
        return []

    deltas: list[tuple[str, Decimal, AllowedNumberForms]] = []
    for metric_name, entry in change_set.items():
        if not isinstance(entry, dict):
            continue
        for field_name in ("change", "changePercent"):
            val = _parse_numeric_scalar(entry.get(field_name))
            if val is None or val == 0:
                continue
            path = f"sales.change.{metric_name}.{field_name}"
            deltas.append((path, val, build_allowed_forms_for_values([val])))
    return deltas


def _check_change_direction(
    index: int,
    path: str,
    numeric_leaf: Decimal,
    matched_tokens: list[ExtractedNumber],
    masked_text: str,
) -> list[str]:
    """Verify explicit signs and directional wording match the true sign of sales.change.* deltas."""
    if numeric_leaf == 0:
        return []

    errors: list[str] = []
    for tok in matched_tokens:
        # 1. Explicit sign mismatch (e.g. "+3.99%" when actual is -3.99, or "-12.5%" when actual is +12.5)
        if numeric_leaf < 0 and tok.explicit_sign == "+":
            errors.append(
                f"Insight #{index} has reversed sign '{tok.raw}' for negative metric '{path}' ({numeric_leaf})."
            )
            continue
        if numeric_leaf > 0 and tok.explicit_sign == "-":
            errors.append(
                f"Insight #{index} has reversed sign '{tok.raw}' for positive metric '{path}' ({numeric_leaf})."
            )
            continue

        # 2. Directional wording mismatch in the clause containing this delta
        clause_start, clause = _clause_span_containing(masked_text, tok.span[0])
        cue = _local_direction_cue(clause, tok.span[0] - clause_start)

        if numeric_leaf < 0 and cue == "up":
            errors.append(
                f"Insight #{index} describes negative metric '{path}' ({numeric_leaf}) "
                f"with upward wording near '{tok.raw}'."
            )
        elif numeric_leaf > 0 and cue == "down":
            errors.append(
                f"Insight #{index} describes positive metric '{path}' ({numeric_leaf}) "
                f"with downward wording near '{tok.raw}'."
            )

    return errors


def _validate_single_insight(
    index: int,
    insight: InsightItem,
    report_dict: dict[str, Any],
    allowed: AllowedNumberForms,
    data: MonthlyReportData,
    sales_change_deltas: list[tuple[str, Decimal, AllowedNumberForms]],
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

    # 3. Every referencedMetrics path must exist, appear in text, and match direction for deltas
    checked_delta_spans: set[tuple[int, int]] = set()
    referenced_non_delta_spans: set[tuple[int, int]] = set()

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
            matched = [tok for tok in extracted if metric_forms.matches(tok)]
            if not matched:
                errors.append(
                    f"Insight #{index} lists referencedMetric '{path}' (value={leaf_val}) "
                    f"but that figure is missing from the insight text."
                )
            elif _is_change_delta_path(path):
                errors.extend(_check_change_direction(index, path, numeric_leaf, matched, masked))
                for tok in matched:
                    checked_delta_spans.add(tok.span)
            else:
                for tok in matched:
                    referenced_non_delta_spans.add(tok.span)

    # 4. Also verify direction on numbers matching sales.change.* deltas even when the LLM
    # omitted the delta path from referencedMetrics (e.g. citing only sales.current.netSales).
    if extracted and sales_change_deltas:
        for tok in extracted:
            if tok.span in checked_delta_spans or tok.span in referenced_non_delta_spans:
                continue
            matching_deltas = [
                (d_path, d_val)
                for d_path, d_val, d_forms in sales_change_deltas
                if d_forms.matches(tok)
            ]
            if not matching_deltas:
                continue
            signs = {1 if val > 0 else -1 for _, val in matching_deltas}
            if len(signs) != 1:
                # Ambiguous magnitude shared by both a positive and negative delta; skip implicit check
                continue
            first_path, first_val = matching_deltas[0]
            errors.extend(_check_change_direction(index, first_path, first_val, [tok], masked))

    return errors


def validate_insights(draft: InsightsDraft, data: MonthlyReportData) -> ValidationResult:
    """Validate every number, directional sign, and referencedMetrics path in an LLM InsightsDraft."""
    report_dict = data.report.model_dump(by_alias=True, mode="json")
    allowed = build_report_allowed_numbers(data)
    sales_change_deltas = _collect_sales_change_deltas(report_dict)
    errors: list[str] = []

    if not draft.insights:
        return ValidationResult(passed=False, errors=["Draft contains no insights."])

    for idx, insight in enumerate(draft.insights, start=1):
        errors.extend(
            _validate_single_insight(idx, insight, report_dict, allowed, data, sales_change_deltas)
        )

    return ValidationResult(passed=len(errors) == 0, errors=errors)
