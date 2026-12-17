from __future__ import annotations

import asyncio
from datetime import datetime
import logging

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

from app.services.report_data import get_colombo_tz, previous_completed_colombo_month
from app.services.report_log_repo import ReportLogRepository
from app.services.report_service import ReportRunResult, ReportService

logger = logging.getLogger("pharmacy_agent.scheduler")

MONTHLY_JOB_ID = "monthly_business_report"
SCHEDULE_DAY = 1
SCHEDULE_HOUR = 6
SCHEDULE_MINUTE = 0


def should_run_missed_monthly_report(
    now: datetime,
    *,
    has_sent_last_month: bool,
) -> str | None:
    """Return the missed YYYY-MM period if today is on/after the 1st 06:00 Asia/Colombo and unsent.

    All boundary checks are evaluated strictly in Asia/Colombo time.
    """
    colombo_tz = get_colombo_tz()
    if now.tzinfo is None:
        now_colombo = now.replace(tzinfo=colombo_tz)
    else:
        now_colombo = now.astimezone(colombo_tz)

    scheduled_cutoff = datetime(
        now_colombo.year,
        now_colombo.month,
        SCHEDULE_DAY,
        SCHEDULE_HOUR,
        SCHEDULE_MINUTE,
        tzinfo=colombo_tz,
    )
    if now_colombo < scheduled_cutoff:
        return None
    if has_sent_last_month:
        return None
    return previous_completed_colombo_month(today_colombo=now_colombo.date())


class MonthlyReportScheduler:
    """APScheduler AsyncIOScheduler running on the 1st at 06:00 Asia/Colombo.

    Uses a deterministic CronTrigger rebuilt at startup with `report_logs` in PostgreSQL
    as the durable source of truth (plus startup missed-run detection).
    """

    def __init__(
        self,
        *,
        report_service: ReportService,
        repository: ReportLogRepository,
    ) -> None:
        self._report_service = report_service
        self._repo = repository
        self._colombo_tz = get_colombo_tz()
        self._scheduler = AsyncIOScheduler(timezone=self._colombo_tz)
        self._started = False

    @property
    def scheduler(self) -> AsyncIOScheduler:
        return self._scheduler

    def _run_previous_month_sync(self, now: datetime | None = None) -> ReportRunResult:
        ref_now = (now or datetime.now(self._colombo_tz)).astimezone(self._colombo_tz)
        target_month = previous_completed_colombo_month(today_colombo=ref_now.date())
        logger.info("Scheduled monthly report job triggered for period=%s", target_month)
        return self._report_service.run_month(target_month, force=False)

    async def _scheduled_job(self) -> None:
        try:
            result = await asyncio.to_thread(self._run_previous_month_sync)
            logger.info(
                "Scheduled monthly report finished (month=%s, status=%s, log_id=%s)",
                result.period_month,
                result.status,
                result.report_log_id,
            )
        except Exception as exc:
            logger.exception("Scheduled monthly report job failed: %s", type(exc).__name__)

    def check_and_run_missed(self, now: datetime | None = None) -> ReportRunResult | None:
        """Detect and execute a missed monthly report for the last completed Colombo month."""
        ref_now = now or datetime.now(self._colombo_tz)
        if ref_now.tzinfo is None:
            ref_colombo = ref_now.replace(tzinfo=self._colombo_tz)
        else:
            ref_colombo = ref_now.astimezone(self._colombo_tz)

        candidate_month = previous_completed_colombo_month(today_colombo=ref_colombo.date())
        has_sent = self._repo.has_any_sent_report_for_month(candidate_month)
        missed_month = should_run_missed_monthly_report(ref_colombo, has_sent_last_month=has_sent)
        if missed_month is None:
            return None

        logger.warning(
            "Missed monthly report detected on startup for period=%s; triggering run now.",
            missed_month,
        )
        return self._report_service.run_month(missed_month, force=False)

    def start(self) -> None:
        """Register the 1st-of-month 06:00 Asia/Colombo cron job and start APScheduler."""
        if self._started:
            return
        trigger = CronTrigger(
            day=SCHEDULE_DAY,
            hour=SCHEDULE_HOUR,
            minute=SCHEDULE_MINUTE,
            timezone=self._colombo_tz,
        )
        self._scheduler.add_job(
            self._scheduled_job,
            trigger=trigger,
            id=MONTHLY_JOB_ID,
            replace_existing=True,
            coalesce=True,
            max_instances=1,
            misfire_grace_time=3600,
        )
        self._scheduler.start()
        self._started = True
        logger.info("Started MonthlyReportScheduler (1st of month at 06:00 Asia/Colombo).")

    def shutdown(self) -> None:
        """Stop APScheduler cleanly on app shutdown."""
        if self._started:
            self._scheduler.shutdown(wait=False)
            self._started = False
            logger.info("Stopped MonthlyReportScheduler.")
