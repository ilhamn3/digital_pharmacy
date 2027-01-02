from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
import hashlib
import html
from pathlib import Path
import re

from jinja2 import Environment, FileSystemLoader, select_autoescape

from app.schemas.insights import InsightGenerationResult
from app.schemas.report import MonthlyReportData
from app.services.insight_generator import FALLBACK_NOTE
from app.services.report_data import PERIOD_MONTH_RE
from app.services.validator import build_metric_citations

APP_DIR = Path(__file__).resolve().parents[1]
TEMPLATES_DIR = APP_DIR / "templates"
FONTS_DIR = APP_DIR / "assets" / "fonts"

MAX_PDF_BYTES = 5 * 1024 * 1024  # 5 MB acceptance limit (spec §10)
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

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


class PdfGenerationError(Exception):
    """Base error raised while rendering or persisting a report PDF."""


class PdfSizeLimitError(PdfGenerationError):
    """Raised when the generated PDF exceeds MAX_PDF_BYTES (5 MB)."""


@dataclass(frozen=True)
class GeneratedReportArtifacts:
    """Rendered PDF, SHA-256 hash, persisted path, and HTML email body."""

    pdf_bytes: bytes
    pdf_path: Path
    pdf_sha256: str
    pdf_size_bytes: int
    email_html: str
    report_html: str


def fmt_lkr(value: Decimal | None) -> str:
    if value is None:
        return "—"
    if value < 0:
        return f"-Rs. {abs(value):,.2f}"
    return f"Rs. {value:,.2f}"


def fmt_signed_lkr(value: Decimal | None) -> str:
    if value is None:
        return "—"
    if value > 0:
        return f"+Rs. {value:,.2f}"
    if value < 0:
        return f"-Rs. {abs(value):,.2f}"
    return "Rs. 0.00"


def fmt_pct(value: Decimal | None) -> str:
    if value is None:
        return "—"
    return f"{value:.2f}%"


def fmt_signed_pct(value: Decimal | None) -> str:
    if value is None:
        return "—"
    if value > 0:
        return f"+{value:.2f}%"
    return f"{value:.2f}%"


def fmt_signed_pp(value: Decimal | None) -> str:
    if value is None:
        return "—"
    if value > 0:
        return f"+{value:.2f} pp"
    return f"{value:.2f} pp"


def fmt_qty(value: Decimal | None) -> str:
    if value is None:
        return "—"
    if value == value.to_integral_value():
        return f"{int(value):,}"
    return f"{value:,.2f}"


def fmt_int(value: int | None) -> str:
    if value is None:
        return "—"
    return f"{value:,}"


def fmt_signed_int(value: int | None) -> str:
    if value is None:
        return "—"
    if value > 0:
        return f"+{value:,}"
    return f"{value:,}"


def fmt_month_label(period_month: str) -> str:
    if not PERIOD_MONTH_RE.match(period_month):
        return period_month
    year_s, month_s = period_month.split("-")
    return f"{_MONTH_NAMES[int(month_s)]} {year_s}"


def build_horizontal_bar_svg(
    items: list[tuple[str, Decimal, str]],
    *,
    width: int = 520,
    bar_color: str = "#0f766e",
) -> str:
    """Build a lightweight, mobile-safe inline SVG horizontal bar chart (no matplotlib).

    `items` is a list of `(label, numeric_value, formatted_value_text)`.
    """
    if not items:
        return ""

    non_negative = [(label, max(Decimal("0"), val), display) for label, val, display in items]
    max_val = max((v for _, v, _ in non_negative), default=Decimal("0"))

    row_height = 28
    top_pad = 8
    bottom_pad = 8
    height = top_pad + len(non_negative) * row_height + bottom_pad

    label_x = 4
    bar_x = 155
    bar_max_w = 235
    val_x = bar_x + bar_max_w + 10

    lines: list[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
        f'width="100%" style="max-width:{width}px;height:auto;display:block;'
        f'font-family:\'Noto Sans\',\'Noto Sans Sinhala\',\'Noto Sans Tamil\',sans-serif;">'
    ]

    for idx, (label, val, display) in enumerate(non_negative):
        y = top_pad + idx * row_height
        safe_label = html.escape(label[:24] + ("…" if len(label) > 24 else ""))
        safe_display = html.escape(display)

        if max_val > 0 and val > 0:
            bar_w = max(4.0, float(val / max_val) * bar_max_w)
        else:
            bar_w = 0.0

        # Background track
        lines.append(
            f'  <rect x="{bar_x}" y="{y + 5}" width="{bar_max_w}" height="14" rx="3" fill="#e2e8f0" />'
        )
        if bar_w > 0:
            lines.append(
                f'  <rect x="{bar_x}" y="{y + 5}" width="{bar_w:.1f}" height="14" rx="3" fill="{bar_color}" />'
            )
        lines.append(
            f'  <text x="{label_x}" y="{y + 16}" font-size="10.5" fill="#1e293b">{safe_label}</text>'
        )
        lines.append(
            f'  <text x="{val_x}" y="{y + 16}" font-size="10.5" font-weight="600" fill="#0f172a">{safe_display}</text>'
        )

    lines.append("</svg>")
    return "\n".join(lines)


def _create_jinja_env() -> Environment:
    env = Environment(
        loader=FileSystemLoader(str(TEMPLATES_DIR)),
        autoescape=select_autoescape(["html", "xml"]),
        trim_blocks=True,
        lstrip_blocks=True,
    )
    env.filters["fmt_lkr"] = fmt_lkr
    env.filters["fmt_signed_lkr"] = fmt_signed_lkr
    env.filters["fmt_pct"] = fmt_pct
    env.filters["fmt_signed_pct"] = fmt_signed_pct
    env.filters["fmt_signed_pp"] = fmt_signed_pp
    env.filters["fmt_qty"] = fmt_qty
    env.filters["fmt_int"] = fmt_int
    env.filters["fmt_signed_int"] = fmt_signed_int
    return env


def _build_template_context(
    data: MonthlyReportData,
    insights_result: InsightGenerationResult | None,
) -> dict[str, object]:
    report = data.report
    top_categories = report.categories.categories[:6]
    category_chart_svg = build_horizontal_bar_svg(
        [(c.category, c.net_sales, fmt_lkr(c.net_sales)) for c in top_categories],
        bar_color="#0f766e",
    )

    risk = report.inventory_risk
    expiry_chart_svg = build_horizontal_bar_svg(
        [
            ("Within 30 days", risk.cumulative.within_30.value_at_cost, fmt_lkr(risk.cumulative.within_30.value_at_cost)),
            ("Within 60 days", risk.cumulative.within_60.value_at_cost, fmt_lkr(risk.cumulative.within_60.value_at_cost)),
            ("Within 90 days", risk.cumulative.within_90.value_at_cost, fmt_lkr(risk.cumulative.within_90.value_at_cost)),
            ("Already expired", risk.expired.value_at_cost, fmt_lkr(risk.expired.value_at_cost)),
        ],
        bar_color="#d97706",
    )

    ageing = report.credit_outstanding.ageing
    credit_chart_svg = build_horizontal_bar_svg(
        [
            ("0–30 days", ageing.days_0_30, fmt_lkr(ageing.days_0_30)),
            ("31–60 days", ageing.days_31_60, fmt_lkr(ageing.days_31_60)),
            ("61–90 days", ageing.days_61_90, fmt_lkr(ageing.days_61_90)),
            ("Over 90 days", ageing.over_90, fmt_lkr(ageing.over_90)),
        ],
        bar_color="#0284c7",
    )

    raw_insights = (
        list(insights_result.insights)
        if (insights_result and not insights_result.fallback_used and insights_result.insights)
        else []
    )
    rendered_insights = [
        {
            "title": item.title,
            "text": item.text,
            "citations": build_metric_citations(item, data),
        }
        for item in raw_insights
    ]
    email_insights = rendered_insights[:5]
    fallback_note = (
        insights_result.fallback_note
        if (insights_result and insights_result.fallback_note)
        else FALLBACK_NOTE
    )

    gen_dt: datetime = data.generated_at
    generated_at_label = gen_dt.strftime("%Y-%m-%d %H:%M")
    pdf_footer_ai_note = (
        "Insights are AI-generated and validated against POS figures."
        if rendered_insights
        else "Numbers-only report: contains no AI insights."
    )

    return {
        "data": data,
        "report": report,
        "sales": report.sales,
        "insights_result": insights_result,
        "rendered_insights": rendered_insights,
        "email_insights": email_insights,
        "fallback_note": fallback_note,
        "pdf_footer_ai_note": pdf_footer_ai_note,
        "month_label": fmt_month_label(report.month),
        "prev_month_label": fmt_month_label(report.previous_month),
        "generated_at_label": generated_at_label,
        "fonts_uri": FONTS_DIR.resolve().as_uri(),
        "category_chart_svg": category_chart_svg,
        "expiry_chart_svg": expiry_chart_svg,
        "credit_chart_svg": credit_chart_svg,
    }


def _validate_pdf_size(pdf_bytes: bytes, max_bytes: int = MAX_PDF_BYTES) -> None:
    if len(pdf_bytes) > max_bytes:
        raise PdfSizeLimitError(
            f"Generated PDF size ({len(pdf_bytes)} bytes) exceeds the {max_bytes}-byte limit."
        )


def _safe_report_path(reports_dir: Path, period_month: str, report_id: str) -> Path:
    if not PERIOD_MONTH_RE.match(period_month):
        raise ValueError(f"Invalid period_month '{period_month}' for PDF path.")
    if not _SAFE_ID_RE.match(report_id):
        raise ValueError(f"Invalid report_id '{report_id}' for PDF path.")
    base = reports_dir.resolve()
    target = (base / period_month / f"{report_id}.pdf").resolve()
    if base not in target.parents:
        raise ValueError("Resolved PDF path escapes reports_dir.")
    return target


class ReportPdfGenerator:
    """Renders mobile-friendly Sinhala/Tamil PDF reports and inline-CSS HTML email bodies."""

    def __init__(self, *, max_pdf_bytes: int = MAX_PDF_BYTES) -> None:
        self._env = _create_jinja_env()
        self._max_pdf_bytes = max_pdf_bytes

    def render_report_html(
        self,
        data: MonthlyReportData,
        insights_result: InsightGenerationResult | None = None,
    ) -> str:
        template = self._env.get_template("report.html")
        return template.render(**_build_template_context(data, insights_result))

    def render_email_html(
        self,
        data: MonthlyReportData,
        insights_result: InsightGenerationResult | None = None,
    ) -> str:
        template = self._env.get_template("email.html")
        return template.render(**_build_template_context(data, insights_result))

    def render_pdf_bytes(
        self,
        data: MonthlyReportData,
        insights_result: InsightGenerationResult | None = None,
    ) -> tuple[bytes, str]:
        report_html = self.render_report_html(data, insights_result)
        try:
            from weasyprint import HTML  # lazy import so HTML rendering works without GTK on Windows
        except (ImportError, OSError) as exc:
            raise PdfGenerationError(
                f"WeasyPrint native libraries (Pango/HarfBuzz) are unavailable in this environment: {exc}"
            ) from exc

        pdf_bytes = HTML(string=report_html, base_url=str(APP_DIR)).write_pdf()
        _validate_pdf_size(pdf_bytes, max_bytes=self._max_pdf_bytes)
        return pdf_bytes, report_html

    def generate_and_save(
        self,
        data: MonthlyReportData,
        insights_result: InsightGenerationResult | None,
        *,
        report_id: str,
        reports_dir: Path | str,
    ) -> GeneratedReportArtifacts:
        """Render PDF + HTML email, enforce < 5 MB limit, save to <reports_dir>/YYYY-MM/<id>.pdf, and hash."""
        pdf_bytes, report_html = self.render_pdf_bytes(data, insights_result)
        email_html = self.render_email_html(data, insights_result)
        pdf_sha256 = hashlib.sha256(pdf_bytes).hexdigest()

        target_path = _safe_report_path(Path(reports_dir), data.report.month, report_id)
        target_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = target_path.with_suffix(".pdf.tmp")
        tmp_path.write_bytes(pdf_bytes)
        tmp_path.replace(target_path)

        return GeneratedReportArtifacts(
            pdf_bytes=pdf_bytes,
            pdf_path=target_path,
            pdf_sha256=pdf_sha256,
            pdf_size_bytes=len(pdf_bytes),
            email_html=email_html,
            report_html=report_html,
        )
