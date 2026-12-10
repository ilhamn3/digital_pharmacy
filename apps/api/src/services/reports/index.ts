/**
 * Phase 2 report services. Phase 3 (the AI agent) imports these functions as its data tools,
 * so signatures and result shapes are a stable contract: add fields, do not rename or remove.
 *
 * All services are read-only, use parameterized SQL, and return money as 2-decimal strings.
 */
export * from './types.js';
export * from './params.js';
export * from './summary.js';
export * from './sales-trend.js';
export * from './money.js';
export * from './products.js';
export * from './stock.js';
export * from './ageing.js';
export * from './balances.js';
export * from './compare.js';
export * from './supplier-invoices.js';
