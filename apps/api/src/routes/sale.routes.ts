import { Response } from 'express';
import { z } from 'zod';
import { PoolClient } from 'pg';
import Decimal from 'decimal.js';
import crypto from 'crypto';
import { pool } from '../db/pool.js';
import { authenticate } from '../middleware/auth.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAudit, logAuditWithClient } from '../services/audit.service.js';
import { getColomboDateStr, getColomboDateFormatted, getColomboTimestamp } from '../utils/date.js';
import { loadBusinessSettings } from '../services/business-settings.service.js';
import { loadSkippedBatches, sellableSql, stockNotice } from '../services/sellable-stock.service.js';
import {
  allocateBillDiscount,
  compareIds,
  lineTax,
  enteredUnitPrice,
  exactSliceAmount,
  proportionalRefund,
  toBaseQuantity
} from '../services/pricing.service.js';
import { withTransaction } from '../db/transaction.js';
import { isDatabaseUnavailable } from '../utils/db-errors.js';
import { createRouter } from '../utils/async-router.js';
import { sendDatabaseUnavailable, sendServerError } from '../utils/http-errors.js';

export const saleRouter = createRouter();

// Apply authentication to all sale routes
saleRouter.use(authenticate);

function getClientIp(req: AuthenticatedRequest): string {
  return (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';
}

/**
 * Computes deterministic canonical SHA-256 hash of a sale checkout payload
 */
export function computeSalePayloadHash(payload: any): string {
  const canonical = {
    // sellMode is only part of the hash when sent, so pre-8c payloads (no sellMode) keep their hash.
    items: (payload.items || []).map((i: any) => ({
      productId: i.productId,
      quantity: new Decimal(i.quantity).toFixed(2),
      discountAmount: new Decimal(i.discountAmount || 0).toFixed(2),
      ...(i.sellMode === 'loose' || i.sellMode === 'pack' ? { sellMode: i.sellMode } : {})
    })).sort((a: any, b: any) =>
      a.productId.localeCompare(b.productId) || String(a.sellMode || '').localeCompare(String(b.sellMode || ''))
    ),
    billDiscount: new Decimal(payload.billDiscount || 0).toFixed(2),
    payments: (payload.payments || []).map((p: any) => ({
      type: p.type,
      amount: new Decimal(p.amount).toFixed(2),
      referenceNo: p.referenceNo || null
    })).sort((a: any, b: any) => a.type.localeCompare(b.type)),
    tenderedAmount: new Decimal(payload.tenderedAmount || 0).toFixed(2),
    doctorName: payload.doctorName ? payload.doctorName.trim() : null,
    patientName: payload.patientName ? payload.patientName.trim() : null
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

// ============================================================================
// Input Validation Schemas
// ============================================================================

const checkoutItemSchema = z.object({
  productId: z.string().uuid(),
  /**
   * In the entered unit: packs for sellMode 'pack', base units (tablets) for 'loose'.
   * When sellMode is omitted (API clients written before Step 8c) the quantity is in base units at
   * MRP per base unit, exactly as before; the line is stored as a pack of 1. The POS always sends it.
   */
  quantity: z.number().positive('Quantity must be strictly greater than zero'),
  discountAmount: z.number().min(0, 'Discount amount cannot be negative').default(0),
  sellMode: z.enum(['pack', 'loose']).optional()
});

/** Pack size used for a checkout line: 1 for legacy lines (no sellMode), else the product's. */
function linePackSize(sellMode: 'pack' | 'loose' | undefined, productPackSize: number): number {
  return sellMode === undefined ? 1 : productPackSize;
}

const checkoutPaymentSchema = z.object({
  type: z.enum(['cash', 'card', 'bank_transfer', 'cheque']),
  amount: z.number().positive('Payment amount must be greater than zero'),
  referenceNo: z.string().max(100).optional().nullable()
});

const checkoutSchema = z.object({
  idempotencyKey: z.string({ required_error: 'Idempotency key is required' }).uuid('Invalid idempotency key format'),
  customerId: z.string().uuid().optional().nullable(),
  items: z.array(checkoutItemSchema).min(1, 'Sale must contain at least one item'),
  billDiscount: z.number().min(0, 'Bill discount cannot be negative').default(0),
  payments: z.array(checkoutPaymentSchema).default([]),
  tenderedAmount: z.number().min(0, 'Tendered amount cannot be negative'),
  doctorName: z.string().max(100).optional().nullable(),
  patientName: z.string().max(100).optional().nullable(),
  notes: z.string().optional().nullable()
});

const voidSaleSchema = z.object({
  reason: z.string().min(3, 'Void reason must be at least 3 characters')
});

// ============================================================================
// Helper: Format Sale DTO with Strict Cashier Masking
// ============================================================================

interface SaleRow {
  id: string;
  bill_no: string;
  customer_id: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  has_rx_items: boolean;
  subtotal: string;
  discount_amount: string;
  discount_percent: string;
  tax_amount: string;
  tax_rate?: string;
  tax_inclusive?: boolean;
  total_amount: string;
  paid_amount: string;
  tendered_amount: string;
  change_amount: string;
  balance_due: string;
  payment_status: string;
  status: string;
  doctor_name: string | null;
  patient_name: string | null;
  notes: string | null;
  cashier_id: string;
  cashier_username?: string;
  void_reason?: string | null;
  voided_by?: string | null;
  voided_at?: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  idempotency_key: string;
  idempotency_hash?: string | null;
}

interface SaleItemRow {
  id: string;
  sale_id: string;
  product_id: string;
  product_name: string;
  generic_name?: string;
  batch_id: string;
  batch_no: string;
  expiry_date: string | Date;
  quantity: string;
  unit_cost_price?: string;
  unit_selling_price: string;
  discount_amount: string;
  line_total: string;
  sell_mode?: string;
  pack_size_snapshot?: number;
  entered_quantity?: string | null;
  line_no?: number | null;
  tax_amount?: string;
  is_taxable?: boolean;
  gross_amount?: string | null;
  entered_unit_price?: string | null;
  unit?: string;
}

interface PaymentRow {
  id: string;
  payment_type: string;
  amount: string;
  reference_no: string | null;
  created_at: string | Date;
}

function formatSaleDto(
  sale: SaleRow,
  items: SaleItemRow[],
  payments: PaymentRow[],
  userRole: string
) {
  const isCashier = userRole === 'cashier';

  const formattedItems = items.map((item) => {
    const baseItem: any = {
      id: item.id,
      productId: item.product_id,
      productName: item.product_name,
      genericName: item.generic_name || null,
      batchId: item.batch_id,
      batchNo: item.batch_no,
      expiryDate: typeof item.expiry_date === 'string' ? item.expiry_date : new Date(item.expiry_date).toISOString().split('T')[0],
      quantity: new Decimal(item.quantity).toNumber(),
      unitSellingPrice: new Decimal(item.unit_selling_price).toNumber(),
      discountAmount: new Decimal(item.discount_amount).toNumber(),
      lineTotal: new Decimal(item.line_total).toNumber(),
      // Step 8c: how the line was sold. quantity above is always in base units.
      sellMode: item.sell_mode || 'pack',
      packSize: item.pack_size_snapshot || 1,
      enteredQuantity:
        item.entered_quantity !== null && item.entered_quantity !== undefined
          ? new Decimal(item.entered_quantity).toNumber()
          : new Decimal(item.quantity).dividedBy(item.pack_size_snapshot || 1).toNumber(),
      lineNo: item.line_no ?? null,
      unit: item.unit || null,
      taxAmount: new Decimal(item.tax_amount || 0).toNumber(),
      isTaxable: item.is_taxable !== false,
      // Step 8c: the price per entered unit (pack price or loose price) and the exact gross.
      // Lines sold before pack prices: the per-unit price x pack size, the gross from qty x price.
      enteredUnitPrice:
        item.entered_unit_price !== null && item.entered_unit_price !== undefined
          ? new Decimal(item.entered_unit_price).toNumber()
          : new Decimal(item.unit_selling_price)
              .times(item.sell_mode === 'pack' ? item.pack_size_snapshot || 1 : 1)
              .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
              .toNumber(),
      grossAmount:
        item.gross_amount !== null && item.gross_amount !== undefined
          ? new Decimal(item.gross_amount).toNumber()
          : new Decimal(item.quantity).times(item.unit_selling_price).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
    };

    // Strict cashier data isolation: Never expose cost prices to cashiers
    if (!isCashier && item.unit_cost_price !== undefined) {
      baseItem.unitCostPrice = new Decimal(item.unit_cost_price).toNumber();
    }

    return baseItem;
  });

  const formattedPayments = payments.map((p) => ({
    id: p.id,
    type: p.payment_type,
    amount: new Decimal(p.amount).toNumber(),
    referenceNo: p.reference_no,
    createdAt: typeof p.created_at === 'string' ? p.created_at : new Date(p.created_at).toISOString()
  }));

  const totalItemDiscount = formattedItems.reduce(
    (sum: Decimal, i: any) => sum.plus(new Decimal(i.discountAmount)),
    new Decimal(0)
  );
  const totalDiscount = new Decimal(sale.discount_amount).plus(totalItemDiscount);
  const grossSubtotal = new Decimal(sale.subtotal).plus(totalItemDiscount);
  const discountPercent = grossSubtotal.gt(0)
    ? totalDiscount.times(100).dividedBy(grossSubtotal).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
    : 0;

  const dto: any = {
    id: sale.id,
    billNo: sale.bill_no,
    idempotencyKey: sale.idempotency_key,
    idempotencyHash: sale.idempotency_hash || null,
    customerId: sale.customer_id,
    customerName: sale.customer_name || null,
    customerPhone: sale.customer_phone || null,
    hasRxItems: sale.has_rx_items,
    subtotal: grossSubtotal.toNumber(),
    discountAmount: totalDiscount.toNumber(),
    discountPercent,
    taxAmount: new Decimal(sale.tax_amount).toNumber(),
    taxRate: new Decimal(sale.tax_rate ?? 0).toNumber(),
    taxInclusive: sale.tax_inclusive === true,
    totalAmount: new Decimal(sale.total_amount).toNumber(),
    paidAmount: new Decimal(sale.paid_amount).toNumber(),
    tenderedAmount: new Decimal(sale.tendered_amount).toNumber(),
    changeAmount: new Decimal(sale.change_amount).toNumber(),
    balanceDue: new Decimal(sale.balance_due).toNumber(),
    paymentStatus: sale.payment_status,
    status: sale.status,
    doctorName: sale.doctor_name,
    patientName: sale.patient_name,
    notes: sale.notes,
    cashierId: sale.cashier_id,
    cashierUsername: sale.cashier_username || null,
    createdAt: typeof sale.created_at === 'string' ? sale.created_at : new Date(sale.created_at).toISOString(),
    updatedAt: typeof sale.updated_at === 'string' ? sale.updated_at : new Date(sale.updated_at).toISOString(),
    items: formattedItems,
    payments: formattedPayments
  };

  if (sale.status === 'voided') {
    dto.voidReason = sale.void_reason;
    dto.voidedBy = sale.voided_by;
    dto.voidedAt = sale.voided_at ? (typeof sale.voided_at === 'string' ? sale.voided_at : new Date(sale.voided_at).toISOString()) : null;
  }

  return dto;
}

/**
 * Fetch full sale by ID or idempotency key and return formatted DTO
 */
async function fetchSaleDto(
  clientOrPool: PoolClient | typeof pool,
  lookup: { id?: string; idempotencyKey?: string; cashierId?: string },
  userRole: string
) {
  let saleQuery = `
    SELECT 
      s.*,
      c.name as customer_name,
      c.phone as customer_phone,
      u.username as cashier_username
    FROM sales s
    LEFT JOIN customers c ON s.customer_id = c.id
    LEFT JOIN users u ON s.cashier_id = u.id
    WHERE `;

  const params: any[] = [];
  if (lookup.id) {
    saleQuery += `s.id = $1`;
    params.push(lookup.id);
  } else if (lookup.idempotencyKey && lookup.cashierId) {
    saleQuery += `s.cashier_id = $1 AND s.idempotency_key = $2`;
    params.push(lookup.cashierId, lookup.idempotencyKey);
  } else {
    saleQuery += `s.idempotency_key = $1`;
    params.push(lookup.idempotencyKey);
  }

  const saleRes = await clientOrPool.query(saleQuery, params);
  if (saleRes.rows.length === 0) return null;
  const sale = saleRes.rows[0];

  const itemsRes = await clientOrPool.query(
    `SELECT 
       si.*,
       p.name as product_name,
       p.generic_name,
       p.unit,
       b.batch_no,
       b.expiry_date::text AS expiry_date
     FROM sale_items si
     JOIN products p ON si.product_id = p.id
     JOIN batches b ON si.batch_id = b.id
     WHERE si.sale_id = $1
     ORDER BY si.line_no ASC NULLS LAST, si.created_at ASC, si.id ASC`,
    [sale.id]
  );

  const paymentsRes = await clientOrPool.query(
    `SELECT id, payment_type, amount, reference_no, created_at
     FROM payments
     WHERE sale_id = $1
     ORDER BY created_at ASC`,
    [sale.id]
  );

  return formatSaleDto(sale, itemsRes.rows, paymentsRes.rows, userRole);
}

const trimQty = (d: Decimal) => (d.isInteger() ? d.toFixed(0) : d.toDecimalPlaces(4).toString());

/**
 * Receipt line label for one cart line: "3 loose", "1 pack", "2 packs", or the plain quantity for
 * products without packs (pack size 1) and for lines sold before Step 8c.
 */
export function receiptQuantityLabel(sellMode: string, packSize: number, baseQuantity: Decimal): string {
  if (sellMode === 'loose') return `${trimQty(baseQuantity)} loose`;
  if (packSize > 1) {
    const packs = baseQuantity.dividedBy(packSize);
    if (packs.isInteger()) return `${trimQty(packs)} ${packs.equals(1) ? 'pack' : 'packs'}`;
    return `${trimQty(baseQuantity)} units`;
  }
  return trimQty(baseQuantity);
}

/** Groups the FEFO slices of each cart line (line_no) for printing. */
function groupReceiptLines(items: any[]) {
  const groups: { key: string; productName: string; items: any[]; label: string }[] = [];
  const byKey = new Map<string, (typeof groups)[number]>();
  for (const item of items) {
    const key = item.lineNo ? `line-${item.lineNo}` : `item-${item.id}`;
    let group = byKey.get(key);
    if (!group) {
      group = { key, productName: item.productName, items: [], label: '' };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  for (const g of groups) {
    const base = g.items.reduce((sum: Decimal, i: any) => sum.plus(new Decimal(i.quantity)), new Decimal(0));
    g.label = receiptQuantityLabel(g.items[0].sellMode, g.items[0].packSize, base);
  }
  return groups;
}

function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if ((line + ' ' + word).trim().length > width) {
        if (line) out.push(line);
        line = word.substring(0, width);
      } else {
        line = (line + ' ' + word).trim();
      }
    }
    if (line) out.push(line);
  }
  return out;
}

// ============================================================================
// Checkout computation (shared by POST /sales and POST /sales/quote)
// ============================================================================

type CheckoutItemInput = z.infer<typeof checkoutItemSchema>;

interface SliceAllocation {
  /** Pre-generated sale_items.id: the bill-discount and VAT allocation follow this id order. */
  id: string;
  lineNo: number;
  productId: string;
  productName: string;
  unit: string;
  batchId: string;
  batchNo: string;
  expiryDate: string;
  unitCostPrice: string;
  /** Per base unit, 4 dp, informational (= grossAmount / quantity). */
  unitSellingPrice: Decimal;
  /** Price per entered unit: the pack price or the loose unit price. */
  enteredUnitPrice: Decimal;
  /** Exact gross of this slice (line gross rounded once, shared over the slices). */
  grossAmount: Decimal;
  /** Base units. */
  quantity: Decimal;
  enteredQuantity: Decimal;
  sellMode: 'pack' | 'loose';
  packSize: number;
  isTaxable: boolean;
  discountAmount: Decimal;
  lineTotal: Decimal;
  billDiscountShare: Decimal;
  taxAmount: Decimal;
}

interface CheckoutComputation {
  slices: SliceAllocation[];
  hasRxItems: boolean;
  grossSubtotal: Decimal;
  totalItemDiscounts: Decimal;
  lineTotalsSum: Decimal;
  billDiscount: Decimal;
  discountPercent: Decimal;
  taxRate: Decimal;
  taxInclusive: boolean;
  taxAmount: Decimal;
  grandTotal: Decimal;
}

type CheckoutResult = { ok: true; value: CheckoutComputation } | { ok: false; status: number; body: Record<string, unknown> };

const fail = (status: number, body: Record<string, unknown>): CheckoutResult => ({ ok: false, status, body });

/**
 * Prices, FEFO allocation, discounts and VAT for a cart. With `lock` the products are locked
 * FOR SHARE and the batches FOR UPDATE (checkout); without it nothing is locked (quote).
 * Stock is allocated FEFO in base units: pack lines take quantity x pack_size base units.
 */
async function computeCheckout(
  client: PoolClient,
  input: { items: CheckoutItemInput[]; billDiscount: number; doctorName?: string | null; patientName?: string | null },
  userRole: string,
  lock: boolean
): Promise<CheckoutResult> {
  const { items, billDiscount, doctorName, patientName } = input;

  const settingsRes = await client.query(
    `SELECT key, value FROM settings WHERE key IN ('role_discount_limits', 'rx_settings')`
  );
  const settingsMap = new Map<string, any>(settingsRes.rows.map((r) => [r.key, r.value]));
  const roleLimits = settingsMap.get('role_discount_limits') || { cashier: 5.0, pharmacist: 15.0, owner: 100.0 };
  const rxSettings = settingsMap.get('rx_settings') || { rx_requires_pharmacist: true };
  const business = await loadBusinessSettings(client);

  // Deterministic product order (UUID) for locking, to avoid cross-transaction deadlocks
  const uniqueProductIds = Array.from(new Set(items.map((i) => i.productId))).sort();
  const prodRes = await client.query(
    `SELECT id, name, unit, pack_size, loose_price::text, is_taxable, is_rx_required, allow_fractional_qty, is_active
     FROM products
     WHERE id = ANY($1)
     ${lock ? 'FOR SHARE' : ''}`,
    [uniqueProductIds]
  );
  const productMap = new Map<string, any>(prodRes.rows.map((p) => [p.id, p]));

  let hasRxItems = false;
  for (const item of items) {
    const prod = productMap.get(item.productId);
    if (!prod) {
      return fail(400, { error: 'PRODUCT_NOT_FOUND', message: `Product with ID '${item.productId}' does not exist.` });
    }
    if (!prod.is_active) {
      return fail(400, { error: 'PRODUCT_INACTIVE', message: `Product '${prod.name}' is deactivated and cannot be sold.` });
    }
    const packSize = Number(prod.pack_size) || 1;
    if (item.sellMode === 'loose' && packSize <= 1) {
      return fail(400, {
        error: 'LOOSE_NOT_AVAILABLE',
        message: `Product '${prod.name}' has a pack size of 1 and cannot be sold loose.`
      });
    }
    if (!prod.allow_fractional_qty && !Number.isInteger(item.quantity)) {
      return fail(400, {
        error: 'FRACTIONAL_QUANTITY_NOT_ALLOWED',
        message: `Product '${prod.name}' does not allow fractional quantities. Integer quantity required.`
      });
    }
    if (item.sellMode === 'pack' && packSize > 1 && !Number.isInteger(item.quantity)) {
      // Only an explicit 'pack' line counts whole packs; legacy lines are in base units.
      return fail(400, {
        error: 'FRACTIONAL_PACK_NOT_ALLOWED',
        message: `Sell whole packs of '${prod.name}', or switch the line to loose units.`
      });
    }
    if (prod.is_rx_required) hasRxItems = true;
  }

  if (hasRxItems) {
    if (!doctorName || doctorName.trim() === '' || !patientName || patientName.trim() === '') {
      return fail(400, { error: 'RX_DETAILS_REQUIRED', message: 'Prescription items require valid doctorName and patientName.' });
    }
    const rxRequiresPharmacist = rxSettings.rx_requires_pharmacist !== false;
    if (rxRequiresPharmacist && userRole === 'cashier') {
      return fail(403, {
        error: 'RX_DISPENSING_RESTRICTED',
        message:
          'Cashiers are not permitted to dispense prescription-only medications. Pharmacist or owner approval required.'
      });
    }
  }

  const slices: SliceAllocation[] = [];
  let grossSubtotal = new Decimal(0);
  let totalItemDiscounts = new Decimal(0);

  for (const productId of uniqueProductIds) {
    const prod = productMap.get(productId);
    const packSize = Number(prod.pack_size) || 1;
    const lines = items
      .map((item, index) => ({ item, lineNo: index + 1 }))
      .filter((l) => l.item.productId === productId);
    const totalBaseQty = lines.reduce(
      (sum, l) =>
        sum.plus(toBaseQuantity(l.item.quantity, l.item.sellMode ?? 'pack', linePackSize(l.item.sellMode, packSize))),
      new Decimal(0)
    );

    const batchRes = await client.query(
      `SELECT id, batch_no, expiry_date::text, cost_price::text, mrp::text, pack_price::text, pack_size,
              current_quantity::text
       FROM batches b
       WHERE b.product_id = $1 AND ${sellableSql('b')}
       ORDER BY b.expiry_date ASC, b.id ASC
       ${lock ? 'FOR UPDATE' : ''}`,
      [productId]
    );
    const available = batchRes.rows.reduce((sum, b) => sum.plus(new Decimal(b.current_quantity)), new Decimal(0));
    if (available.lt(totalBaseQty)) {
      const skipped = (await loadSkippedBatches(client, [productId])).get(productId) ?? [];
      const shortage = `Insufficient sellable stock for '${prod.name}'. Requested ${totalBaseQty.toFixed(2)}, but only ${available.toFixed(2)} can be sold.`;
      const sellable = batchRes.rows.map((b) => ({ batchNo: b.batch_no, expiryDate: b.expiry_date }));
      const notice = stockNotice(prod.name, skipped, sellable);
      return fail(400, {
        error: 'INSUFFICIENT_STOCK',
        // Nothing sellable left: say which batches are on the shelf and why they are refused.
        message: !notice ? shortage : sellable.length === 0 ? notice : `${shortage} ${notice}`,
        skippedBatches: skipped,
        productId,
        productName: prod.name,
        requestedQuantity: totalBaseQty.toNumber(),
        availableQuantity: available.toNumber()
      });
    }

    // Remaining stock per batch, shared by all lines of this product (FEFO, base units)
    const remaining = batchRes.rows.map((b) => ({ batch: b, left: new Decimal(b.current_quantity) }));

    for (const { item, lineNo } of lines) {
      const mode: 'pack' | 'loose' = item.sellMode ?? 'pack';
      const lps = linePackSize(item.sellMode, packSize);
      const lineBaseQty = toBaseQuantity(item.quantity, mode, lps);
      const lineDiscount = new Decimal(item.discountAmount);
      let toAllocate = lineBaseQty;
      let lineGross = new Decimal(0);

      // 1. FEFO slices of this line, each priced per ENTERED unit from its batch. A pack is priced
      //    from batches.pack_price (the price entered for the pack), never from the 2-dp MRP per unit.
      const pieces: { slot: (typeof remaining)[number]; sliceQty: Decimal; unitPrice: Decimal; exact: Decimal }[] = [];
      for (const slot of remaining) {
        if (toAllocate.lte(0)) break;
        if (slot.left.lte(0)) continue;
        const sliceQty = Decimal.min(toAllocate, slot.left);
        const unitPrice = enteredUnitPrice({
          sellMode: mode,
          batch: { mrp: slot.batch.mrp, packPrice: slot.batch.pack_price, packSize: slot.batch.pack_size },
          packSize: lps,
          step: business.looseStep,
          looseOverride: prod.loose_price
        });
        pieces.push({ slot, sliceQty, unitPrice, exact: exactSliceAmount(sliceQty, mode, unitPrice, lps) });
        slot.left = slot.left.minus(sliceQty);
        toAllocate = toAllocate.minus(sliceQty);
      }

      // 2. The line's gross is rounded ONCE (2 packs of 25.00 = 50.00, 3 loose at 2.50 = 7.50), then
      //    shared over the slices: each slice rounded, the last slice takes the remainder.
      const exactLineGross = pieces.reduce((sum, p) => sum.plus(p.exact), new Decimal(0));
      const roundedLineGross = exactLineGross.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      let grossAssigned = new Decimal(0);

      for (let pi = 0; pi < pieces.length; pi++) {
        const { slot, sliceQty, unitPrice } = pieces[pi];
        const isLastPiece = pi === pieces.length - 1;
        const sliceGross = isLastPiece
          ? roundedLineGross.minus(grossAssigned)
          : pieces[pi].exact.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        grossAssigned = grossAssigned.plus(sliceGross);
        // Proportional line discount per FEFO slice (same rule as before 8c)
        const sliceDiscount = lineBaseQty.gt(0)
          ? lineDiscount.times(sliceQty.dividedBy(lineBaseQty)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          : new Decimal(0);
        const sliceTotal = sliceGross.minus(sliceDiscount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        if (sliceGross.lt(0)) {
          return fail(400, { error: 'INVALID_ITEM', message: `Could not price '${prod.name}'.` });
        }
        if (sliceTotal.lt(0)) {
          return fail(400, {
            error: 'ITEM_DISCOUNT_EXCEEDS_LINE',
            message: `Discount on '${prod.name}' is larger than the line amount.`
          });
        }

        slices.push({
          id: crypto.randomUUID(),
          lineNo,
          productId,
          productName: prod.name,
          unit: prod.unit,
          batchId: slot.batch.id,
          batchNo: slot.batch.batch_no,
          expiryDate: slot.batch.expiry_date,
          unitCostPrice: slot.batch.cost_price,
          // Informational price per base unit (4 dp); the exact amounts are gross/enteredUnitPrice.
          unitSellingPrice: sliceGross.dividedBy(sliceQty).toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
          enteredUnitPrice: unitPrice,
          grossAmount: sliceGross,
          quantity: sliceQty,
          enteredQuantity: mode === 'pack' ? sliceQty.dividedBy(lps).toDecimalPlaces(4, Decimal.ROUND_HALF_UP) : sliceQty,
          sellMode: mode,
          packSize: lps,
          isTaxable: prod.is_taxable !== false,
          discountAmount: sliceDiscount,
          lineTotal: sliceTotal,
          billDiscountShare: new Decimal(0),
          taxAmount: new Decimal(0)
        });

        lineGross = lineGross.plus(sliceGross);
        totalItemDiscounts = totalItemDiscounts.plus(sliceDiscount);
      }
      grossSubtotal = grossSubtotal.plus(lineGross);
    }
  }

  const billDiscountDec = new Decimal(billDiscount);
  const totalDiscount = totalItemDiscounts.plus(billDiscountDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const discountPercent = grossSubtotal.gt(0)
    ? totalDiscount.times(100).dividedBy(grossSubtotal).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    : new Decimal(0);
  const allowedRoleLimit = new Decimal(typeof roleLimits[userRole] === 'number' ? roleLimits[userRole] : 0.0);
  if (discountPercent.gt(allowedRoleLimit)) {
    return fail(403, {
      error: 'DISCOUNT_LIMIT_EXCEEDED',
      message: `Combined discount of ${discountPercent.toFixed(2)}% exceeds the maximum allowed limit of ${allowedRoleLimit.toFixed(2)}% for role '${userRole}'. Owner override required.`,
      requestedDiscountPercent: discountPercent.toNumber(),
      allowedLimit: allowedRoleLimit.toNumber()
    });
  }

  const lineTotalsSum = slices.reduce((sum, s) => sum.plus(s.lineTotal), new Decimal(0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (billDiscountDec.gt(lineTotalsSum)) {
    return fail(400, {
      error: 'BILL_DISCOUNT_EXCEEDS_SUBTOTAL',
      message: `Bill discount (Rs. ${billDiscountDec.toFixed(2)}) cannot exceed the bill subtotal (Rs. ${lineTotalsSum.toFixed(2)}).`
    });
  }

  // VAT per line on (line_total - bill-discount share), same allocation rule as returns and reports
  const shares = allocateBillDiscount(slices, lineTotalsSum, billDiscountDec);
  let taxAmount = new Decimal(0);
  for (const s of slices) {
    s.billDiscountShare = shares.get(s.id) ?? new Decimal(0);
    s.taxAmount = lineTax(s.lineTotal.minus(s.billDiscountShare), business.taxRate, business.pricesIncludeTax, s.isTaxable);
    taxAmount = taxAmount.plus(s.taxAmount);
  }
  const grandTotal = lineTotalsSum
    .minus(billDiscountDec)
    .plus(business.pricesIncludeTax ? 0 : taxAmount)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return {
    ok: true,
    value: {
      slices,
      hasRxItems,
      grossSubtotal,
      totalItemDiscounts,
      lineTotalsSum,
      billDiscount: billDiscountDec,
      discountPercent,
      taxRate: business.taxRate,
      taxInclusive: business.pricesIncludeTax,
      taxAmount,
      grandTotal
    }
  };
}

// ============================================================================
// POST /api/v1/sales/quote: authoritative totals for the cart (no writes, no locks)
// ============================================================================

const quoteSchema = z.object({
  items: z.array(checkoutItemSchema).min(1, 'Sale must contain at least one item'),
  billDiscount: z.number().min(0, 'Bill discount cannot be negative').default(0),
  doctorName: z.string().max(100).optional().nullable(),
  patientName: z.string().max(100).optional().nullable()
});

/** One entry per batch, in FEFO order (several lines can take from the same batch). */
const uniqueBatches = (slices: SliceAllocation[]) =>
  [...new Map(slices.map((s) => [s.batchId, { batchNo: s.batchNo, expiryDate: s.expiryDate }])).values()].sort((a, b) =>
    a.expiryDate < b.expiryDate ? -1 : a.expiryDate > b.expiryDate ? 1 : 0
  );

saleRouter.post('/quote', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = quoteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.format() });
  }
  try {
    return await withTransaction(async (client) => {
      const result = await computeCheckout(client, parsed.data, req.user!.role, false);
      await client.query('ROLLBACK');
      if (!result.ok) return res.status(result.status).json(result.body);
      const q = result.value;
      const skipped = await loadSkippedBatches(client, [...new Set(q.slices.map((s) => s.productId))]);
      const stockNotices = [...skipped].map(([productId, batches]) => {
        const used = q.slices.filter((s) => s.productId === productId);
        return { productId, message: stockNotice(used[0].productName, batches, uniqueBatches(used)), skippedBatches: batches };
      });
      const lines = new Map<number, any>();
      for (const s of q.slices) {
        const line = lines.get(s.lineNo) ?? {
          lineNo: s.lineNo,
          productId: s.productId,
          sellMode: s.sellMode,
          packSize: s.packSize,
          quantity: parsed.data.items[s.lineNo - 1].quantity,
          baseQuantity: new Decimal(0),
          lineTotal: new Decimal(0),
          taxAmount: new Decimal(0)
        };
        line.baseQuantity = line.baseQuantity.plus(s.quantity);
        line.lineTotal = line.lineTotal.plus(s.lineTotal);
        line.taxAmount = line.taxAmount.plus(s.taxAmount);
        lines.set(s.lineNo, line);
      }
      return res.json({
        quote: {
          grossSubtotal: q.grossSubtotal.toFixed(2),
          itemDiscounts: q.totalItemDiscounts.toFixed(2),
          subtotal: q.lineTotalsSum.toFixed(2),
          billDiscount: q.billDiscount.toFixed(2),
          discountPercent: q.discountPercent.toFixed(2),
          taxRate: q.taxRate.toFixed(2),
          taxInclusive: q.taxInclusive,
          taxAmount: q.taxAmount.toFixed(2),
          totalAmount: q.grandTotal.toFixed(2),
          lines: [...lines.values()]
            .sort((a, b) => a.lineNo - b.lineNo)
            .map((l) => ({
              ...l,
              baseQuantity: l.baseQuantity.toFixed(2),
              lineTotal: l.lineTotal.toFixed(2),
              taxAmount: l.taxAmount.toFixed(2)
            })),
          /** Batches FEFO passed over (expired, or under the minimum shelf life) and what is used instead. */
          stockNotices
        }
      });
    }, { readOnly: true });
  } catch (error: any) {
    console.error('Sale quote error:', error);
    return sendServerError(res, error, 'Failed to price the cart');
  }
});

// ============================================================================
// POST /api/v1/sales: Sales Checkout Engine
// ============================================================================

saleRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const userId = req.user!.id;
  const userRole = req.user!.role;

  const parseResult = checkoutSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const {
    idempotencyKey,
    customerId,
    items,
    billDiscount,
    payments,
    tenderedAmount,
    doctorName,
    patientName,
    notes
  } = parseResult.data;

  // Compute canonical SHA-256 hash of payload
  const payloadHash = computeSalePayloadHash(req.body);

  // 1. Fast idempotency check before opening transaction (per-user scope)
  const existingSale = await fetchSaleDto(pool, { idempotencyKey, cashierId: userId }, userRole);
  if (existingSale) {
    if (existingSale.idempotencyHash && existingSale.idempotencyHash !== payloadHash) {
      return res.status(409).json({
        error: 'IDEMPOTENCY_CONFLICT',
        message: 'Idempotency key has already been used with a different request payload.'
      });
    }
    return res.status(200).json({
      message: 'Sale already processed (idempotent response)',
      sale: existingSale
    });
  }

  // 2. Retry loop for deadlocks (40P01) or serialization failures (40001)
  const maxRetries = 3;
  let attempt = 0;

  while (attempt < maxRetries) {
    attempt++;
    try {
      return await withTransaction(async (client) => {
        // Re-check idempotency inside transaction
        const inTxExisting = await fetchSaleDto(client, { idempotencyKey, cashierId: userId }, userRole);
        if (inTxExisting) {
          if (inTxExisting.idempotencyHash && inTxExisting.idempotencyHash !== payloadHash) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              error: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency key has already been used with a different request payload.'
            });
          }
          await client.query('ROLLBACK');
          return res.status(200).json({
            message: 'Sale already processed (idempotent response)',
            sale: inTxExisting
          });
        }

        // Shared advisory lock on Colombo business date so day-end close cannot race an in-flight sale
        const todayColombo = getColomboDateFormatted(new Date());
        await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${todayColombo}`]);
        const dayCloseCheck = await client.query(
          `SELECT status FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`,
          [todayColombo]
        );
        if (dayCloseCheck.rows.length > 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'DAY_CLOSED',
            message: `Cannot record sale: Business date ${todayColombo} has already been closed.`
          });
        }

        const computed = await computeCheckout(client, { items, billDiscount, doctorName, patientName }, userRole, true);
        if (!computed.ok) {
          await client.query('ROLLBACK');
          return res.status(computed.status).json(computed.body);
        }
        const {
          slices: allocatedSlices,
          hasRxItems,
          lineTotalsSum,
          billDiscount: billDiscountDec,
          discountPercent,
          taxRate: saleTaxRate,
          taxInclusive,
          taxAmount,
          grandTotal
        } = computed.value;

        // Payment and change reconciliation using Decimal
        const totalPaidApplied = payments.reduce(
          (sum, p) => sum.plus(new Decimal(p.amount)),
          new Decimal(0)
        ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

        if (totalPaidApplied.gt(grandTotal)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'PAYMENT_EXCEEDS_TOTAL',
            message: `Paid amount applied to the bill (Rs. ${totalPaidApplied.toFixed(2)}) cannot exceed total bill amount (Rs. ${grandTotal.toFixed(2)}). Tendered amount should absorb extra cash.`
          });
        }

        const tenderedDec = new Decimal(tenderedAmount);
        if (tenderedDec.lt(totalPaidApplied)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'TENDERED_LESS_THAN_PAID',
            message: `Tendered amount (Rs. ${tenderedDec.toFixed(2)}) must be greater than or equal to paid amount applied to the bill (Rs. ${totalPaidApplied.toFixed(2)}).`
          });
        }

        // Card Over-Tender Enforcement:
        // Non-cash payments cannot be over-tendered
        const hasNonCashPayment = payments.some((p) => p.type !== 'cash');
        const hasCashPayment = payments.some((p) => p.type === 'cash');
        if (hasNonCashPayment && !hasCashPayment && tenderedDec.gt(totalPaidApplied)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'CARD_OVER_TENDER_REJECTED',
            message: 'Over-tendering is not permitted for card or non-cash payments. Tendered amount must equal paid amount.'
          });
        }

        const changeAmount = tenderedDec.minus(totalPaidApplied).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        const balanceDue = grandTotal.minus(totalPaidApplied).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

        let paymentStatus = 'paid';
        if (balanceDue.gt(0)) {
          paymentStatus = totalPaidApplied.gt(0) ? 'partial' : 'credit';
        }

        // Credit Customer Validation & Ledger
        let customerName: string | null = null;
        let customerPhone: string | null = null;

        if (balanceDue.gt(0)) {
          if (!customerId) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              error: 'CUSTOMER_REQUIRED_FOR_CREDIT',
              message: 'A registered customer is required for credit or partial sales with an outstanding balance. Walk-in credit sales are prohibited.'
            });
          }

          const custRes = await client.query(
            `SELECT id, name, phone, credit_limit::text, credit_balance::text, is_active
             FROM customers
             WHERE id = $1
             FOR UPDATE`,
            [customerId]
          );

          if (custRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              error: 'CUSTOMER_NOT_FOUND',
              message: 'Specified customer does not exist.'
            });
          }

          const customer = custRes.rows[0];
          if (!customer.is_active) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              error: 'CUSTOMER_INACTIVE',
              message: `Customer '${customer.name}' is deactivated and cannot receive credit.`
            });
          }

          customerName = customer.name;
          customerPhone = customer.phone;

          const currentCreditBal = new Decimal(customer.credit_balance);
          const creditLimit = new Decimal(customer.credit_limit);
          const newCreditBal = currentCreditBal.plus(balanceDue).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

          if (newCreditBal.gt(creditLimit)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              error: 'CREDIT_LIMIT_EXCEEDED',
              message: `Customer credit limit exceeded. Current balance: Rs. ${currentCreditBal.toFixed(2)}, sale credit: Rs. ${balanceDue.toFixed(2)}, new balance: Rs. ${newCreditBal.toFixed(2)}, credit limit: Rs. ${creditLimit.toFixed(2)}.`,
              currentBalance: currentCreditBal.toNumber(),
              requestedCredit: balanceDue.toNumber(),
              creditLimit: creditLimit.toNumber()
            });
          }
        } else if (customerId) {
          const custRes = await client.query(`SELECT name, phone FROM customers WHERE id = $1`, [customerId]);
          if (custRes.rows.length > 0) {
            customerName = custRes.rows[0].name;
            customerPhone = custRes.rows[0].phone;
          }
        }

        // 3. Generate Gap-Free Bill Number with INV-YYYYMMDD-#### format (LAST before inserting sale)
        const dateStr = getColomboDateStr();
        const seqKey = `INV-${dateStr}`;

        const seqRes = await client.query(
          `INSERT INTO bill_sequences (sequence_key, current_number)
           VALUES ($1, 1)
           ON CONFLICT (sequence_key)
           DO UPDATE SET current_number = bill_sequences.current_number + 1, updated_at = NOW()
           RETURNING current_number`,
          [seqKey]
        );
        const seqNumber = seqRes.rows[0].current_number;
        const billNo = `${seqKey}-${String(seqNumber).padStart(4, '0')}`;

        // 4. Insert Sales Record with payload hash and exact Decimal strings
        const saleRes = await client.query(
          `INSERT INTO sales (
             idempotency_key, idempotency_hash, bill_no, customer_id, has_rx_items,
             subtotal, discount_amount, discount_percent, tax_amount,
             total_amount, paid_amount, tendered_amount, change_amount,
             balance_due, payment_status, status, doctor_name, patient_name,
             notes, cashier_id, tax_rate, tax_inclusive
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
             $15, 'completed', $16, $17, $18, $19, $20, $21
           ) RETURNING *`,
          [
            idempotencyKey,
            payloadHash,
            billNo,
            customerId || null,
            hasRxItems,
            lineTotalsSum.toFixed(2),
            billDiscountDec.toFixed(2),
            discountPercent.toFixed(2),
            taxAmount.toFixed(2),
            grandTotal.toFixed(2),
            totalPaidApplied.toFixed(2),
            tenderedDec.toFixed(2),
            changeAmount.toFixed(2),
            balanceDue.toFixed(2),
            paymentStatus,
            doctorName || null,
            patientName || null,
            notes || null,
            userId,
            saleTaxRate.toFixed(2),
            taxInclusive
          ]
        );
        const sale = saleRes.rows[0];

        // 5. Insert Stock Movements for each allocated batch directly referencing sale.id
        for (const slice of allocatedSlices) {
          await client.query(
            `INSERT INTO stock_movements (
               batch_id, movement_type, qty_change, ref_type, ref_id, created_by
             ) VALUES ($1, 'sale', $2, 'sale', $3, $4)`,
            [slice.batchId, -slice.quantity.toNumber(), sale.id, userId]
          );
        }

        // 6. Insert Sale Items
        const createdItems: SaleItemRow[] = [];
        for (const slice of allocatedSlices) {
          const itemRes = await client.query(
            `INSERT INTO sale_items (
               id, sale_id, product_id, batch_id, quantity,
               unit_cost_price, unit_selling_price, discount_amount, line_total,
               sell_mode, pack_size_snapshot, entered_quantity, line_no, tax_amount, is_taxable,
               gross_amount, entered_unit_price
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
             RETURNING *`,
            [
              slice.id,
              sale.id,
              slice.productId,
              slice.batchId,
              slice.quantity.toFixed(2),
              slice.unitCostPrice,
              slice.unitSellingPrice.toFixed(4),
              slice.discountAmount.toFixed(2),
              slice.lineTotal.toFixed(2),
              slice.sellMode,
              slice.packSize,
              slice.enteredQuantity.toFixed(4),
              slice.lineNo,
              slice.taxAmount.toFixed(2),
              slice.isTaxable,
              slice.grossAmount.toFixed(2),
              slice.enteredUnitPrice.toFixed(2)
            ]
          );
          createdItems.push({
            ...itemRes.rows[0],
            product_name: slice.productName,
            batch_no: slice.batchNo,
            expiry_date: slice.expiryDate,
            unit: slice.unit
          });
        }

        // 7. Insert Payments
        const createdPayments: PaymentRow[] = [];
        for (const p of payments) {
          const payRes = await client.query(
            `INSERT INTO payments (
               sale_id, payment_type, amount, reference_no
             ) VALUES ($1, $2, $3, $4)
             RETURNING id, payment_type, amount, reference_no, created_at`,
            [sale.id, p.type, new Decimal(p.amount).toFixed(2), p.referenceNo || null]
          );
          createdPayments.push(payRes.rows[0]);
        }

        // 8. If credit sale, update customer_ledger (trigger updates customer balance)
        if (balanceDue.gt(0) && customerId) {
          const custBalanceRes = await client.query(
            `SELECT credit_balance::text FROM customers WHERE id = $1`,
            [customerId]
          );
          const prevBal = new Decimal(custBalanceRes.rows[0].credit_balance);
          const newBal = prevBal.plus(balanceDue).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

          await client.query(
            `INSERT INTO customer_ledger (
               customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by
             ) VALUES ($1, 'credit_sale', $2, $3, 'sale', $4, $5)`,
            [customerId, balanceDue.toFixed(2), newBal.toFixed(2), sale.id, userId]
          );
        }

        // 9. Write audit log in the same transaction using client
        await logAuditWithClient(client, {
          userId,
          action: 'SALE_CREATED',
          entity: 'SALE',
          entityId: sale.id,
          afterState: {
            billNo,
            idempotencyKey,
            idempotencyHash: payloadHash,
            totalAmount: grandTotal.toFixed(2),
            paidAmount: totalPaidApplied.toFixed(2),
            tenderedAmount: tenderedDec.toFixed(2),
            changeAmount: changeAmount.toFixed(2),
            balanceDue: balanceDue.toFixed(2),
            paymentStatus,
            itemCount: createdItems.length
          },
          ipAddress
        });

        // Commit transaction
        await client.query('COMMIT');

        // Format response DTO
        const responseDto = formatSaleDto(
          {
            ...sale,
            customer_name: customerName,
            customer_phone: customerPhone,
            cashier_username: req.user!.username
          },
          createdItems,
          createdPayments,
          userRole
        );

        return res.status(201).json({
          message: 'Sale completed successfully',
          sale: responseDto
        });
      });
    } catch (error: any) {
      // If concurrency collision on idempotency key, query and return existing sale
      if (error.code === '23505' && (error.constraint === 'uq_sales_user_idempotency_key' || error.constraint === 'uq_sales_idempotency_key')) {
        const existing = await fetchSaleDto(pool, { idempotencyKey, cashierId: userId }, userRole);
        if (existing) {
          if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
            return res.status(409).json({
              error: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency key has already been used with a different request payload.'
            });
          }
          return res.status(200).json({
            message: 'Sale already processed (idempotent response)',
            sale: existing
          });
        }
      }

      // If deadlock or serialization failure, retry
      if ((error.code === '40P01' || error.code === '40001') && attempt < maxRetries) {
        console.warn(`[RETRY] Transaction deadlock/serialization conflict (${error.code}) on attempt ${attempt}. Retrying...`);
        await new Promise((resolve) => setTimeout(resolve, attempt * 50));
        continue;
      }

      console.error('Checkout transaction error:', error);
      if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
      return res.status(500).json({
        error: 'INTERNAL_ERROR',
        message: 'Failed to process sale',
        ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
      });
    }
  }

  return res.status(500).json({
    error: 'TRANSACTION_RETRY_EXHAUSTED',
    message: 'Could not complete sale transaction after multiple attempts due to high contention.'
  });
});

// ============================================================================
// GET /api/v1/sales: List Sales with Role-Based Scoping
// ============================================================================

saleRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userRole = req.user!.role;
    const userId = req.user!.id;

    const limit = Math.min(parseInt(String(req.query.limit || '50'), 10), 100);
    const offset = parseInt(String(req.query.offset || '0'), 10);
    const status = req.query.status ? String(req.query.status) : null;
    const customerId = req.query.customerId ? String(req.query.customerId) : null;
    const startDate = req.query.startDate ? String(req.query.startDate) : null;
    const endDate = req.query.endDate ? String(req.query.endDate) : null;

    const whereClauses: string[] = [];
    const values: any[] = [];
    let idx = 1;

    // Cashier role restriction: ONLY own sales, and ONLY today's sales
    if (userRole === 'cashier') {
      whereClauses.push(`s.cashier_id = $${idx++}`);
      values.push(userId);
      whereClauses.push(`s.created_at >= CURRENT_DATE`);
    } else {
      // Owner/pharmacist can filter by cashier
      if (req.query.cashierId) {
        whereClauses.push(`s.cashier_id = $${idx++}`);
        values.push(String(req.query.cashierId));
      }
      if (startDate) {
        whereClauses.push(`s.created_at >= $${idx++}`);
        values.push(startDate);
      }
      if (endDate) {
        whereClauses.push(`s.created_at <= $${idx++}`);
        values.push(endDate);
      }
    }

    if (status) {
      whereClauses.push(`s.status = $${idx++}`);
      values.push(status);
    }

    if (customerId) {
      whereClauses.push(`s.customer_id = $${idx++}`);
      values.push(customerId);
    }

    const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countQuery = `SELECT COUNT(*) FROM sales s ${whereStr}`;
    const countRes = await pool.query(countQuery, values);
    const totalCount = parseInt(countRes.rows[0].count, 10);

    const listQuery = `
      SELECT 
        s.id, s.bill_no, s.customer_id, s.has_rx_items,
        s.subtotal::text, s.discount_amount::text, s.discount_percent::text, s.tax_amount::text,
        s.total_amount::text, s.paid_amount::text, s.tendered_amount::text, s.change_amount::text,
        s.balance_due::text, s.payment_status, s.status, s.doctor_name, s.patient_name,
        s.notes, s.cashier_id, s.created_at, s.updated_at, s.idempotency_key, s.idempotency_hash,
        c.name as customer_name,
        c.phone as customer_phone,
        u.username as cashier_username
      FROM sales s
      LEFT JOIN customers c ON s.customer_id = c.id
      LEFT JOIN users u ON s.cashier_id = u.id
      ${whereStr}
      ORDER BY s.created_at DESC
      LIMIT $${idx++} OFFSET $${idx++}
    `;

    values.push(limit, offset);
    const listRes = await pool.query(listQuery, values);

    const formattedSales = listRes.rows.map((r) => ({
      id: r.id,
      billNo: r.bill_no,
      idempotencyKey: r.idempotency_key,
      idempotencyHash: r.idempotency_hash || null,
      customerId: r.customer_id,
      customerName: r.customer_name || null,
      customerPhone: r.customer_phone || null,
      hasRxItems: r.has_rx_items,
      subtotal: new Decimal(r.subtotal).toNumber(),
      discountAmount: new Decimal(r.discount_amount).toNumber(),
      discountPercent: new Decimal(r.discount_percent || 0).toNumber(),
      taxAmount: new Decimal(r.tax_amount).toNumber(),
      totalAmount: new Decimal(r.total_amount).toNumber(),
      paidAmount: new Decimal(r.paid_amount).toNumber(),
      tenderedAmount: new Decimal(r.tendered_amount).toNumber(),
      changeAmount: new Decimal(r.change_amount).toNumber(),
      balanceDue: new Decimal(r.balance_due).toNumber(),
      paymentStatus: r.payment_status,
      status: r.status,
      doctorName: r.doctor_name,
      patientName: r.patient_name,
      notes: r.notes,
      cashierId: r.cashier_id,
      cashierUsername: r.cashier_username,
      createdAt: typeof r.created_at === 'string' ? r.created_at : new Date(r.created_at).toISOString(),
      updatedAt: typeof r.updated_at === 'string' ? r.updated_at : new Date(r.updated_at).toISOString()
    }));

    return res.json({
      sales: formattedSales,
      pagination: {
        total: totalCount,
        limit,
        offset,
        hasMore: offset + limit < totalCount
      }
    });
  } catch (error: any) {
    console.error('List sales error:', error);
    return sendServerError(res, error, 'Failed to retrieve sales');
  }
});

// ============================================================================
// GET /api/v1/sales/:id: Sale Details
// ============================================================================

saleRouter.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const saleId = String(req.params.id);
    const userRole = req.user!.role;
    const userId = req.user!.id;

    const saleDto = await fetchSaleDto(pool, { id: saleId }, userRole);
    if (!saleDto) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Sale not found' });
    }

    // Cashier scoping enforcement
    if (userRole === 'cashier') {
      const saleDateStr = getColomboDateFormatted(new Date(saleDto.createdAt));
      const todayStr = getColomboDateFormatted(new Date());
      if (saleDto.cashierId !== userId || saleDateStr !== todayStr) {
        return res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Cashiers can only view their own sales from today.'
        });
      }
    }

    return res.json({ sale: saleDto });
  } catch (error: any) {
    console.error('Get sale error:', error);
    return sendServerError(res, error, 'Failed to retrieve sale');
  }
});

// ============================================================================
// GET /api/v1/sales/:id/receipt: 80mm Thermal Receipt Generator & Reprint Audit
// ============================================================================

saleRouter.get('/:id/receipt', async (req: AuthenticatedRequest, res: Response) => {
  const saleId = String(req.params.id);
  const userRole = req.user!.role;
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);

  try {
    const saleDto = await fetchSaleDto(pool, { id: saleId }, userRole);
    if (!saleDto) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Sale not found' });
    }

    // Cashier scoping check
    if (userRole === 'cashier') {
      const saleDateStr = getColomboDateFormatted(new Date(saleDto.createdAt));
      const todayStr = getColomboDateFormatted(new Date());
      if (saleDto.cashierId !== userId || saleDateStr !== todayStr) {
        return res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Cashiers can only access receipts for their own sales from today.'
        });
      }
    }

    // Check if receipt was previously generated/printed
    const auditRes = await pool.query(
      `SELECT id, action, created_at
       FROM audit_logs
       WHERE entity = 'SALE' AND entity_id = $1 AND action IN ('RECEIPT_PRINTED', 'RECEIPT_REPRINTED')
       ORDER BY created_at ASC`,
      [saleId]
    );

    const isDuplicate = auditRes.rows.length > 0;

    // Log receipt print/reprint audit entry
    await logAudit({
      userId,
      action: isDuplicate ? 'RECEIPT_REPRINTED' : 'RECEIPT_PRINTED',
      entity: 'SALE',
      entityId: saleId,
      afterState: {
        billNo: saleDto.billNo,
        reprintCount: auditRes.rows.length,
        isDuplicate
      },
      ipAddress
    });

    // Generate 80mm ESC/POS formatted receipt text (42 chars width standard)
    const lineDivider = '------------------------------------------';
    const doubleDivider = '==========================================';

    function padCenter(str: string, width: number = 42): string {
      const pad = Math.max(0, Math.floor((width - str.length) / 2));
      return ' '.repeat(pad) + str;
    }

    function row2(left: string, right: string, width: number = 42): string {
      const space = Math.max(1, width - left.length - right.length);
      return left + ' '.repeat(space) + right;
    }

    const lines: string[] = [];
    const business = await loadBusinessSettings(pool);
    const shop = business.shop;

    lines.push(doubleDivider);
    if (isDuplicate) {
      lines.push(padCenter('*** DUPLICATE / REPRINT ***'));
      lines.push(doubleDivider);
    }

    // Header from settings (shop_details); blank fields are not printed
    if (shop.name) lines.push(padCenter(shop.name.toUpperCase().substring(0, 42)));
    if (shop.address) lines.push(padCenter(shop.address.substring(0, 42)));
    if (shop.phone) lines.push(padCenter(`Tel: ${shop.phone}`.substring(0, 42)));
    if (shop.vatRegistrationNo) lines.push(padCenter(`VAT Reg No: ${shop.vatRegistrationNo}`.substring(0, 42)));
    if (shop.name || shop.address || shop.phone || shop.vatRegistrationNo) lines.push(doubleDivider);

    lines.push(row2('Bill No:', saleDto.billNo));
    lines.push(row2('Date:', getColomboTimestamp(new Date(saleDto.createdAt))));
    lines.push(row2('Cashier:', saleDto.cashierUsername || 'Staff'));
    if (saleDto.customerName) {
      lines.push(row2('Customer:', saleDto.customerName));
    }
    if (saleDto.hasRxItems) {
      lines.push(row2('Doctor:', saleDto.doctorName || 'N/A'));
      lines.push(row2('Patient:', saleDto.patientName || 'N/A'));
    }
    lines.push(lineDivider);
    lines.push('Item Description          Qty   Price     Total');
    lines.push(lineDivider);

    // One heading per cart line ("x 3 loose" / "x 1 pack"), then its FEFO batch slices
    for (const group of groupReceiptLines(saleDto.items)) {
      lines.push(`${group.productName} x ${group.label}`.substring(0, 42));
      for (const item of group.items) {
        const batchPart = `(B:${item.batchNo})`;
        // Quantity and price in the entered unit: packs at the pack price, or loose units.
        const qtyStr = new Decimal(item.enteredQuantity ?? item.quantity).toDecimalPlaces(2).toString();
        const priceStr = new Decimal(item.enteredUnitPrice ?? item.unitSellingPrice).toFixed(2);
        const totalStr = new Decimal(item.lineTotal).toFixed(2);
        lines.push(`  ${batchPart.padEnd(16)} ${qtyStr.padStart(5)} ${priceStr.padStart(8)} ${totalStr.padStart(9)}`);
      }
    }

    lines.push(lineDivider);
    lines.push(row2('Subtotal:', `Rs. ${new Decimal(saleDto.subtotal).toFixed(2)}`));
    if (saleDto.discountAmount > 0) {
      lines.push(row2(`Discount (${new Decimal(saleDto.discountPercent).toFixed(1)}%):`, `-Rs. ${new Decimal(saleDto.discountAmount).toFixed(2)}`));
    }
    if (saleDto.taxAmount > 0 || new Decimal(saleDto.taxRate || 0).gt(0)) {
      const vatLabel = `VAT ${new Decimal(saleDto.taxRate || 0).toFixed(2)}%${saleDto.taxInclusive ? ' (incl.)' : ''}:`;
      lines.push(row2(vatLabel, `Rs. ${new Decimal(saleDto.taxAmount).toFixed(2)}`));
    }
    lines.push(doubleDivider);
    lines.push(row2('TOTAL AMOUNT:', `Rs. ${new Decimal(saleDto.totalAmount).toFixed(2)}`));
    lines.push(doubleDivider);

    for (const pay of saleDto.payments) {
      lines.push(row2(`Paid (${pay.type.toUpperCase()}):`, `Rs. ${new Decimal(pay.amount).toFixed(2)}`));
    }
    lines.push(row2('Tendered Cash:', `Rs. ${new Decimal(saleDto.tenderedAmount).toFixed(2)}`));
    lines.push(row2('Change Returned:', `Rs. ${new Decimal(saleDto.changeAmount).toFixed(2)}`));

    if (saleDto.balanceDue > 0) {
      lines.push(doubleDivider);
      lines.push(row2('BALANCE DUE (CREDIT):', `Rs. ${new Decimal(saleDto.balanceDue).toFixed(2)}`));
    }

    if (business.receiptFooter) {
      lines.push(doubleDivider);
      for (const chunk of wrapText(business.receiptFooter, 42)) lines.push(padCenter(chunk));
    }
    lines.push(doubleDivider);

    const receiptText = lines.join('\n');

    return res.json({
      billNo: saleDto.billNo,
      isDuplicate,
      reprintCount: auditRes.rows.length,
      receiptText,
      receiptData: {
        header: {
          pharmacyName: shop.name || null,
          address: shop.address || null,
          phone: shop.phone || null,
          vatReg: shop.vatRegistrationNo || null
        },
        footer: business.receiptFooter || null,
        lineGroups: groupReceiptLines(saleDto.items).map((g) => ({ productName: g.productName, label: g.label })),
        sale: saleDto,
        printedAt: getColomboTimestamp()
      }
    });
  } catch (error: any) {
    console.error('Generate receipt error:', error);
    return sendServerError(res, error, 'Failed to generate receipt');
  }
});

// ============================================================================
// POST /api/v1/sales/:id/void: Void Sale & Reverse Stock / Ledger
// ============================================================================

saleRouter.post('/:id/void', requireRoles('owner', 'pharmacist'), async (req: AuthenticatedRequest, res: Response) => {
  const saleId = String(req.params.id);
  const userRole = req.user!.role;
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);

  const parseResult = voidSaleSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const { reason } = parseResult.data;
  try {
    return await withTransaction(async (client) => {
      // 1. Lock sale row FOR UPDATE
      const saleRes = await client.query(
        `SELECT * FROM sales WHERE id = $1 FOR UPDATE`,
        [saleId]
      );

      if (saleRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Sale not found' });
      }

      const sale = saleRes.rows[0];

      if (sale.status === 'voided') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'ALREADY_VOIDED', message: 'Sale has already been voided.' });
      }

      // 2. Check same-day void restriction using Asia/Colombo date
      const settingsRes = await client.query(
        `SELECT value FROM settings WHERE key = 'sales_settings'`
      );
      const salesSettings = settingsRes.rows[0]?.value || { sale_void_same_day_only: true };

      if (salesSettings.sale_void_same_day_only && userRole !== 'owner') {
        const saleDateColombo = getColomboDateFormatted(new Date(sale.created_at));
        const todayColombo = getColomboDateFormatted(new Date());

        if (saleDateColombo !== todayColombo) {
          await client.query('ROLLBACK');
          return res.status(403).json({
            error: 'VOID_SAME_DAY_ONLY',
            message: 'Only pharmacy owners can void sales from previous business days.'
          });
        }
      }

      // 3. Check if sale has existing returns
      const returnCheck = await client.query(
        `SELECT COUNT(*) FROM sales_returns WHERE original_sale_id = $1`,
        [saleId]
      );

      if (parseInt(returnCheck.rows[0].count, 10) > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'VOID_BLOCKED_HAS_RETURNS',
          message: 'Cannot void sale: return transactions already exist against this sale.'
        });
      }

      // 4. Check if day is closed (with shared advisory lock)
      const saleDateColombo = getColomboDateFormatted(new Date(sale.created_at));
      await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${saleDateColombo}`]);
      const dayCloseCheck = await client.query(
        `SELECT status FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`,
        [saleDateColombo]
      );
      if (dayCloseCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'VOID_BLOCKED_DAY_CLOSED',
          message: `Cannot void sale: business date ${saleDateColombo} has already been closed.`
        });
      }

      // 4. Reverse stock: insert stock_movements ('void' with positive qty_change)
      const itemsRes = await client.query(
        `SELECT id, product_id, batch_id, quantity::text, unit_selling_price::text
         FROM sale_items
         WHERE sale_id = $1`,
        [saleId]
      );

      for (const item of itemsRes.rows) {
        const qtyToRestore = new Decimal(item.quantity).toNumber();
        // Movement type 'void' with positive qty_change restores stock
        await client.query(
          `INSERT INTO stock_movements (
             batch_id, movement_type, qty_change, ref_type, ref_id, created_by
           ) VALUES ($1, 'void', $2, 'sale_void', $3, $4)`,
          [item.batch_id, qtyToRestore, sale.id, userId]
        );
      }

      // 5. If sale had customer balance due, reverse customer credit ledger
      const balanceDue = new Decimal(sale.balance_due);
      if (balanceDue.gt(0) && sale.customer_id) {
        const custRes = await client.query(
          `SELECT id, credit_balance::text FROM customers WHERE id = $1 FOR UPDATE`,
          [sale.customer_id]
        );

        if (custRes.rows.length > 0) {
          const curBal = new Decimal(custRes.rows[0].credit_balance);
          const newBal = curBal.minus(balanceDue).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

          await client.query(
            `INSERT INTO customer_ledger (
               customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by
             ) VALUES ($1, 'adjustment', $2, $3, 'sale_void', $4, $5)`,
            [sale.customer_id, -balanceDue.toNumber(), newBal.toFixed(2), sale.id, userId]
          );
        }
      }

      // 6. Update sale status to 'voided' with reason, voided_by, voided_at
      // (Protected by trg_protect_sales_update trigger)
      const voidTime = new Date().toISOString();
      await client.query(
        `UPDATE sales
         SET status = 'voided',
             void_reason = $1,
             voided_by = $2,
             voided_at = $3
         WHERE id = $4`,
        [reason, userId, voidTime, saleId]
      );

      // 7. Audit log with transactional client
      await logAuditWithClient(client, {
        userId,
        action: 'SALE_VOIDED',
        entity: 'SALE',
        entityId: sale.id,
        afterState: {
          billNo: sale.bill_no,
          reason,
          voidedBy: userId,
          voidedAt: voidTime,
          restoredItemsCount: itemsRes.rows.length,
          reversedCredit: balanceDue.toFixed(2)
        },
        ipAddress
      });

      await client.query('COMMIT');

      const updatedSaleDto = await fetchSaleDto(client, { id: saleId }, userRole);

      return res.status(200).json({
        message: 'Sale voided successfully and stock restored',
        sale: updatedSaleDto
      });
    });
  } catch (error: any) {
    console.error('Void sale error:', error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to void sale',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  }
});

// ============================================================================
// Sales Returns Handlers (Step 7)
// ============================================================================

const returnItemInputSchema = z.object({
  saleItemId: z.string().uuid(),
  quantity: z.number().positive('Quantity must be greater than zero'),
  isDamaged: z.boolean().default(false),
  reason: z.string().optional().nullable()
});

const createReturnSchema = z.object({
  idempotencyKey: z.string().min(1, 'Idempotency key is required'),
  refundMethod: z.enum(['cash', 'card', 'credit']),
  reason: z.string().min(1, 'Reason for return is required'),
  items: z.array(returnItemInputSchema).min(1, 'At least one item must be returned'),
  /** Why a return after the window is accepted (required for late returns). */
  lateReturnReason: z.string().optional().nullable(),
  /** Pre-8c name of lateReturnReason, still accepted. */
  ownerOverrideReason: z.string().optional().nullable()
});

/** Whole Colombo calendar days from the bill's business date to `today` (YYYY-MM-DD). */
export function daysSinceBill(saleCreatedAt: Date | string, todayColombo: string): number {
  const saleDate = getColomboDateFormatted(new Date(saleCreatedAt));
  return Math.round((Date.parse(`${todayColombo}T00:00:00Z`) - Date.parse(`${saleDate}T00:00:00Z`)) / 86_400_000);
}

/** Inside the window when (return business date - sale business date) <= window days; day 7 of 7 is inside. */
export function isInsideReturnWindow(days: number, windowDays: number): boolean {
  return days <= windowDays;
}

export function computeReturnPayloadHash(payload: any): string {
  const canonical = {
    refundMethod: payload.refundMethod,
    reason: (payload.reason || '').trim(),
    items: (payload.items || []).map((i: any) => ({
      saleItemId: i.saleItemId,
      quantity: new Decimal(i.quantity).toFixed(2),
      isDamaged: Boolean(i.isDamaged)
    })).sort((a: any, b: any) => a.saleItemId.localeCompare(b.saleItemId))
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Format sales return DTO ensuring strict cashier cost-price masking
 */
function formatReturnDto(salesReturn: any, items: any[], userRole: string) {
  const isCashier = userRole === 'cashier';

  return {
    id: salesReturn.id,
    returnNo: salesReturn.return_no,
    originalSaleId: salesReturn.original_sale_id,
    refundAmount: new Decimal(salesReturn.refund_amount).toFixed(2),
    balanceDueReduction: new Decimal(salesReturn.balance_due_reduction || 0).toFixed(2),
    refundPaymentType: salesReturn.refund_payment_type,
    reason: salesReturn.reason,
    ownerOverrideReason: salesReturn.owner_override_reason || null,
    lateReturnReason: salesReturn.is_late_return ? salesReturn.owner_override_reason || null : null,
    isLateReturn: salesReturn.is_late_return === true,
    daysSinceSale: salesReturn.days_since_sale ?? null,
    processedBy: salesReturn.processed_by,
    businessDate: typeof salesReturn.business_date === 'string' ? salesReturn.business_date : salesReturn.business_date?.toISOString?.()?.split('T')[0],
    createdAt: salesReturn.created_at,
    items: items.map((it) => {
      const base: any = {
        id: it.id,
        saleItemId: it.sale_item_id,
        productId: it.product_id,
        productName: it.product_name,
        batchId: it.batch_id,
        batchNo: it.batch_no,
        quantity: new Decimal(it.quantity).toFixed(2),
        refundUnitPrice: new Decimal(it.refund_unit_price).toFixed(2),
        lineTotal: new Decimal(it.line_total).toFixed(2),
        taxAmount: new Decimal(it.tax_amount || 0).toFixed(2),
        isDamaged: it.is_damaged,
        isRestocked: it.is_restocked,
        disposition: it.disposition || (it.is_restocked ? 'restocked' : 'damaged')
      };
      if (!isCashier && it.unit_cost_price !== undefined) {
        base.unitCostPrice = new Decimal(it.unit_cost_price).toFixed(4);
      }
      return base;
    })
  };
}

/**
 * POST /api/v1/sales/:id/returns
 * Create partial or full return against a sale
 */
saleRouter.post('/:id/returns', async (req: AuthenticatedRequest, res: Response) => {
  const saleId = String(req.params.id);
  const userRole = req.user!.role;
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);

  const parseResult = createReturnSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const payload = parseResult.data;
  const idempotencyHash = computeReturnPayloadHash(payload);

  // Reject duplicate saleItemId in one request
  const seenItemIds = new Set<string>();
  for (const it of payload.items) {
    if (seenItemIds.has(it.saleItemId)) {
      return res.status(400).json({
        error: 'DUPLICATE_SALE_ITEM',
        message: `Duplicate saleItemId '${it.saleItemId}' in return request. Combine quantities into a single line.`
      });
    }
    seenItemIds.add(it.saleItemId);
  }

  // Sort items deterministically by saleItemId before locking
  const sortedItems = [...payload.items].sort((a, b) => a.saleItemId.localeCompare(b.saleItemId));

  // Helper to fetch cached idempotent return response
  async function fetchCachedReturn() {
    const existingReturnRes = await pool.query(
      `SELECT sr.*, u.username as processed_by_username
       FROM sales_returns sr
       JOIN users u ON sr.processed_by = u.id
       WHERE sr.processed_by = $1 AND sr.idempotency_key = $2`,
      [userId, payload.idempotencyKey]
    );
    if (existingReturnRes.rows.length === 0) return null;
    const existing = existingReturnRes.rows[0];
    if (existing.idempotency_hash !== idempotencyHash) {
      return { conflict: true as const };
    }
    const itemsRes = await pool.query(
      `SELECT sri.*, p.id as product_id, p.name as product_name, b.batch_no
       FROM sales_return_items sri
       JOIN sale_items si ON sri.sale_item_id = si.id
       JOIN products p ON si.product_id = p.id
       JOIN batches b ON sri.batch_id = b.id
       WHERE sri.sales_return_id = $1`,
      [existing.id]
    );
    return { conflict: false as const, dto: formatReturnDto(existing, itemsRes.rows, userRole) };
  }

  // Check idempotency cache
  try {
    const cached = await fetchCachedReturn();
    if (cached) {
      if (cached.conflict) {
        return res.status(409).json({
          error: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency key has already been used with different return parameters.'
        });
      }
      return res.status(200).json({
        message: 'Return transaction completed (idempotent cached response)',
        salesReturn: cached.dto
      });
    }
  } catch (err: any) {
    console.error('Return idempotency check error:', err);
  }

  try {
    return await withTransaction(async (client) => {
      // 1. Lock sale FOR UPDATE
      const saleRes = await client.query(
        `SELECT * FROM sales WHERE id = $1 FOR UPDATE`,
        [saleId]
      );

      if (saleRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Original sale transaction not found' });
      }

      const sale = saleRes.rows[0];

      if (sale.status === 'voided') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'SALE_VOIDED', message: 'Cannot return items from a voided sale.' });
      }

      // 2. Shared advisory lock & check if current business day is closed
      const todayColombo = getColomboDateFormatted(new Date());
      await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${todayColombo}`]);
      const dayCloseCheck = await client.query(
        `SELECT status FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`,
        [todayColombo]
      );
      if (dayCloseCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'DAY_CLOSED',
          message: `Cannot record return: Business date ${todayColombo} has already been closed.`
        });
      }

      // 3. Load sales_settings: return_window_days, cashier_can_return, cashier_return_max_amount
      const settingsRes = await client.query(
        `SELECT value FROM settings WHERE key = 'sales_settings'`
      );
      const salesSettings = settingsRes.rows[0]?.value || {};
      const business = await loadBusinessSettings(client);
      const maxWindowDays = business.returnWindowDays;
      const cashierCanReturn = Boolean(salesSettings.cashier_can_return ?? false);
      const cashierReturnMaxAmount = new Decimal(salesSettings.cashier_return_max_amount ?? 0);

      if (userRole === 'cashier' && !cashierCanReturn) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          error: 'CASHIER_RETURN_DISABLED',
          message: 'Cashiers are not authorized to process returns. Pharmacist or Owner authorization required.'
        });
      }

      // Step 8c: inside the window => restock as before. Outside (late) => full refund, but the item
      // is held for the supplier, never restocked; only a pharmacist or owner may accept it, with a reason.
      const diffDays = daysSinceBill(sale.created_at, todayColombo);
      const isLateReturn = !isInsideReturnWindow(diffDays, maxWindowDays);
      let lateReturnReason: string | null = null;
      if (isLateReturn) {
        if (userRole === 'cashier') {
          await client.query('ROLLBACK');
          return res.status(403).json({
            error: 'LATE_RETURN_REQUIRES_PHARMACIST',
            message: `This bill is ${diffDays} days old (return window ${maxWindowDays} days). Only a pharmacist or owner can accept a late return.`,
            daysSinceSale: diffDays,
            windowDays: maxWindowDays
          });
        }
        const reason = (payload.lateReturnReason ?? payload.ownerOverrideReason ?? '').trim();
        if (!reason) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'LATE_RETURN_REASON_REQUIRED',
            message: `This bill is ${diffDays} days old (return window ${maxWindowDays} days). Give the reason the late return is accepted.`,
            daysSinceSale: diffDays,
            windowDays: maxWindowDays
          });
        }
        lateReturnReason = reason;
      }

      // 3b. Bill-discount share per sale_item (id order, remainder on the last line) and the VAT of each line
      const allSaleItemsRes = await client.query(
        `SELECT id, line_total, tax_amount FROM sale_items WHERE sale_id = $1 ORDER BY id ASC`,
        [saleId]
      );
      const shares = allocateBillDiscount(
        allSaleItemsRes.rows.map((r) => ({ id: r.id, lineTotal: r.line_total })),
        sale.subtotal,
        sale.discount_amount || 0
      );
      const taxInclusive = sale.tax_inclusive === true;
      /** What the customer paid for each line, excluding VAT, and the VAT of the line. */
      const lineValueMap = new Map<string, { excl: Decimal; tax: Decimal }>();
      for (const row of allSaleItemsRes.rows) {
        const net = new Decimal(row.line_total).minus(shares.get(row.id) ?? 0);
        const tax = new Decimal(row.tax_amount || 0);
        lineValueMap.set(row.id, { excl: taxInclusive ? net.minus(tax) : net, tax });
      }

      // 4. Validate items, check Rx permissions, check over-return limits, and compute refund amounts
      const processedReturnItems: any[] = [];
      const runningReturnedByItem = new Map<string, Decimal>();
      let totalReturnValueDec = new Decimal(0);

      for (const itemInput of sortedItems) {
        // Lock sale_item FOR UPDATE
        const siRes = await client.query(
          `SELECT si.*, p.name as product_name, p.is_rx_required
           FROM sale_items si
           JOIN products p ON si.product_id = p.id
           WHERE si.id = $1 AND si.sale_id = $2
           FOR UPDATE`,
          [itemInput.saleItemId, saleId]
        );

        if (siRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'INVALID_ITEM',
            message: `Sale item ${itemInput.saleItemId} does not belong to sale ${saleId}`
          });
        }

        const saleItem = siRes.rows[0];

        // Check Rx restriction
        if (saleItem.is_rx_required && userRole === 'cashier') {
          await client.query('ROLLBACK');
          return res.status(403).json({
            error: 'RX_RETURN_REQUIRES_PHARMACIST',
            message: `Item '${saleItem.product_name}' requires a prescription (Rx). Returns of Rx medicines can only be authorized by a Pharmacist or Owner.`
          });
        }

        // Check cumulative returns (DB + in-request running qty) against originally sold
        const prevReturnRes = await client.query(
          `SELECT COALESCE(SUM(quantity), 0) as total_returned,
                  COALESCE(SUM(line_total), 0) as total_refunded,
                  COALESCE(SUM(tax_amount), 0) as tax_refunded
           FROM sales_return_items
           WHERE sale_item_id = $1`,
          [saleItem.id]
        );

        const origQty = new Decimal(saleItem.quantity);
        const dbReturned = new Decimal(prevReturnRes.rows[0].total_returned);
        const dbRefunded = new Decimal(prevReturnRes.rows[0].total_refunded);
        const dbTaxRefunded = new Decimal(prevReturnRes.rows[0].tax_refunded);
        const inReqReturned = runningReturnedByItem.get(saleItem.id) || new Decimal(0);
        const prevReturned = dbReturned.plus(inReqReturned);
        const maxReturnable = origQty.minus(prevReturned);
        const requestedQty = new Decimal(itemInput.quantity);

        if (requestedQty.gt(maxReturnable)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'OVER_RETURN',
            message: `Cannot return ${requestedQty.toFixed(2)} units of '${saleItem.product_name}'. Originally sold: ${origQty.toFixed(2)}, previously returned: ${prevReturned.toFixed(2)}, max returnable: ${maxReturnable.toFixed(2)}.`
          });
        }

        runningReturnedByItem.set(saleItem.id, inReqReturned.plus(requestedQty));

        // Refund = tax-exclusive value + matching VAT, each proportional to the quantity (exact
        // remainder when the return completes the line). Identical for on-time and late returns.
        const lineValue = lineValueMap.get(saleItem.id) ?? { excl: new Decimal(saleItem.line_total), tax: new Decimal(0) };
        const refundArgs = { sold: origQty, previouslyReturned: prevReturned, requested: requestedQty };
        const exclRefund = proportionalRefund({ ...refundArgs, total: lineValue.excl, alreadyRefunded: dbRefunded });
        const taxRefund = proportionalRefund({ ...refundArgs, total: lineValue.tax, alreadyRefunded: dbTaxRefunded });
        const itemRefundTotal = exclRefund.plus(taxRefund);

        const refundUnitPrice = itemRefundTotal.dividedBy(requestedQty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        totalReturnValueDec = totalReturnValueDec.plus(itemRefundTotal);

        // Disposition: late => held for the supplier; on time => restocked unless damaged
        const disposition = isLateReturn ? 'pending_supplier_return' : itemInput.isDamaged ? 'damaged' : 'restocked';

        processedReturnItems.push({
          saleItemId: saleItem.id,
          productId: saleItem.product_id,
          productName: saleItem.product_name,
          batchId: saleItem.batch_id,
          quantity: requestedQty,
          refundUnitPrice,
          lineTotal: exclRefund,
          taxAmount: taxRefund,
          unitCostPrice: new Decimal(saleItem.unit_cost_price || 0),
          isDamaged: Boolean(itemInput.isDamaged),
          isRestocked: disposition === 'restocked',
          disposition
        });
      }

      // 4b. Enforce cashier per-return amount cap
      if (userRole === 'cashier' && totalReturnValueDec.gt(cashierReturnMaxAmount)) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          error: 'CASHIER_RETURN_CAP_EXCEEDED',
          message: `Return value (${totalReturnValueDec.toFixed(2)}) exceeds cashier per-return limit (${cashierReturnMaxAmount.toFixed(2)}).`
        });
      }

      // 5. Enforce refund rules (per-method cap, balance_due reduction first, credit_balance >= 0)
      const origPaymentsRes = await client.query(
        `SELECT payment_type, COALESCE(SUM(amount), 0) as paid_amount
         FROM payments
         WHERE sale_id = $1
         GROUP BY payment_type`,
        [saleId]
      );
      const paidByMethodMap = new Map<string, Decimal>();
      for (const row of origPaymentsRes.rows) {
        paidByMethodMap.set(row.payment_type, new Decimal(row.paid_amount));
      }

      const priorReturnsRes = await client.query(
        `SELECT refund_payment_type,
                COALESCE(SUM(refund_amount), 0) as refunded_amount,
                COALESCE(SUM(balance_due_reduction), 0) as balance_reduced
         FROM sales_returns
         WHERE original_sale_id = $1
         GROUP BY refund_payment_type`,
        [saleId]
      );
      const priorRefundByMethodMap = new Map<string, Decimal>();
      let totalPriorBalanceReduced = new Decimal(0);
      for (const row of priorReturnsRes.rows) {
        priorRefundByMethodMap.set(row.refund_payment_type, new Decimal(row.refunded_amount));
        totalPriorBalanceReduced = totalPriorBalanceReduced.plus(new Decimal(row.balance_reduced || 0));
      }

      const remainingSaleBalanceDue = Decimal.max(
        0,
        new Decimal(sale.balance_due || 0).minus(totalPriorBalanceReduced)
      );

      const balanceDueReduction = remainingSaleBalanceDue.gt(0)
        ? Decimal.min(totalReturnValueDec, remainingSaleBalanceDue)
        : new Decimal(0);
      const remainderTenderRefund = totalReturnValueDec.minus(balanceDueReduction);

      let actualMethodRefundDec = remainderTenderRefund;

      if (payload.refundMethod === 'cash' || payload.refundMethod === 'card') {
        const paidForMethod = paidByMethodMap.get(payload.refundMethod) || new Decimal(0);
        const priorRefundForMethod = priorRefundByMethodMap.get(payload.refundMethod) || new Decimal(0);
        const remainingRefundableForMethod = paidForMethod.minus(priorRefundForMethod);

        if (paidForMethod.lte(0)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'REFUND_METHOD_MISMATCH',
            message: `Cannot refund via '${payload.refundMethod}' because no '${payload.refundMethod}' payment was recorded on this sale.`
          });
        }

        if (remainderTenderRefund.gt(remainingRefundableForMethod)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'REFUND_METHOD_EXCEEDS_PAID',
            message: `Requested '${payload.refundMethod}' refund (${remainderTenderRefund.toFixed(2)}) exceeds remaining refundable '${payload.refundMethod}' amount (${remainingRefundableForMethod.toFixed(2)}).`
          });
        }
      } else if (payload.refundMethod === 'credit') {
        if (!sale.customer_id) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'CUSTOMER_REQUIRED_FOR_CREDIT_REFUND',
            message: 'Cannot refund as Store Credit for an anonymous walk-in customer. Cash or card refund required.'
          });
        }
        // Credit refund reduces customer's outstanding credit_balance; must not drive credit_balance negative
        actualMethodRefundDec = totalReturnValueDec;
      }

      // Lock customer if credit_balance will be reduced (either balanceDueReduction > 0 or refundMethod === 'credit')
      const totalLedgerReduction = payload.refundMethod === 'credit'
        ? totalReturnValueDec
        : balanceDueReduction;

      let currentCustDebt: Decimal | null = null;
      if (totalLedgerReduction.gt(0)) {
        if (!sale.customer_id) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'CUSTOMER_REQUIRED_FOR_CREDIT_REFUND',
            message: 'Customer record required to reduce balance_due.'
          });
        }
        const custRes = await client.query(
          `SELECT credit_balance FROM customers WHERE id = $1 FOR UPDATE`,
          [sale.customer_id]
        );
        currentCustDebt = new Decimal(custRes.rows[0].credit_balance);
        if (currentCustDebt.minus(totalLedgerReduction).lt(0)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'CREDIT_REFUND_EXCEEDS_BALANCE',
            message: `Credit refund (${totalLedgerReduction.toFixed(2)}) exceeds customer's current credit balance (${currentCustDebt.toFixed(2)}) and cannot drive credit balance negative.`
          });
        }
      }

      // 6. Generate return number atomically via bill_sequences (RET:YYYYMMDD)
      const seqKey = `RET:${todayColombo.replace(/-/g, '')}`;
      const seqRes = await client.query(
        `INSERT INTO bill_sequences (sequence_key, current_number)
         VALUES ($1, 1)
         ON CONFLICT (sequence_key) DO UPDATE
         SET current_number = bill_sequences.current_number + 1
         RETURNING current_number`,
        [seqKey]
      );
      const returnSeqNumber = seqRes.rows[0].current_number;
      const returnNo = `RET-${todayColombo.replace(/-/g, '')}-${String(returnSeqNumber).padStart(4, '0')}`;

      // 7. Insert into sales_returns
      const insertReturnRes = await client.query(
        `INSERT INTO sales_returns (
           original_sale_id, return_no, refund_amount, balance_due_reduction, refund_payment_type,
           reason, owner_override_reason, processed_by, idempotency_key, idempotency_hash, business_date,
           is_late_return, days_since_sale
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          saleId,
          returnNo,
          actualMethodRefundDec.toFixed(2),
          balanceDueReduction.toFixed(2),
          payload.refundMethod,
          payload.reason.trim(),
          lateReturnReason,
          userId,
          payload.idempotencyKey,
          idempotencyHash,
          todayColombo,
          isLateReturn,
          Math.max(0, diffDays)
        ]
      );

      const createdReturn = insertReturnRes.rows[0];
      const createdReturnItems: any[] = [];

      // 8. Insert sales_return_items and restore stock for non-damaged items
      for (const item of processedReturnItems) {
        const itemRes = await client.query(
          `INSERT INTO sales_return_items (
             sales_return_id, sale_item_id, batch_id, quantity,
             refund_unit_price, line_total, unit_cost_price, is_damaged, is_restocked, disposition, tax_amount
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            createdReturn.id,
            item.saleItemId,
            item.batchId,
            item.quantity.toFixed(2),
            item.refundUnitPrice.toFixed(2),
            item.lineTotal.toFixed(2),
            item.unitCostPrice.toFixed(4),
            item.isDamaged,
            item.isRestocked,
            item.disposition,
            item.taxAmount.toFixed(2)
          ]
        );

        // Late return: hold the units for the supplier (append-only queue). No stock movement, so
        // nothing becomes visible to FEFO, the POS or stock reports.
        if (item.disposition === 'pending_supplier_return') {
          await client.query(
            `INSERT INTO pending_supplier_returns (
               sales_return_item_id, product_id, batch_id, supplier_id, quantity, unit_cost, created_by
             )
             SELECT $1, $2, b.id, b.supplier_id, $3, $4, $5 FROM batches b WHERE b.id = $6`,
            [itemRes.rows[0].id, item.productId, item.quantity.toFixed(2), item.unitCostPrice.toFixed(4), userId, item.batchId]
          );
        }

        // Stock goes back to ORIGINAL batch via stock_movements (sales_return) unless marked damaged
        if (item.isRestocked) {
          await client.query(
            `INSERT INTO stock_movements (
               batch_id, movement_type, qty_change, ref_type, ref_id, created_by
             ) VALUES ($1, 'sales_return', $2, 'sales_return', $3, $4)`,
            [
              item.batchId,
              item.quantity.toNumber(),
              createdReturn.id,
              userId
            ]
          );
        }

        createdReturnItems.push({
          ...itemRes.rows[0],
          product_name: item.productName
        });
      }

      // 9. Post to customer_ledger if balance_due_reduction > 0 or refundMethod === 'credit'
      if (totalLedgerReduction.gt(0) && sale.customer_id && currentCustDebt !== null) {
        const newDebt = currentCustDebt.minus(totalLedgerReduction);

        await client.query(
          `INSERT INTO customer_ledger (
             customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by
           ) VALUES ($1, 'return_refund', $2, $3, 'sales_return', $4, $5)`,
          [
            sale.customer_id,
            totalLedgerReduction.negated().toFixed(2), // Negative reduces debt
            newDebt.toFixed(2),
            createdReturn.id,
            userId
          ]
        );
      }

      // 10. Audit logging in same transaction
      await logAuditWithClient(client, {
        userId,
        action: 'SALE_RETURN',
        entity: 'SALES_RETURN',
        entityId: createdReturn.id,
        beforeState: { saleId, status: sale.status },
        afterState: {
          returnNo: createdReturn.return_no,
          refundAmount: actualMethodRefundDec.toFixed(2),
          balanceDueReduction: balanceDueReduction.toFixed(2),
          refundMethod: payload.refundMethod,
          itemsCount: createdReturnItems.length,
          restockedCount: createdReturnItems.filter((i) => i.is_restocked).length,
          taxRefunded: processedReturnItems.reduce((s, i) => s.plus(i.taxAmount), new Decimal(0)).toFixed(2),
          daysSinceSale: diffDays,
          windowDays: maxWindowDays,
          ...(isLateReturn
            ? {
                lateReturn: true,
                lateReturnReason,
                ownerOverrideReason: lateReturnReason,
                pendingSupplierReturnCount: createdReturnItems.filter((i) => i.disposition === 'pending_supplier_return').length
              }
            : {})
        },
        ipAddress
      });

      await client.query('COMMIT');

      return res.status(201).json({
        message: 'Sales return processed successfully',
        salesReturn: formatReturnDto(createdReturn, createdReturnItems, userRole)
      });
    });
  } catch (error: any) {
    if (error.code === '23505') {
      try {
        const cached = await fetchCachedReturn();
        if (cached) {
          if (cached.conflict) {
            return res.status(409).json({
              error: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency key has already been used with different return parameters.'
            });
          }
          return res.status(200).json({
            message: 'Return transaction completed (idempotent cached response)',
            salesReturn: cached.dto
          });
        }
      } catch (cacheErr) {
        console.error('Return 23505 cache fetch error:', cacheErr);
        if (isDatabaseUnavailable(cacheErr)) return sendDatabaseUnavailable(res);
      }
    }
    console.error('Process sales return error:', error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to process sales return',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  }
});

/**
 * GET /api/v1/sales/:id/return-eligibility
 * Server-computed return window status for the return dialog (days since the bill, late or not).
 */
saleRouter.get('/:id/return-eligibility', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const saleRes = await pool.query(`SELECT id, created_at, status FROM sales WHERE id = $1`, [String(req.params.id)]);
    if (saleRes.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Sale not found' });
    }
    const business = await loadBusinessSettings(pool);
    const todayColombo = getColomboDateFormatted(new Date());
    const days = daysSinceBill(saleRes.rows[0].created_at, todayColombo);
    const isLate = !isInsideReturnWindow(days, business.returnWindowDays);
    const role = req.user!.role;
    return res.json({
      saleId: saleRes.rows[0].id,
      saleBusinessDate: getColomboDateFormatted(new Date(saleRes.rows[0].created_at)),
      todayBusinessDate: todayColombo,
      daysSinceSale: days,
      windowDays: business.returnWindowDays,
      isLateReturn: isLate,
      /** Late returns: full refund, item is not restocked but queued for the supplier. */
      lateReturnAllowedForRole: role === 'owner' || role === 'pharmacist'
    });
  } catch (error: any) {
    console.error('Return eligibility error:', error);
    return sendServerError(res, error, 'Failed to check return eligibility');
  }
});

/**
 * GET /api/v1/sales/:id/returns
 * List all returns processed for a given sale
 */
saleRouter.get('/:id/returns', async (req: AuthenticatedRequest, res: Response) => {
  const saleId = String(req.params.id);
  const userRole = req.user!.role;

  try {
    const returnsRes = await pool.query(
      `SELECT sr.*, u.username as processed_by_username
       FROM sales_returns sr
       JOIN users u ON sr.processed_by = u.id
       WHERE sr.original_sale_id = $1
       ORDER BY sr.created_at DESC`,
      [saleId]
    );

    const returnsWithItems = [];
    for (const ret of returnsRes.rows) {
      const itemsRes = await pool.query(
        `SELECT sri.*, p.name as product_name, b.batch_no
         FROM sales_return_items sri
         JOIN sale_items si ON sri.sale_item_id = si.id
         JOIN products p ON si.product_id = p.id
         JOIN batches b ON sri.batch_id = b.id
         WHERE sri.sales_return_id = $1`,
        [ret.id]
      );
      returnsWithItems.push(formatReturnDto(ret, itemsRes.rows, userRole));
    }

    return res.json({ returns: returnsWithItems });
  } catch (error: any) {
    console.error('Get sale returns error:', error);
    return sendServerError(res, error, 'Failed to retrieve returns for sale');
  }
});
