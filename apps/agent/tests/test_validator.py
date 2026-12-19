from datetime import date, datetime, timezone, timedelta
from decimal import Decimal
from typing import Any

from app.schemas.insights import InsightItem, InsightsDraft
from app.schemas.report import MonthlyReportData, MonthlyReportPayload
from app.services.validator import (
    build_metric_citations,
    extract_numbers,
    resolve_metric_path,
    validate_insights,
)


def _real_report_data() -> MonthlyReportData:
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
                    "productId": "prod-1",
                    "name": "Metformin 850mg",
                    "genericName": "Metformin Hydrochloride",
                    "category": "Antidiabetic",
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
                }
            ],
            "byProfit": [
                {
                    "productId": "prod-2",
                    "name": "Glucophage 500mg",
                    "genericName": "Metformin Hydrochloride",
                    "category": "Antidiabetic",
                    "quantitySold": "16154.00",
                    "quantityReturned": "38.00",
                    "netQuantity": "16116.00",
                    "grossSales": "136458.80",
                    "returns": "323.00",
                    "netSales": "136135.80",
                    "cogs": "92532.12",
                    "grossProfit": "43603.68",
                    "marginPercent": "32.03",
                    "billCount": 361,
                }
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
                }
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


def test_matching_exact_rounded_and_scaled_numbers_pass() -> None:
    data = _real_report_data()
    draft = InsightsDraft(
        insights=[
            InsightItem(
                title="November 2026 net sales dipped 3.99% to Rs. 2.01 million",
                text=(
                    "Net sales in November 2026 reached Rs. 2,013,966.81 across 3,817 bills, "
                    "down Rs. 83,711.34 (-3.99%) from October 2026. Gross profit was Rs. 580.3k "
                    "at a 28.81% margin."
                ),
                referenced_metrics=[
                    "sales.current.netSales",
                    "sales.current.billCount",
                    "sales.change.netSales.change",
                    "sales.change.netSales.changePercent",
                    "sales.current.grossProfit",
                    "sales.current.marginPercent",
                ],
            ),
            InsightItem(
                title="Metformin 850mg and Glucophage 500mg led product performance",
                text=(
                    "Metformin 850mg moved 15,199 units while Glucophage 500mg generated "
                    "Rs. 43,603.68 in gross profit at a 32.0% margin."
                ),
                referenced_metrics=[
                    "topProducts.byQuantity[0].netQuantity",
                    "topProducts.byProfit[0].grossProfit",
                    "topProducts.byProfit[0].marginPercent",
                ],
            ),
            InsightItem(
                title="Overdue supplier payables and 90+ day customer credit need follow-up",
                text=(
                    "As of 2026-12-09, supplier dues total Rs. 1.80 million with Rs. 548.6k overdue "
                    "in the 31-60 day bucket. Customer credit over 90 days stands at Rs. 28,482.37 "
                    "out of Rs. 87,126.22 across 20 customers."
                ),
                referenced_metrics=[
                    "supplierDues.outstandingBalance",
                    "supplierDues.overdueAmount",
                    "creditOutstanding.ageing.over_90",
                    "creditOutstanding.balance",
                    "creditOutstanding.customerCount",
                ],
            ),
            InsightItem(
                title="Stock expiring within 90 days totals Rs. 57,813.31",
                text=(
                    "As of 9 December 2026, 4 batches worth Rs. 57,813.31 expire within 90 days, "
                    "and 2 dead-stock items tie up Rs. 10,300 with no sales in 90 days."
                ),
                referenced_metrics=[
                    "inventoryRisk.cumulative.within90.batchCount",
                    "inventoryRisk.cumulative.within90.valueAtCost",
                    "slowMovers.deadCount",
                    "slowMovers.deadValueAtCost",
                ],
            ),
        ]
    )

    result = validate_insights(draft, data)
    assert result.passed is True, result.errors
    assert result.errors == []


def test_altered_numbers_fail() -> None:
    data = _real_report_data()

    # Altered net sales (2,015,000 instead of 2,013,966.81)
    draft_altered = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales summary",
                text="Net sales reached Rs. 2,015,000.00 in November 2026.",
                referenced_metrics=["sales.current.netSales"],
            )
        ]
    )
    res = validate_insights(draft_altered, data)
    assert res.passed is False
    assert any("2,015,000.00" in err for err in res.errors)

    # Unscaled rounded-to-million figure (2,010,000 without 'M'/'million') MUST fail
    draft_unscaled = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales summary",
                text="Net sales were Rs. 2,010,000 in November 2026.",
                referenced_metrics=["sales.current.netSales"],
            )
        ]
    )
    res_unscaled = validate_insights(draft_unscaled, data)
    assert res_unscaled.passed is False
    assert any("2,010,000" in err for err in res_unscaled.errors)


def test_missing_numbers_fail() -> None:
    data = _real_report_data()

    # 1. No numeric figure at all in the insight text
    draft_no_numbers = InsightsDraft(
        insights=[
            InsightItem(
                title="Strong sales month",
                text="Sales and profit remained steady in November 2026 across all categories.",
                referenced_metrics=["sales.current.netSales"],
            )
        ]
    )
    res1 = validate_insights(draft_no_numbers, data)
    assert res1.passed is False
    assert any("no numeric figures" in err for err in res1.errors)

    # 2. Referenced metric's value is omitted from the text
    draft_missing_ref = InsightsDraft(
        insights=[
            InsightItem(
                title="Net sales summary",
                text="Net sales reached Rs. 2,013,966.81 in November 2026.",
                referenced_metrics=["sales.current.netSales", "sales.current.grossProfit"],
            )
        ]
    )
    res2 = validate_insights(draft_missing_ref, data)
    assert res2.passed is False
    assert any("sales.current.grossProfit" in err and "missing" in err for err in res2.errors)


def test_extra_invented_numbers_fail() -> None:
    data = _real_report_data()

    # Extra invented target percentage (35%) and invented currency amount (Rs. 850)
    draft_extra = InsightsDraft(
        insights=[
            InsightItem(
                title="Margin opportunity",
                text=(
                    "Gross margin was 28.81%; aim for a 35% margin next month to save Rs. 850 per day."
                ),
                referenced_metrics=["sales.current.marginPercent"],
            )
        ]
    )
    res = validate_insights(draft_extra, data)
    assert res.passed is False
    assert any("35%" in err for err in res.errors)
    # 850 is NOT masked when outside "Metformin 850mg"
    assert any("850" in err for err in res.errors)


def test_invalid_referenced_metric_paths_fail() -> None:
    data = _real_report_data()
    report_dict = data.report.model_dump(by_alias=True, mode="json")

    assert resolve_metric_path(report_dict, "sales.current.netSales") == (True, "2013966.81")
    assert resolve_metric_path(report_dict, "topProducts.byProfit[0].grossProfit") == (True, "43603.68")
    assert resolve_metric_path(report_dict, "creditOutstanding.ageing.0_30") == (True, "45617.56")
    assert resolve_metric_path(report_dict, "sales.current")[0] is False  # container dict rejected
    assert resolve_metric_path(report_dict, "topProducts.byProfit[99].grossProfit")[0] is False
    assert resolve_metric_path(report_dict, "sales.current.nonExistent")[0] is False

    draft = InsightsDraft(
        insights=[
            InsightItem(
                title="Net sales summary",
                text="Net sales reached Rs. 2,013,966.81 in November 2026.",
                referenced_metrics=["sales.current.netSales", "sales.current.fakeMetric"],
            )
        ]
    )
    res = validate_insights(draft, data)
    assert res.passed is False
    assert any("sales.current.fakeMetric" in err for err in res.errors)


def test_extract_numbers_parses_currency_scales_and_ignores_mg_as_million() -> None:
    tokens = extract_numbers("Rs. 85,000, 85k, 12.5%, 1.2 million, -3.99%, 500mg")
    parsed = [(t.value, t.scale) for t in tokens]
    assert parsed == [
        (Decimal("85000"), "unscaled"),
        (Decimal("85"), "k"),
        (Decimal("12.5"), "unscaled"),
        (Decimal("1.2"), "m"),
        (Decimal("-3.99"), "unscaled"),
        (Decimal("500"), "unscaled"),
    ]


def test_dash_separator_is_not_misread_as_minus_sign() -> None:
    """PR #18 review point 5: 'Net sales - Rs. 2,013,966.81' parses positively and passes."""
    tokens = extract_numbers("Net sales - Rs. 2,013,966.81; change -Rs. 83,711.34")
    assert [(t.value, t.explicit_sign) for t in tokens] == [
        (Decimal("2013966.81"), ""),
        (Decimal("-83711.34"), "-"),
    ]

    data = _real_report_data()
    draft = InsightsDraft(
        insights=[
            InsightItem(
                title="Headline - Rs. 2,013,966.81",
                text="Net sales - Rs. 2,013,966.81 across 3,817 bills in November 2026.",
                referenced_metrics=["sales.current.netSales", "sales.current.billCount"],
            )
        ]
    )
    res = validate_insights(draft, data)
    assert res.passed is True, res.errors


def test_reversed_direction_and_sign_on_sales_change_fail() -> None:
    """PR #18 review point 1: reversed rise/fall wording or wrong explicit sign is rejected."""
    data = _real_report_data()

    # Negative change (-3.99%) described as "rose" -> REJECTED
    draft_neg_as_up = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales growth",
                text="Net sales rose by 3.99% in November 2026 to Rs. 2,013,966.81.",
                referenced_metrics=["sales.change.netSales.changePercent", "sales.current.netSales"],
            )
        ]
    )
    res1 = validate_insights(draft_neg_as_up, data)
    assert res1.passed is False
    assert any("upward wording" in err for err in res1.errors)

    # Positive change (+131.56%) described as "fell" -> REJECTED
    draft_pos_as_down = InsightsDraft(
        insights=[
            InsightItem(
                title="Returns update",
                text="Customer returns fell by 131.56% to Rs. 5,376.45 in November 2026.",
                referenced_metrics=["sales.change.returns.changePercent", "sales.current.returns"],
            )
        ]
    )
    res2 = validate_insights(draft_pos_as_down, data)
    assert res2.passed is False
    assert any("downward wording" in err for err in res2.errors)

    # Negative change written with explicit "+" sign -> REJECTED
    draft_wrong_sign = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales delta",
                text="Net sales moved +3.99% to Rs. 2,013,966.81.",
                referenced_metrics=["sales.change.netSales.changePercent", "sales.current.netSales"],
            )
        ]
    )
    res3 = validate_insights(draft_wrong_sign, data)
    assert res3.passed is False
    assert any("reversed sign" in err for err in res3.errors)

    # Mixed-direction sentence with matching directions in separate clauses -> PASSES
    draft_mixed_ok = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales and returns movement",
                text=(
                    "Net sales dipped 3.99% to Rs. 2,013,966.81 while returns rose 131.56% "
                    "to Rs. 5,376.45 in November 2026."
                ),
                referenced_metrics=[
                    "sales.change.netSales.changePercent",
                    "sales.current.netSales",
                    "sales.change.returns.changePercent",
                    "sales.current.returns",
                ],
            )
        ]
    )
    res4 = validate_insights(draft_mixed_ok, data)
    assert res4.passed is True, res4.errors


def test_direction_check_handles_rs_decimals_unreferenced_deltas_stronger_weaker_and_compound_clauses() -> None:
    """PR #18 follow-up review: Rs./decimal punctuation, unreferenced deltas, stronger/weaker, and compound clauses."""
    data = _real_report_data()
    # In _real_report_data(): netSales changePercent = -3.99 (down), grossProfit changePercent = -4.50 (down),
    # returns changePercent = +131.56 (up).

    # Row 1: "Rs." and decimal point must NOT split the direction verb from the trailing percentage
    draft_rs_split = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales summary",
                text="Net sales rose to Rs. 2,013,966.81 (3.99%).",
                referenced_metrics=["sales.current.netSales", "sales.change.netSales.changePercent"],
            )
        ]
    )
    res_rs = validate_insights(draft_rs_split, data)
    assert res_rs.passed is False
    assert any("upward wording" in err for err in res_rs.errors)

    # Row 2: Unreferenced sales.change.* percentage still gets direction-checked when only sales.current.* is cited
    draft_unreferenced_delta = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales summary",
                text="Net sales rose 3.99% to Rs. 2,013,966.81.",
                referenced_metrics=["sales.current.netSales"],
            )
        ]
    )
    res_unref = validate_insights(draft_unreferenced_delta, data)
    assert res_unref.passed is False
    assert any("upward wording" in err for err in res_unref.errors)

    # Row 3: "stronger" and "weaker" are recognized directional cues (even after the number)
    draft_stronger = InsightsDraft(
        insights=[
            InsightItem(
                title="Sales summary",
                text="Net sales were 3.99% stronger than last month.",
                referenced_metrics=["sales.change.netSales.changePercent"],
            )
        ]
    )
    assert validate_insights(draft_stronger, data).passed is False

    draft_weaker = InsightsDraft(
        insights=[
            InsightItem(
                title="Returns summary",
                text="Customer returns were 131.56% weaker than last month.",
                referenced_metrics=["sales.change.returns.changePercent"],
            )
        ]
    )
    assert validate_insights(draft_weaker, data).passed is False

    # Compound "and" sentence with both directions reversed -> BOTH caught
    draft_compound_both_wrong = InsightsDraft(
        insights=[
            InsightItem(
                title="Monthly performance",
                text="Net sales rose by 3.99% and gross profit rose by 4.50%.",
                referenced_metrics=[
                    "sales.change.netSales.changePercent",
                    "sales.change.grossProfit.changePercent",
                ],
            )
        ]
    )
    res_compound = validate_insights(draft_compound_both_wrong, data)
    assert res_compound.passed is False
    assert len(res_compound.errors) == 2

    # Compound "and" sentence with matching directions -> PASSES
    draft_compound_ok = InsightsDraft(
        insights=[
            InsightItem(
                title="Monthly performance",
                text="Net sales fell by 3.99% and returns rose by 131.56%.",
                referenced_metrics=[
                    "sales.change.netSales.changePercent",
                    "sales.change.returns.changePercent",
                ],
            )
        ]
    )
    res_compound_ok = validate_insights(draft_compound_ok, data)
    assert res_compound_ok.passed is True, res_compound_ok.errors

    # Unrelated opposite wording separated by comma -> PASSES (no false positive)
    draft_comma_isolated = InsightsDraft(
        insights=[
            InsightItem(
                title="Returns note",
                text="Despite lower sales, the month-on-month change in returns was 131.56%.",
                referenced_metrics=["sales.change.returns.changePercent"],
            )
        ]
    )
    res_comma = validate_insights(draft_comma_isolated, data)
    assert res_comma.passed is True, res_comma.errors


def test_build_metric_citations_returns_official_pos_labels() -> None:
    data = _real_report_data()
    item = InsightItem(
        title="Net sales and gross profit",
        text="Net sales were Rs. 2,013,966.81 and gross profit was Rs. 580,314.61.",
        referenced_metrics=["sales.current.netSales", "sales.current.grossProfit"],
    )
    citations = build_metric_citations(item, data)
    assert [(c.label, c.value) for c in citations] == [
        ("Net Sales", "Rs. 2,013,966.81"),
        ("Gross Profit", "Rs. 580,314.61"),
    ]
