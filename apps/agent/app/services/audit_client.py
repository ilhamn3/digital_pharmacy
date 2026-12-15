from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
import logging
from typing import Any, Literal

import httpx

logger = logging.getLogger("pharmacy_agent.audit")

AuditAction = Literal["REPORT_GENERATED", "REPORT_SENT", "REPORT_SEND_FAILED"]
MIN_SERVICE_TOKEN_LEN = 32


class AuditClientError(Exception):
    """Raised when posting an internal audit event fails."""


@dataclass(frozen=True)
class RecordedAuditEvent:
    """One audit event emitted by the agent."""

    action: AuditAction
    entity: Literal["report", "report_log"]
    entity_id: str
    details: dict[str, Any] = field(default_factory=dict)


class AuditClient(ABC):
    """Abstract client for recording agent lifecycle events into Node's audit_logs."""

    @abstractmethod
    def emit(
        self,
        action: AuditAction,
        entity_id: str,
        *,
        details: dict[str, Any] | None = None,
        entity: Literal["report", "report_log"] = "report_log",
    ) -> None:
        """Record an audit event via POST /api/internal/audit."""


class HttpAuditClient(AuditClient):
    """HTTP client posting agent audit events to Node's POST /api/internal/audit."""

    def __init__(
        self,
        base_url: str,
        service_token: str,
        *,
        timeout_s: float = 10.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._service_token = service_token.strip()
        self._timeout_s = timeout_s
        self._transport = transport

    def emit(
        self,
        action: AuditAction,
        entity_id: str,
        *,
        details: dict[str, Any] | None = None,
        entity: Literal["report", "report_log"] = "report_log",
    ) -> None:
        if not self._base_url or len(self._service_token) < MIN_SERVICE_TOKEN_LEN:
            raise AuditClientError("Internal audit endpoint or AGENT_SERVICE_TOKEN is not configured.")

        url = f"{self._base_url}/api/internal/audit"
        headers = {
            "Authorization": f"Bearer {self._service_token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        payload: dict[str, Any] = {
            "action": action,
            "entity": entity,
            "entityId": entity_id,
        }
        if details:
            payload["details"] = details

        try:
            with httpx.Client(timeout=self._timeout_s, transport=self._transport) as client:
                response = client.post(url, json=payload, headers=headers)
        except (httpx.TimeoutException, httpx.RequestError) as exc:
            raise AuditClientError(f"Failed to reach internal audit API: {type(exc).__name__}") from exc

        if response.status_code not in (200, 201):
            raise AuditClientError(
                f"Internal audit API rejected event '{action}' with HTTP {response.status_code}."
            )

        logger.info("audit_event action=%s entity=%s entity_id=%s", action, entity, entity_id)


class FakeAuditClient(AuditClient):
    """In-memory audit client for unit and integration tests."""

    def __init__(self, *, fail_with: Exception | None = None) -> None:
        self.events: list[RecordedAuditEvent] = []
        self._fail_with = fail_with

    def emit(
        self,
        action: AuditAction,
        entity_id: str,
        *,
        details: dict[str, Any] | None = None,
        entity: Literal["report", "report_log"] = "report_log",
    ) -> None:
        if self._fail_with is not None:
            raise self._fail_with
        self.events.append(
            RecordedAuditEvent(
                action=action,
                entity=entity,
                entity_id=entity_id,
                details=dict(details or {}),
            )
        )
