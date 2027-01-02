import { Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { MIN_AGENT_TOKEN_LENGTH } from '../middleware/internal-auth.js';
import { logAudit } from '../services/audit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { createRouter } from '../utils/async-router.js';
import { isDatabaseUnavailable } from '../utils/db-errors.js';
import { sendDatabaseUnavailable, sendServerError } from '../utils/http-errors.js';

/**
 * /api/v1/report-jobs  (Phase 3 Chapter 8 — Owner ONLY)
 *
 * Manages monthly report recipients, reads paginated `report_logs` history, streams PDFs from
 * the internal Python agent, and triggers manual "Send now" / "Send test" runs.
 * Cashiers and pharmacists receive 403 on every route.
 */
const router = createRouter();

router.use(authenticate, requireRoles('owner'));

// Rate limit manual report triggers: 3 requests per 10 minutes per user (separate buckets for send-now vs send-test)
function makeTriggerLimiter(bucket: string) {
  return rateLimit({
    windowMs: 10 * 60 * 1000,
    max: (req) => {
      if (process.env.NODE_ENV === 'test' && !req.headers['x-enforce-rate-limit']) {
        return 1000;
      }
      return 3;
    },
    keyGenerator: (req) => {
      const userId = (req as AuthenticatedRequest).user?.id;
      return userId ? `${bucket}_${userId}` : `${bucket}_${getClientIp(req)}`;
    },
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many report send requests. Please wait 10 minutes before trying again.'
    }
  });
}

// Exported so tests can start each test with a clean count (`limiter.resetKey`).
export const sendNowLimiter = makeTriggerLimiter('report_send_now');
export const sendTestLimiter = makeTriggerLimiter('report_send_test');
export const expirySendNowLimiter = makeTriggerLimiter('expiry_alert_send_now');
export const expirySendTestLimiter = makeTriggerLimiter('expiry_alert_send_test');

const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const updateRecipientsSchema = z
  .object({
    recipients: z
      .array(
        z
          .string()
          .trim()
          .max(254)
          .refine((val) => !/[\r\n\x00]/.test(val), 'Invalid control characters in email')
          .pipe(z.string().email('Must be a valid email address'))
      )
      .max(20, 'Maximum 20 recipients allowed')
  })
  .strict();

const logsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20)
});

const sendNowSchema = z
  .object({
    month: z.string().regex(MONTH_REGEX, 'Expected YYYY-MM format').optional(),
    force: z.boolean().default(false)
  })
  .strict();

const sendTestSchema = z
  .object({
    month: z.string().regex(MONTH_REGEX, 'Expected YYYY-MM format').optional()
  })
  .strict();

const sendExpiryAlertsSchema = z
  .object({
    force: z.boolean().default(false)
  })
  .strict();

function getAgentConfig(): { baseUrl: string; token: string } | null {
  const baseUrl = (process.env.AGENT_INTERNAL_URL || 'http://agent:8000').trim().replace(/\/+$/, '');
  const token = (process.env.AGENT_SERVICE_TOKEN || '').trim();
  if (!baseUrl || token.length < MIN_AGENT_TOKEN_LENGTH) {
    return null;
  }
  return { baseUrl, token };
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
}

function extractAgentMessage(data: Record<string, unknown>, upstreamStatus: number): string {
  if (typeof data.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }
  const detail = data.detail;
  if (typeof detail === 'string' && detail.trim()) {
    return detail.trim();
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const parts = detail
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { msg?: unknown }).msg === 'string') {
          return (item as { msg: string }).msg;
        }
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('; ');
  }
  if (detail && typeof detail === 'object') {
    const dObj = detail as Record<string, unknown>;
    if (typeof dObj.message === 'string' && dObj.message.trim()) return dObj.message.trim();
  }
  if (typeof data.error === 'string' && data.error.trim() && !/^[A-Z0-9_]+$/.test(data.error.trim())) {
    return data.error.trim();
  }

  switch (upstreamStatus) {
    case 409:
      return 'A report run for this month is already in progress. Check Report History in a moment.';
    case 404:
      return 'Requested reporting endpoint or resource was not found on the agent service.';
    case 503:
      return 'Reporting agent is not fully configured (check database, email, or service token settings).';
    case 400:
    case 422:
      return 'Invalid report request parameters.';
    default:
      return `Reporting agent returned HTTP ${upstreamStatus}.`;
  }
}

function normalizeAgentErrorResponse(
  upstreamStatus: number,
  raw: unknown
): { status: number; body: Record<string, unknown> } {
  // Never pass an agent 401/403 through to the browser as 401, which would make the SPA treat
  // the owner's JWT as expired and enter a refresh/retry loop.
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return {
      status: 502,
      body: {
        error: 'AGENT_AUTH_ERROR',
        message: 'Reporting agent authentication failed. Check that AGENT_SERVICE_TOKEN matches on both API and agent.'
      }
    };
  }

  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const message = extractAgentMessage(data, upstreamStatus);

  let errorCode: string;
  if (typeof data.error === 'string' && /^[A-Z0-9_]+$/.test(data.error.trim())) {
    errorCode = data.error.trim();
  } else if (upstreamStatus === 409) {
    errorCode = 'REPORT_JOB_LOCKED';
  } else if (upstreamStatus === 404) {
    errorCode = 'AGENT_NOT_FOUND';
  } else if (upstreamStatus === 503) {
    errorCode = 'AGENT_NOT_CONFIGURED';
  } else if (upstreamStatus === 400 || upstreamStatus === 422) {
    errorCode = 'VALIDATION_ERROR';
  } else {
    errorCode = 'AGENT_UPSTREAM_ERROR';
  }

  return {
    status: upstreamStatus,
    body: {
      ...data,
      error: errorCode,
      message
    }
  };
}

/**
 * GET /api/v1/report-jobs/report-recipients
 */
router.get('/report-recipients', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await pool.query(`SELECT value FROM settings WHERE key = 'report_recipients'`);
    const raw = result.rows[0]?.value;
    const recipients = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
    return res.json({ recipients });
  } catch (error) {
    console.error('Get report recipients error:', error instanceof Error ? error.message : error);
    return sendServerError(res, error, 'Failed to load report recipients');
  }
});

/**
 * PUT /api/v1/report-jobs/report-recipients
 */
router.put('/report-recipients', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = updateRecipientsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid recipient email list',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
    });
  }

  // Normalize lowercase and deduplicate while preserving order
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const email of parsed.data.recipients) {
    const lower = email.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(lower);
    }
  }

  try {
    const existing = await pool.query(`SELECT value FROM settings WHERE key = 'report_recipients'`);
    const beforeRecipients = Array.isArray(existing.rows[0]?.value) ? existing.rows[0].value : [];

    if (existing.rows.length === 0) {
      await pool.query(
        `INSERT INTO settings (key, value, updated_at) VALUES ('report_recipients', $1::jsonb, NOW())`,
        [JSON.stringify(normalized)]
      );
    } else {
      await pool.query(
        `UPDATE settings SET value = $1::jsonb, updated_at = NOW() WHERE key = 'report_recipients'`,
        [JSON.stringify(normalized)]
      );
    }

    await logAudit({
      userId: req.user!.id,
      action: 'REPORT_RECIPIENTS_CHANGED',
      entity: 'settings',
      entityId: 'report_recipients',
      beforeState: { recipients: beforeRecipients },
      afterState: { recipients: normalized },
      ipAddress: getClientIp(req)
    });

    return res.json({ recipients: normalized });
  } catch (error) {
    console.error('Update report recipients error:', error instanceof Error ? error.message : error);
    return sendServerError(res, error, 'Failed to update report recipients');
  }
});

/**
 * GET /api/v1/report-jobs/report-logs
 */
router.get('/report-logs', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = logsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid pagination query parameters'
    });
  }

  const { page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    const [countRes, rowsRes, failedMonthsRes, sentMonthsRes] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total FROM report_logs`),
      pool.query(
        `SELECT id,
                to_char(period_month, 'YYYY-MM') AS period_month,
                status,
                recipients,
                llm_model,
                validation_passed,
                fallback_used,
                (pdf_path_or_hash IS NOT NULL AND pdf_path_or_hash <> '') AS has_pdf,
                error,
                token_usage,
                forced,
                is_test,
                created_at,
                sent_at
         FROM report_logs
         ORDER BY created_at DESC, period_month DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      // Surface every month whose most recent non-test run failed, so sending a different month
      // never hides an earlier unresolved failure.
      pool.query(
        `SELECT id,
                to_char(period_month, 'YYYY-MM') AS period_month,
                error,
                created_at
         FROM (
           SELECT DISTINCT ON (period_month)
                  id, period_month, status, error, created_at
           FROM report_logs
           WHERE is_test = FALSE
           ORDER BY period_month DESC, created_at DESC, id DESC
         ) latest_per_month
         WHERE status = 'failed'
         ORDER BY period_month DESC`
      ),
      pool.query(
        `SELECT DISTINCT to_char(period_month, 'YYYY-MM') AS period_month
         FROM report_logs
         WHERE status = 'sent' AND is_test = FALSE
         ORDER BY period_month DESC`
      )
    ]);

    const total: number = countRes.rows[0]?.total ?? 0;
    const failedMonths = failedMonthsRes.rows.map((r) => ({
      id: r.id as string,
      periodMonth: r.period_month as string,
      error: (r.error as string | null) ?? null,
      createdAt: r.created_at
    }));
    const sentMonths = sentMonthsRes.rows.map((r) => r.period_month as string);
    const latestFailed = failedMonths[0] ?? null;

    const logs = rowsRes.rows.map((r) => ({
      id: r.id,
      periodMonth: r.period_month,
      status: r.status,
      recipients: Array.isArray(r.recipients) ? r.recipients : [],
      llmModel: r.llm_model,
      validationPassed: r.validation_passed,
      fallbackUsed: Boolean(r.fallback_used),
      hasPdf: Boolean(r.has_pdf),
      error: r.error,
      tokenUsage: r.token_usage,
      forced: Boolean(r.forced),
      isTest: Boolean(r.is_test),
      createdAt: r.created_at,
      sentAt: r.sent_at
    }));

    return res.json({
      logs,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit))
      },
      latestFailed,
      failedMonths,
      sentMonths
    });
  } catch (error) {
    console.error('List report logs error:', error instanceof Error ? error.message : error);
    return sendServerError(res, error, 'Failed to load report history');
  }
});

/**
 * GET /api/v1/report-jobs/report-logs/:id/pdf
 */
router.get('/report-logs/:id/pdf', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id || '');
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid report log ID' });
  }

  const agent = getAgentConfig();
  if (!agent) {
    return res.status(503).json({
      error: 'AGENT_NOT_CONFIGURED',
      message: 'Reporting agent service token or URL is not configured'
    });
  }

  try {
    const check = await pool.query(
      `SELECT id, to_char(period_month, 'YYYY-MM') AS period_month FROM report_logs WHERE id = $1`,
      [id]
    );
    if (check.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Report log not found' });
    }
    const periodMonth: string = check.rows[0].period_month;

    const upstream = await fetch(`${agent.baseUrl}/reports/${encodeURIComponent(id)}/pdf`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        Accept: 'application/pdf'
      },
      signal: AbortSignal.timeout(30_000)
    });

    if (upstream.status === 404) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Report PDF not found on agent' });
    }
    if (upstream.status === 401 || upstream.status === 403) {
      return res.status(502).json({
        error: 'AGENT_AUTH_ERROR',
        message: 'Reporting agent authentication failed. Check that AGENT_SERVICE_TOKEN matches on both API and agent.'
      });
    }
    if (!upstream.ok) {
      return res.status(502).json({
        error: 'AGENT_UPSTREAM_ERROR',
        message: `Agent service returned HTTP ${upstream.status} while fetching PDF`
      });
    }

    const pdfBuffer = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="monthly-report-${periodMonth}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('Stream report PDF error:', error instanceof Error ? error.message : error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    if (isTimeoutError(error)) {
      return res.status(504).json({
        error: 'AGENT_TIMEOUT',
        message: 'Timed out while downloading the report PDF from the agent. Please try again.'
      });
    }
    return res.status(502).json({ error: 'AGENT_UNREACHABLE', message: 'Could not download report PDF from agent' });
  }
});

/**
 * POST /api/v1/report-jobs/send-now
 */
router.post('/send-now', sendNowLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = sendNowSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid send-now parameters',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
    });
  }

  const agent = getAgentConfig();
  if (!agent) {
    return res.status(503).json({
      error: 'AGENT_NOT_CONFIGURED',
      message: 'Reporting agent service token or URL is not configured'
    });
  }

  try {
    const upstream = await fetch(`${agent.baseUrl}/jobs/monthly`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(parsed.data),
      signal: AbortSignal.timeout(120_000)
    });

    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    const resolvedMonth =
      (typeof data.period_month === 'string' && data.period_month) ||
      parsed.data.month ||
      'previous_completed';

    await logAudit({
      userId: req.user!.id,
      action: 'REPORT_SEND_NOW_TRIGGERED',
      entity: 'report_job',
      entityId: resolvedMonth,
      afterState: {
        reportType: 'monthly',
        month: resolvedMonth,
        force: parsed.data.force,
        upstreamStatus: upstream.status,
        outcome: typeof data.status === 'string' ? data.status : null
      },
      ipAddress: getClientIp(req)
    });

    if (!upstream.ok) {
      const normalized = normalizeAgentErrorResponse(upstream.status, data);
      return res.status(normalized.status).json(normalized.body);
    }
    return res.status(upstream.status).json(data);
  } catch (error) {
    console.error('Proxy send-now error:', error instanceof Error ? error.message : error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    if (isTimeoutError(error)) {
      return res.status(504).json({
        error: 'AGENT_TIMEOUT',
        message: 'The report is still running in the background. Check Report History in a few minutes before trying again.'
      });
    }
    return res.status(502).json({ error: 'AGENT_UNREACHABLE', message: 'Reporting agent could not be reached' });
  }
});

/**
 * POST /api/v1/report-jobs/send-test
 */
router.post('/send-test', sendTestLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = sendTestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid send-test parameters'
    });
  }

  const agent = getAgentConfig();
  if (!agent) {
    return res.status(503).json({
      error: 'AGENT_NOT_CONFIGURED',
      message: 'Reporting agent service token or URL is not configured'
    });
  }

  try {
    const userRes = await pool.query(`SELECT email FROM users WHERE id = $1`, [req.user!.id]);
    const ownerEmail = (userRes.rows[0]?.email || '').toString().trim();
    if (!ownerEmail) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Your owner account does not have an email address configured.'
      });
    }

    const upstream = await fetch(`${agent.baseUrl}/jobs/test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        ...(parsed.data.month ? { month: parsed.data.month } : {}),
        email: ownerEmail
      }),
      signal: AbortSignal.timeout(120_000)
    });

    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    const resolvedMonth =
      (typeof data.period_month === 'string' && data.period_month) ||
      parsed.data.month ||
      'previous_completed';

    await logAudit({
      userId: req.user!.id,
      action: 'REPORT_SEND_TEST_TRIGGERED',
      entity: 'report_job',
      entityId: resolvedMonth,
      afterState: {
        reportType: 'monthly',
        month: resolvedMonth,
        force: false,
        upstreamStatus: upstream.status,
        outcome: typeof data.status === 'string' ? data.status : null
      },
      ipAddress: getClientIp(req)
    });

    if (!upstream.ok) {
      const normalized = normalizeAgentErrorResponse(upstream.status, data);
      return res.status(normalized.status).json(normalized.body);
    }
    return res.status(upstream.status).json(data);
  } catch (error) {
    console.error('Proxy send-test error:', error instanceof Error ? error.message : error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    if (isTimeoutError(error)) {
      return res.status(504).json({
        error: 'AGENT_TIMEOUT',
        message: 'The test report is still running in the background. Check Report History in a few minutes before trying again.'
      });
    }
    return res.status(502).json({ error: 'AGENT_UNREACHABLE', message: 'Reporting agent could not be reached' });
  }
});

/**
 * POST /api/v1/report-jobs/expiry-alerts/send-now
 */
router.post('/expiry-alerts/send-now', expirySendNowLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = sendExpiryAlertsSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid expiry-alerts send-now parameters'
    });
  }

  const agent = getAgentConfig();
  if (!agent) {
    return res.status(503).json({
      error: 'AGENT_NOT_CONFIGURED',
      message: 'Reporting agent service token or URL is not configured'
    });
  }

  try {
    const upstream = await fetch(`${agent.baseUrl}/jobs/expiry-alerts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(parsed.data),
      signal: AbortSignal.timeout(60_000)
    });

    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    const weekKey = (typeof data.week_key === 'string' && data.week_key) || 'current_week';

    await logAudit({
      userId: req.user!.id,
      action: 'REPORT_SEND_NOW_TRIGGERED',
      entity: 'report_job',
      entityId: `expiry-alerts:${weekKey}`,
      afterState: {
        reportType: 'expiry_alerts',
        weekKey,
        force: parsed.data.force,
        upstreamStatus: upstream.status,
        outcome: typeof data.status === 'string' ? data.status : null
      },
      ipAddress: getClientIp(req)
    });

    if (!upstream.ok) {
      const normalized = normalizeAgentErrorResponse(upstream.status, data);
      return res.status(normalized.status).json(normalized.body);
    }
    return res.status(upstream.status).json(data);
  } catch (error) {
    console.error('Proxy expiry-alerts send-now error:', error instanceof Error ? error.message : error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    if (isTimeoutError(error)) {
      return res.status(504).json({
        error: 'AGENT_TIMEOUT',
        message: 'The expiry alert is still running in the background. Please wait a moment before trying again.'
      });
    }
    return res.status(502).json({ error: 'AGENT_UNREACHABLE', message: 'Reporting agent could not be reached' });
  }
});

/**
 * POST /api/v1/report-jobs/expiry-alerts/send-test
 */
router.post('/expiry-alerts/send-test', expirySendTestLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const agent = getAgentConfig();
  if (!agent) {
    return res.status(503).json({
      error: 'AGENT_NOT_CONFIGURED',
      message: 'Reporting agent service token or URL is not configured'
    });
  }

  try {
    const userRes = await pool.query(`SELECT email FROM users WHERE id = $1`, [req.user!.id]);
    const ownerEmail = (userRes.rows[0]?.email || '').toString().trim();
    if (!ownerEmail) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Your owner account does not have an email address configured.'
      });
    }

    const upstream = await fetch(`${agent.baseUrl}/jobs/expiry-alerts/test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agent.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ email: ownerEmail }),
      signal: AbortSignal.timeout(60_000)
    });

    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    const weekKey = (typeof data.week_key === 'string' && data.week_key) || 'current_week';

    await logAudit({
      userId: req.user!.id,
      action: 'REPORT_SEND_TEST_TRIGGERED',
      entity: 'report_job',
      entityId: `expiry-alerts:${weekKey}`,
      afterState: {
        reportType: 'expiry_alerts',
        weekKey,
        force: false,
        upstreamStatus: upstream.status,
        outcome: typeof data.status === 'string' ? data.status : null
      },
      ipAddress: getClientIp(req)
    });

    if (!upstream.ok) {
      const normalized = normalizeAgentErrorResponse(upstream.status, data);
      return res.status(normalized.status).json(normalized.body);
    }
    return res.status(upstream.status).json(data);
  } catch (error) {
    console.error('Proxy expiry-alerts send-test error:', error instanceof Error ? error.message : error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    if (isTimeoutError(error)) {
      return res.status(504).json({
        error: 'AGENT_TIMEOUT',
        message: 'The test expiry alert is still running in the background. Please wait a moment before trying again.'
      });
    }
    return res.status(502).json({ error: 'AGENT_UNREACHABLE', message: 'Reporting agent could not be reached' });
  }
});

export { router as reportJobsRouter };
