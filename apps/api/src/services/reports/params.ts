import { z } from 'zod';
import { Granularity, ReportPeriod } from './types.js';

/** Longest range any report accepts, in months. */
export const MAX_RANGE_MONTHS = 24;

/** Thrown when report parameters are invalid. Routes map it to HTTP 400. */
export class ReportParamsError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid report parameters: ${issues.join('; ')}`);
    this.name = 'ReportParamsError';
    this.issues = issues;
  }
}

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  if (!DATE_FORMAT.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** First date that is NOT allowed as `to` for a given `from` (from + 24 months). */
function rangeLimit(from: string): string {
  const [y, m, d] = from.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + MAX_RANGE_MONTHS, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

export const colomboDateSchema = z
  .string()
  .regex(DATE_FORMAT, 'must be a date in YYYY-MM-DD format')
  .refine(isCalendarDate, 'must be a real calendar date');

// Zod still runs object refinements when a field failed its own checks, so the range checks
// skip invalid dates (their field errors are already reported) instead of throwing.
const bothValid = (p: { from: string; to: string }) => isCalendarDate(p.from) && isCalendarDate(p.to);

export const reportPeriodSchema = z
  .object({ from: colomboDateSchema, to: colomboDateSchema })
  .refine((p) => !bothValid(p) || p.from <= p.to, { message: '`from` must be on or before `to`', path: ['from'] })
  .refine((p) => !bothValid(p) || p.to < rangeLimit(p.from), {
    message: `range must be shorter than ${MAX_RANGE_MONTHS} months`,
    path: ['to']
  });

export const granularitySchema = z.enum(['day', 'week', 'month']);

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message));
}

/** Validates an inclusive Colombo date range. Throws ReportParamsError. */
export function parseReportPeriod(input: unknown): ReportPeriod {
  const result = reportPeriodSchema.safeParse(input);
  if (!result.success) throw new ReportParamsError(formatIssues(result.error));
  return result.data;
}

/** Validates a trend granularity. Throws ReportParamsError. */
export function parseGranularity(input: unknown): Granularity {
  const result = granularitySchema.safeParse(input);
  if (!result.success) throw new ReportParamsError(formatIssues(result.error).map((m) => `granularity: ${m}`));
  return result.data;
}
