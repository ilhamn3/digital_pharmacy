/**
 * Shared types for Phase 2 report services.
 *
 * These are part of the contract Phase 3 (the AI agent) imports. Keep them stable:
 * add fields rather than renaming or removing them.
 */

/** Money as a string with exactly 2 decimals, e.g. "1234.50" or "-87.00". Never a JS float. */
export type Money = string;

/** Percentage as a string with exactly 2 decimals, e.g. "23.31". */
export type Percent = string;

/** Stock or sold quantity in base units, as a string with exactly 2 decimals, e.g. "12.00". */
export type Quantity = string;

/** Inclusive range of Asia/Colombo business dates, YYYY-MM-DD. */
export interface ReportPeriod {
  from: string;
  to: string;
}

export type Granularity = 'day' | 'week' | 'month';

/** Anything that can run a parameterized query: the shared Pool, or a PoolClient inside a transaction. */
export interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>;
}
