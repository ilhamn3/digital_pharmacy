const DAY_MS = 86_400_000;
const todayInColombo = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());

/**
 * YYYY-MM-DD, `days` after today's Asia/Colombo business date (negative = before).
 * Use this for anything the code compares with today, such as a batch expiry: a typed-in date
 * passes until that day comes and then fails.
 */
export function colomboDate(days = 0): string {
  return new Date(Date.parse(`${todayInColombo}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** A sellable batch's expiry, `years` x 365 days from today. */
export const expiryInYears = (years: number): string => colomboDate(years * 365);
