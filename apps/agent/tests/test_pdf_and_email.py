from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import hashlib
import io
from pathlib import Path
import sys
from typing import Any

from pdfminer.high_level import extract_text
import pytest

from app.schemas.insights import InsightGenerationResult, InsightItem, TokenUsage
from app.schemas.report import MonthlyReportData, MonthlyReportPayload
from app.services.insight_generator import FALLBACK_NOTE
from app.services.pdf_generator import (
    FONTS_DIR,
    MAX_PDF_BYTES,
    PdfSizeLimitError,
    ReportPdfGenerator,
    _safe_report_path,
    _validate_pdf_size,
    build_horizontal_bar_svg,
    fmt_lkr,
    fmt_month_label,
)


def _weasyprint_runtime_available() -> bool:
    try:
        from weasyprint import HTML  # noqa: F401
        return True
    except (ImportError, OSError):
        # On Linux/CI/Docker WeasyPrint MUST always be available; never silently skip there.
        if sys.platform.startswith("linux"):
            raise
        return False


WEASYPRINT_AVAILABLE = _weasyprint_runtime_available()


def _seeded_multilingual_report() -> MonthlyReportData:
    """Realistic seeded monthly report containing Sinhala and Tamil product names."""
    wire: dict[str, Any] = {
        "month": "2026-11",
        "previousMonth": "2026-10",
        "period": {"from": "2026-11-01", "to": "2026-11-30"},
        "previousPeriod": {"from": "2026-10-01", "to": "2026-10-31"},
        "isCurrentMonth": False,
        "currency": "LKR",
        "timezone": "Asia/Colombo",
        "sales": {
            "current": {
                "period": {"from": "2026-11-01", "to": "2026-11-30"},
                "grossSales": "2019343.26",
                "returns": "5376.45",
                "netSales": "2013966.81",
                "cogs": "1433652.20",
                "cogsBeforeReturns": "1436145.61",
                "returnedCogs": "2493.41",
                "grossProfit": "580314.61",
                "marginPercent": "28.81",
                "billCount": 3817,
                "averageBill": "527.63",
                "taxCollected": "0.00",
                "taxRefunded": "0.00",
                "netTaxCollected": "0.00",
            },
            "previous": {
                "period": {"from": "2026-10-01", "to": "2026-10-31"},
                "grossSales": "2100000.00",
                "returns": "2321.85",
                "netSales": "2097678.15",
                "cogs": "1490000.00",
                "cogsBeforeReturns": "1491000.00",
                "returnedCogs": "1000.00",
                "grossProfit": "607678.15",
                "marginPercent": "28.96",
                "billCount": 3949,
                "averageBill": "531.19",
                "taxCollected": "0.00",
                "taxRefunded": "0.00",
                "netTaxCollected": "0.00",
            },
            "change": {
                "grossSales": {"current": "2019343.26", "previous": "2100000.00", "change": "-80656.74", "changePercent": "-3.84"},
                "returns": {"current": "5376.45", "previous": "2321.85", "change": "3054.60", "changePercent": "131.56"},
                "netSales": {"current": "2013966.81", "previous": "2097678.15", "change": "-83711.34", "changePercent": "-3.99"},
                "cogs": {"current": "1433652.20", "previous": "1490000.00", "change": "-56347.80", "changePercent": "-3.78"},
                "grossProfit": {"current": "580314.61", "previous": "607678.15", "change": "-27363.54", "changePercent": "-4.50"},
                "taxCollected": {"current": "0.00", "previous": "0.00", "change": "0.00", "changePercent": None},
                "billCount": {"current": 3817, "previous": 3949, "change": -132, "changePercent": "-3.34"},
                "averageBill": {"current": "527.63", "previous": "531.19", "change": "-3.56", "changePercent": "-0.67"},
                "marginPercent": {"current": "28.81", "previous": "28.96", "change": "-0.15", "changePercent": None},
            },
        },
        "topProducts": {
            "limit": 10,
            "byQuantity": [
                {
                    "productId": "prod-si-1",
                    "name": "පැරසිටමෝල් 500mg (Paracetamol)",
                    "genericName": "Paracetamol",
                    "category": "Analgesics",
                    "quantitySold": "15199.00",
                    "quantityReturned": "0.00",
                    "netQuantity": "15199.00",
                    "grossSales": "90842.94",
                    "returns": "0.00",
                    "netSales": "90842.94",
                    "cogs": "65340.50",
                    "grossProfit": "25502.44",
                    "marginPercent": "28.07",
                    "billCount": 343,
                },
                {
                    "productId": "prod-ta-1",
                    "name": "வைட்டமின் சி 100mg (Vitamin C)",
                    "genericName": "Ascorbic Acid",
                    "category": "Vitamins",
                    "quantitySold": "8400.00",
                    "quantityReturned": "0.00",
                    "netQuantity": "8400.00",
                    "grossSales": "67200.00",
                    "returns": "0.00",
                    "netSales": "67200.00",
                    "cogs": "42000.00",
                    "grossProfit": "25200.00",
                    "marginPercent": "37.50",
                    "billCount": 210,
                },
            ],
            "byProfit": [
                {
                    "productId": "prod-ta-2",
                    "name": "பாராசிட்டமால் சிரப் 60ml",
                    "genericName": "Paracetamol",
                    "category": "Analgesics",
                    "quantitySold": "4100.00",
                    "quantityReturned": "20.00",
                    "netQuantity": "4080.00",
                    "grossSales": "136458.80",
                    "returns": "323.00",
                    "netSales": "136135.80",
                    "cogs": "92532.12",
                    "grossProfit": "43603.68",
                    "marginPercent": "32.03",
                    "billCount": 361,
                },
                {
                    "productId": "prod-si-2",
                    "name": "විටමින් සී පෙති 100mg",
                    "genericName": "Ascorbic Acid",
                    "category": "Vitamins",
                    "quantitySold": "6200.00",
                    "quantityReturned": "0.00",
                    "netQuantity": "6200.00",
                    "grossSales": "93000.00",
                    "returns": "0.00",
                    "netSales": "93000.00",
                    "cogs": "60000.00",
                    "grossProfit": "33000.00",
                    "marginPercent": "35.48",
                    "billCount": 195,
                },
            ],
        },
        "categories": {
            "categories": [
                {
                    "category": "Antidiabetic",
                    "productCount": 4,
                    "grossSales": "431843.29",
                    "returns": "340.00",
                    "netSales": "431503.29",
                    "cogs": "319591.63",
                    "grossProfit": "111911.66",
                    "marginPercent": "25.94",
                    "sharePercent": "21.43",
                },
                {
                    "category": "Analgesics",
                    "productCount": 6,
                    "grossSales": "310000.00",
                    "returns": "1000.00",
                    "netSales": "309000.00",
                    "cogs": "215000.00",
                    "grossProfit": "94000.00",
                    "marginPercent": "30.42",
                    "sharePercent": "15.34",
                },
            ],
            "totals": {
                "grossSales": "2019343.26",
                "returns": "5376.45",
                "netSales": "2013966.81",
                "cogs": "1433652.20",
                "grossProfit": "580314.61",
                "marginPercent": "28.81",
            },
        },
        "inventoryRisk": {
            "asOf": "2026-12-09",
            "expiring": {
                "days0to30": {"batchCount": 1, "quantity": "10.00", "valueAtCost": "100.00"},
                "days31to60": {"batchCount": 1, "quantity": "15.00", "valueAtCost": "150.00"},
                "days61to90": {"batchCount": 2, "quantity": "44.00", "valueAtCost": "57563.31"},
            },
            "cumulative": {
                "within30": {"batchCount": 1, "quantity": "10.00", "valueAtCost": "100.00"},
                "within60": {"batchCount": 2, "quantity": "25.00", "valueAtCost": "250.00"},
                "within90": {"batchCount": 4, "quantity": "69.00", "valueAtCost": "57813.31"},
            },
            "expired": {"batchCount": 2, "quantity": "112.00", "valueAtCost": "8805.00"},
            "lowStock": {"productCount": 3, "outOfStockCount": 0, "valueAtCost": "9339.80"},
        },
        "slowMovers": {
            "asOf": "2026-12-09",
            "days": 90,
            "slowCoverDays": 180,
            "deadCount": 2,
            "slowCount": 0,
            "deadValueAtCost": "10300.00",
            "slowValueAtCost": "0.00",
        },
        "creditOutstanding": {
            "asOf": "2026-12-09",
            "customerCount": 20,
            "overLimitCount": 0,
            "balance": "87126.22",
            "ageing": {"0_30": "45617.56", "31_60": "4762.79", "61_90": "8263.50", "over_90": "28482.37"},
            "unappliedCredit": "0.00",
        },
        "supplierDues": {
            "asOf": "2026-12-09",
            "supplierCount": 4,
            "outstandingBalance": "1797422.71",
            "overdueAmount": "548638.40",
            "dueIn7DaysAmount": "0.00",
            "ageing": {"0_30": "1248784.31", "31_60": "548638.40", "61_90": "0.00", "over_90": "0.00"},
            "unappliedCredit": "0.00",
        },
    }
    return MonthlyReportData(
        generated_at=datetime(2026, 12, 9, 6, 0, tzinfo=timezone(timedelta(hours=5, minutes=30))),
        shop_name="Colombo Care Pharmacy",
        is_synthetic=False,
        report=MonthlyReportPayload.model_validate(wire),
    )


def _sample_insights() -> InsightGenerationResult:
    return InsightGenerationResult(
        insights=[
            InsightItem(
                title="November 2026 net sales reached Rs. 2,013,966.81",
                text="Net sales dipped 3.99% vs October across 3,817 bills while margin held at 28.81%.",
                referenced_metrics=["sales.current.netSales", "sales.current.billCount", "sales.current.marginPercent"],
            ),
            InsightItem(
                title="Supplier overdue dues stand at Rs. 548,638.40",
                text="Prioritize clearing overdue supplier payables totaling Rs. 548,638.40.",
                referenced_metrics=["supplierDues.overdueAmount"],
            ),
            InsightItem(
                title="Over-90-day customer credit is Rs. 28,482.37",
                text="Follow up on older credit balances totaling Rs. 28,482.37 out of Rs. 87,126.22.",
                referenced_metrics=["creditOutstanding.ageing.over_90", "creditOutstanding.balance"],
            ),
        ],
        validation_passed=True,
        fallback_used=False,
        llm_model="gemini-2.5-flash",
        token_usage=TokenUsage(input_tokens=1200, output_tokens=300, total_tokens=1500, calls=1),
        attempts=1,
    )


def _fallback_insights() -> InsightGenerationResult:
    return InsightGenerationResult(
        insights=[],
        validation_passed=False,
        fallback_used=True,
        fallback_note=FALLBACK_NOTE,
        llm_model=None,
        token_usage=TokenUsage(),
        attempts=0,
    )


def test_bundled_ofl_fonts_exist() -> None:
    for filename in ("NotoSans.ttf", "NotoSansSinhala.ttf", "NotoSansTamil.ttf", "OFL.txt"):
        path = FONTS_DIR / filename
        assert path.exists(), f"Missing bundled font/license file: {path}"
        assert path.stat().st_size > 1000


def test_email_html_contains_inline_css_headline_numbers_insights_and_escapes_html() -> None:
    data = _seeded_multilingual_report()
    data.shop_name = "Colombo <script>alert(1)</script> Pharmacy"
    gen = ReportPdfGenerator()

    email_html = gen.render_email_html(data, _sample_insights())

    # XSS/HTML injection is escaped
    assert "<script>" not in email_html
    assert "&lt;script&gt;" in email_html

    # Exact headline numbers match source JSON
    assert "Rs. 2,013,966.81" in email_html
    assert "Rs. 580,314.61" in email_html
    assert "28.81%" in email_html
    assert "3,817" in email_html
    assert "Rs. 527.63" in email_html

    # Insights, official POS source citations, and attachment notice present with inline CSS
    assert "style=" in email_html
    assert "Supplier overdue dues stand at Rs. 548,638.40" in email_html
    assert "POS source:" in email_html
    assert "Supplier Dues Overdue:" in email_html
    assert "Full report attached" in email_html
    assert "Figures computed from POS data" in email_html


def test_report_and_email_html_render_fallback_note_and_svg_charts() -> None:
    data = _seeded_multilingual_report()
    gen = ReportPdfGenerator()

    report_html = gen.render_report_html(data, _fallback_insights())
    email_html = gen.render_email_html(data, _fallback_insights())

    assert FALLBACK_NOTE in report_html
    assert FALLBACK_NOTE in email_html
    assert "contains no AI insights" in report_html
    assert "Insights are AI-generated" not in report_html
    assert "<svg " in report_html
    assert "As of 2026-12-09" in report_html
    assert "පැරසිටමෝල් 500mg" in report_html
    assert "வைட்டமின் சி 100mg" in report_html

    # AI-insights HTML includes the exact AI-generated disclaimer in the @page footer
    ai_report_html = gen.render_report_html(data, _sample_insights())
    assert "Insights are AI-generated and validated against POS figures." in ai_report_html
    assert "contains no AI insights" not in ai_report_html

    # SVG chart escapes malicious labels
    svg = build_horizontal_bar_svg([("<bad>&label", Decimal("100.00"), "Rs. 100.00")])
    assert "<bad>" not in svg
    assert "&lt;bad&gt;&amp;label" in svg


def test_pdf_size_limit_and_safe_path_guards(tmp_path: Path) -> None:
    _validate_pdf_size(b"x" * 1024, max_bytes=MAX_PDF_BYTES)

    with pytest.raises(PdfSizeLimitError):
        _validate_pdf_size(b"x" * (MAX_PDF_BYTES + 1), max_bytes=MAX_PDF_BYTES)

    p = _safe_report_path(tmp_path, "2026-11", "rep_123-abc")
    assert p == (tmp_path / "2026-11" / "rep_123-abc.pdf").resolve()

    with pytest.raises(ValueError):
        _safe_report_path(tmp_path, "../etc", "rep_123")
    with pytest.raises(ValueError):
        _safe_report_path(tmp_path, "2026-11", "../../evil")

    assert fmt_lkr(Decimal("-1250.50")) == "-Rs. 1,250.50"
    assert fmt_month_label("2026-11") == "November 2026"


@pytest.mark.skipif(
    not WEASYPRINT_AVAILABLE,
    reason="WeasyPrint native Pango/HarfBuzz libs not installed on Windows host (verified in Docker/Linux CI)",
)
def test_weasyprint_pdf_roundtrips_sinhala_tamil_headline_numbers_and_size_limit(tmp_path: Path) -> None:
    data = _seeded_multilingual_report()
    gen = ReportPdfGenerator()

    artifacts = gen.generate_and_save(
        data,
        _sample_insights(),
        report_id="report-2026-11-test",
        reports_dir=tmp_path,
    )

    # File persisted and SHA-256 verified
    assert artifacts.pdf_path == (tmp_path / "2026-11" / "report-2026-11-test.pdf").resolve()
    assert artifacts.pdf_path.exists()
    assert artifacts.pdf_bytes.startswith(b"%PDF-")
    assert artifacts.pdf_size_bytes == len(artifacts.pdf_bytes)
    assert artifacts.pdf_size_bytes < MAX_PDF_BYTES
    assert artifacts.pdf_sha256 == hashlib.sha256(artifacts.pdf_bytes).hexdigest()

    # Extract text with pdfminer and verify exact headline numbers & Sinhala/Tamil round-trip
    extracted = extract_text(io.BytesIO(artifacts.pdf_bytes))

    # Headline numbers must match source JSON verbatim
    assert "2,013,966.81" in extracted
    assert "580,314.61" in extracted
    assert "28.81%" in extracted
    assert "3,817" in extracted
    assert "527.63" in extracted
    assert "Figures computed from POS data" in extracted
    assert "Insights are AI-generated and validated against POS figures." in extracted
    # Verify the AI footer appears on every page of the multi-page PDF
    pages = [p for p in extracted.split("\x0c") if p.strip()]
    assert len(pages) >= 2
    for page_text in pages:
        assert "Insights are AI-generated and validated against POS figures." in page_text
    assert "As of 2026-12-09" in extracted

    # Sinhala & Tamil product names embedded and round-trip cleanly (no tofu/dropped glyphs)
    # Check both full words and core script characters survive PDF text extraction
    assert "පැරසිටමෝල්" in extracted
    assert "විටමින්" in extracted
    assert "வைட்டமின்" in extracted
    assert "பாராசிட்டமால்" in extracted

    # Fallback PDF also renders cleanly under 5 MB with fallback notice and no-AI-insights page footer
    fallback_artifacts = gen.generate_and_save(
        data,
        _fallback_insights(),
        report_id="report-2026-11-fallback",
        reports_dir=tmp_path,
    )
    fallback_text = extract_text(io.BytesIO(fallback_artifacts.pdf_bytes))
    assert FALLBACK_NOTE in fallback_text
    assert "2,013,966.81" in fallback_text
    assert "Insights are AI-generated" not in fallback_text
    fallback_pages = [p for p in fallback_text.split("\x0c") if p.strip()]
    assert len(fallback_pages) >= 2
    for page_text in fallback_pages:
        assert "contains no AI insights" in page_text
