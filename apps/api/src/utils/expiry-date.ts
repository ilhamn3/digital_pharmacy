/**
 * Expiry dates as people write them: a full date, or the month printed on the pack.
 *
 * A month means the LAST day of that month. Only formats with one possible meaning are accepted;
 * anything else (12/26, 01/12/2026, 31-12-2026) returns null and must be reported to the user.
 * Never use `Date.parse` here: it guesses, and it shifts dates by the server's time zone.
 */
const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
];

export const EXPIRY_FORMATS_HINT = 'Use YYYY-MM-DD, or a month: MM/YYYY, YYYY-MM or "Dec 2026" (stored as the last day of the month)';

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Returns YYYY-MM-DD, or null when the value is ambiguous or not a real date. */
export function parseExpiryDate(raw: string): string | null {
  const value = raw.trim();

  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (full) {
    const [year, month, day] = full.slice(1).map(Number);
    return plausible(year, month) && day >= 1 && day <= daysInMonth(year, month) ? value : null;
  }

  let year: number;
  let month: number;
  let m: RegExpExecArray | null;
  if ((m = /^(\d{1,2})[/-](\d{4})$/.exec(value))) {
    [month, year] = [Number(m[1]), Number(m[2])];
  } else if ((m = /^(\d{4})-(\d{2})$/.exec(value))) {
    [year, month] = [Number(m[1]), Number(m[2])];
  } else if ((m = /^([a-z]+) +(\d{4})$/i.exec(value))) {
    const name = m[1].toLowerCase();
    month = MONTHS.findIndex((full) => full === name || full.slice(0, 3) === name) + 1;
    year = Number(m[2]);
  } else {
    return null;
  }
  if (!plausible(year, month)) return null;
  return `${year}-${String(month).padStart(2, '0')}-${daysInMonth(year, month)}`;
}

const plausible = (year: number, month: number) => year >= 2000 && year <= 2099 && month >= 1 && month <= 12;
