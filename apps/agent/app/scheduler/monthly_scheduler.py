from __future__ import annotations

import asyncio
from datetime import datetime
import logging
from typing import Any

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

from app.services.email_service import EmailDeliveryService
from app.services.report_data import get_colombo_tz, previous_completed_colombo_month
from app.services.report_log_repo import ReportLogRepository
from app.services.report_service import ReportRunResult, ReportService

logger = logging.getLogger("pharmacy_agent.scheduler")

MONTHLY_JOB_ID = "monthly_business_report"
WEEKLY_EXPIRY_JOB_ID = "weekly_expiry_alerts"

SCHEDULE_DAY = 1
RETRY_LAST_DAY = 5
SCHEDULE_DAYS = "1-5"
SCHEDULE_HOUR = 6
SCHEDULE_MINUTE = 0

EXPIRY_ALERT_DAY_OF_WEEK = "mon"
EXPIRY_ALERT_HOUR = 8
EXPIRY_ALERT_MINUTE = 0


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
    """APScheduler AsyncIOScheduler for monthly reports (days 1-5 at 06:00) and weekly expiry alerts (Mon 08:00).

    - Monthly report retries daily on days 1 to 5 Asia/Colombo when unsent (idempotent + advisory lock).
      If the final retry on day 5 still fails, sends a short failure notice email to the owner/recipients.
    - Weekly expiry alert runs every Monday at 08:00 Asia/Colombo (idempotent + advisory lock; sends no
      email when there are zero items in any alert group).
    """

    def __init__(
        self,
        *,
        report_service: ReportService,
        repository: ReportLogRepository,
        email_service: EmailDeliveryService | None = None,
        expiry_alerts_service: Any | None = None,
    ) -> None:
        self._report_service = report_service
        self._repo = repository
        self._email_service = email_service
        self._expiry_alerts_service = expiry_alerts_service
        self._colombo_tz = get_colombo_tz()
        self._scheduler = AsyncIOScheduler(timezone=self._colombo_tz)
        self._started = False

    @property
    def scheduler(self) -> AsyncIOScheduler:
        return self._scheduler

    def _notify_final_retry_failure(self, result: ReportRunResult) -> bool:
        """Send a short failure notice email to owners/recipients after day-5 retry fails."""
        if self._email_service is None:
            logger.warning(
                "Final retry failed for month=%s but no email_service is wired for failure notice.",
                result.period_month,
            )
            return False
        try:
            recipients = self._repo.get_report_recipients()
            if not recipients:
                logger.warning(
                    "Cannot send failure notice for month=%s: report_recipients is empty.",
                    result.period_month,
                )
                return False
            shop_name = self._repo.get_shop_name()
            self._email_service.send_failure_notice(
                period_month=result.period_month,
                shop_name=shop_name,
                recipients=recipients,
                error=result.error or "Monthly report failed after retries.",
                retry_days=RETRY_LAST_DAY,
            )
            return True
        except Exception as exc:
            logger.warning(
                "Failed to deliver final-retry failure notice for month=%s: %s",
                result.period_month,
                type(exc).__name__,
            )
            return False

    def _run_previous_month_sync(self, now: datetime | None = None) -> ReportRunResult:
        ref_raw = now or datetime.now(self._colombo_tz)
        ref_now = (
            ref_raw.replace(tzinfo=self._colombo_tz)
            if ref_raw.tzinfo is None
            else ref_raw.astimezone(self._colombo_tz)
        )
        target_month = previous_completed_colombo_month(today_colombo=ref_now.date())
        logger.info(
            "Scheduled monthly report job triggered for period=%s (Colombo day=%d)",
            target_month,
            ref_now.day,
        )
        result = self._report_service.run_month(target_month, force=False)
        if result.status == "failed" and ref_now.day >= RETRY_LAST_DAY:
            logger.error(
                "Monthly report for %s failed on final retry day (%d); sending owner failure notice.",
                target_month,
                ref_now.day,
            )
            self._notify_final_retry_failure(result)
        return result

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

    def _run_weekly_expiry_alerts_sync(self, now: datetime | None = None) -> Any:
        if self._expiry_alerts_service is None:
            return None
        logger.info("Scheduled weekly expiry alerts job triggered.")
        return self._expiry_alerts_service.run_weekly(force=False, now=now)

    async def _scheduled_expiry_alerts_job(self) -> None:
        try:
            result = await asyncio.to_thread(self._run_weekly_expiry_alerts_sync)
            if result is not None:
                logger.info(
                    "Scheduled weekly expiry alerts finished (week=%s, status=%s, items=%d)",
                    result.week_key,
                    result.status,
                    result.total_items,
                )
        except Exception as exc:
            logger.exception("Scheduled weekly expiry alerts job failed: %s", type(exc).__name__)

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
        """Register the monthly (days 1-5 06:00) and weekly expiry (Mon 08:00) Colombo cron jobs."""
        if self._started:
            return
        monthly_trigger = CronTrigger(
            day=SCHEDULE_DAYS,
            hour=SCHEDULE_HOUR,
            minute=SCHEDULE_MINUTE,
            timezone=self._colombo_tz,
        )
        self._scheduler.add_job(
            self._scheduled_job,
            trigger=monthly_trigger,
            id=MONTHLY_JOB_ID,
            replace_existing=True,
            coalesce=True,
            max_instances=1,
            misfire_grace_time=3600,
        )

        if self._expiry_alerts_service is not None:
            expiry_trigger = CronTrigger(
                day_of_week=EXPIRY_ALERT_DAY_OF_WEEK,
                hour=EXPIRY_ALERT_HOUR,
                minute=EXPIRY_ALERT_MINUTE,
                timezone=self._colombo_tz,
            )
            self._scheduler.add_job(
                self._scheduled_expiry_alerts_job,
                trigger=expiry_trigger,
                id=WEEKLY_EXPIRY_JOB_ID,
                replace_existing=True,
                coalesce=True,
                max_instances=1,
                misfire_grace_time=3600,
            )

        self._scheduler.start()
        self._started = True
        logger.info(
            "Started MonthlyReportScheduler (monthly days %s at %02d:%02d; weekly expiry=%s Mon %02d:%02d Asia/Colombo).",
            SCHEDULE_DAYS,
            SCHEDULE_HOUR,
            SCHEDULE_MINUTE,
            self._expiry_alerts_service is not None,
            EXPIRY_ALERT_HOUR,
            EXPIRY_ALERT_MINUTE,
        )

    def shutdown(self) -> None:
        """Stop APScheduler cleanly on app shutdown."""
        if self._started:
            self._scheduler.shutdown(wait=False)
            self._started = False
            logger.info("Stopped MonthlyReportScheduler.")
