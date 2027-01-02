"""Schema drift & Step 8d/#26 business-rule alignment tests.

Ensures the Python Pydantic schemas stay strictly in sync with the Node internal report
payloads (GET /api/internal/reports/monthly and GET /api/internal/reports/expiry-alerts)
and fails immediately if keys drift on either side.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any

from app.agent.prompts import SYSTEM_PROMPT
from app.schemas.expiry_alerts import ExpiryAlertsPayload
from app.schemas.report import MonthlyReportPayload

TESTS_DIR = Path(__file__).resolve().parent
FIXTURE_PATH = TESTS_DIR / "fixtures" / "real_monthly_report_sample.json"
REPO_ROOT = TESTS_DIR.parents[2]
EXPIRY_CONTRACT_PATH = REPO_ROOT / "docs" / "phase-3-expiry-alerts-contract.md"


def _collect_key_paths(node: Any, prefix: str = "") -> set[str]:
    """Collect the full set of JSON object key paths for strict bi-directional drift detection."""
    paths: set[str] = set()
    if isinstance(node, dict):
        for k, v in node.items():
            full = f"{prefix}.{k}" if prefix else k
            paths.add(full)
            paths.update(_collect_key_paths(v, full))
    elif isinstance(node, list) and node:
        paths.update(_collect_key_paths(node[0], f"{prefix}[]"))
    return paths


def test_monthly_report_schema_matches_saved_real_node_payload_without_drift() -> None:
    """Fails if MonthlyReportPayload drifts from the saved /api/internal/reports/monthly sample."""
    assert FIXTURE_PATH.exists(), f"Missing real monthly report fixture at {FIXTURE_PATH}"
    raw = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))

    parsed = MonthlyReportPayload.model_validate(raw)
    roundtripped = parsed.model_dump(by_alias=True, mode="json")

    raw_keys = _collect_key_paths(raw)
    pydantic_keys = _collect_key_paths(roundtripped)

    assert raw_keys == pydantic_keys, (
        f"Schema drift detected!\n"
        f"Only in Node fixture: {sorted(raw_keys - pydantic_keys)}\n"
        f"Only in Pydantic model: {sorted(pydantic_keys - raw_keys)}"
    )


def test_expiry_alerts_schema_matches_contract_doc_example_without_drift() -> None:
    """Fails if ExpiryAlertsPayload drifts from the documented example in phase-3-expiry-alerts-contract.md."""
    assert EXPIRY_CONTRACT_PATH.exists(), f"Missing expiry alerts contract doc at {EXPIRY_CONTRACT_PATH}"
    text = EXPIRY_CONTRACT_PATH.read_text(encoding="utf-8")
    match = re.search(r"```json\s*(\{.*?\})\s*```", text, re.DOTALL)
    assert match is not None
    raw = json.loads(match.group(1))

    parsed = ExpiryAlertsPayload.model_validate(raw)
    roundtripped = parsed.model_dump(by_alias=True, mode="json")

    raw_keys = _collect_key_paths(raw)
    pydantic_keys = _collect_key_paths(roundtripped)

    assert raw_keys == pydantic_keys, (
        f"Expiry alerts schema drift detected!\n"
        f"Only in contract doc: {sorted(raw_keys - pydantic_keys)}\n"
        f"Only in Pydantic model: {sorted(pydantic_keys - raw_keys)}"
    )


def test_system_prompt_encodes_step8d_and_expiry_date_business_rules() -> None:
    """Verify SYSTEM_PROMPT explicitly encodes Step 8d supplier credit & expiry-date rules."""
    lower = SYSTEM_PROMPT.lower()
    assert "supplier credit note" in lower
    assert "not when goods are physically returned" in lower
    assert "expires today" in lower
    assert "excluded from available" in lower
    assert "included in stock value" in lower
