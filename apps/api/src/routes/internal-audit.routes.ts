import { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { requireAgentToken, requireInternalNetwork } from '../middleware/internal-auth.js';
import { getClientIp } from '../middleware/auth.js';
import { logAudit } from '../services/audit.service.js';
import { createRouter } from '../utils/async-router.js';
import { sendServerError } from '../utils/http-errors.js';

/**
 * POST /api/internal/audit  (Phase 3 Chapter 6)
 *
 * The restricted `pharmacy_agent` DB role has no access to `audit_logs`. Instead, the agent posts
 * report lifecycle audit events here using `Authorization: Bearer <AGENT_SERVICE_TOKEN>` over the
 * internal network. Only the three report lifecycle actions are accepted.
 */
const router = createRouter();

const internalAuditLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: (req) => (process.env.NODE_ENV === 'test' && !req.headers['x-enforce-rate-limit'] ? 1000 : 60),
  keyGenerator: (req) => getClientIp(req),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests. Please try again later.' }
});

router.use(requireInternalNetwork, internalAuditLimiter, requireAgentToken);

export const AGENT_AUDIT_ACTIONS = ['REPORT_GENERATED', 'REPORT_SENT', 'REPORT_SEND_FAILED'] as const;

const internalAuditBodySchema = z
  .object({
    action: z.enum(AGENT_AUDIT_ACTIONS),
    entity: z.enum(['report', 'report_log']).default('report_log'),
    entityId: z.string().trim().min(1).max(128),
    details: z.record(z.unknown()).optional()
  })
  .strict();

router.post('/', async (req: Request, res: Response) => {
  const parsed = internalAuditBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid internal audit payload',
      issues: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    });
  }

  const { action, entity, entityId, details } = parsed.data;
  try {
    await logAudit({
      userId: null,
      action,
      entity,
      entityId,
      afterState: { ...(details ?? {}), caller: 'agent-service' },
      ipAddress: getClientIp(req)
    });

    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({ recorded: true, action, entity, entityId });
  } catch (error) {
    console.error('Internal audit log failed:', error instanceof Error ? error.message : error);
    return sendServerError(res, error, 'Failed to record audit event');
  }
});

export { router as internalAuditRouter };
