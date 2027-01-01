import { colomboToday } from './reportFormat.js';

/**
 * Calendar days from today's Asia/Colombo date to an expiry date (YYYY-MM-DD). Zero or less means
 * expired: like the server, a batch is not sold on its expiry date. Null when the date is unreadable.
 */
export function daysToExpiry(expiryDate: string, now: Date = new Date()): number | null {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(expiryDate)?.[0];
  if (!date) return null;
  const days = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${colomboToday(now)}T00:00:00Z`)) / 86_400_000;
  return Number.isFinite(days) ? Math.round(days) : null;
}
