import React, { useCallback, useEffect, useRef, useState } from 'react';
import Decimal from 'decimal.js';
import { AlertTriangle, CheckCircle2, Clock, Loader2, Truck, X, XCircle } from 'lucide-react';
import { api } from '../../utils/api.js';
import { formatMoney } from '../../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../../utils/errors.js';

export type ExpiryGroup = 'return_window' | 'urgent' | 'past_deadline' | 'expired';

export interface ExpiringBatch {
  batchId: string;
  batchNo: string;
  productName: string;
  expiryDate: string;
  daysToExpiry: number;
  group: ExpiryGroup;
  daysToReturnDeadline: number;
  quantity: string;
  valueAtCost: string;
  unitCost: string;
  supplierId: string | null;
  supplierName: string | null;
  supplierMissing: boolean;
  usesSupplierOverride: boolean;
  supplierReturnOpen: boolean;
  quantityAlreadyReturned: string;
}

interface ExpiringResponse {
  asOf: string;
  settings: { startDays: number; urgentDays: number; deadlineDays: number };
  groups: Record<ExpiryGroup, { batchCount: number; quantity: string; valueAtCost: string }>;
  total: number;
  items: ExpiringBatch[];
}

interface SupplierOption {
  id: string;
  name: string;
}

/** Urgent first: it is the group with the least time left to act. */
const GROUPS: { id: ExpiryGroup; label: string; hint: string; style: string; icon: typeof Clock }[] = [
  { id: 'urgent', label: 'Urgent: return now', hint: 'Few days left before the supplier refuses it', style: 'bg-orange-100 text-orange-900 border-orange-400', icon: AlertTriangle },
  { id: 'return_window', label: 'Return window', hint: 'The supplier still accepts it', style: 'bg-sky-100 text-sky-900 border-sky-400', icon: Truck },
  { id: 'past_deadline', label: 'Past return deadline', hint: 'Supplier no longer accepts it: sell first or write off', style: 'bg-slate-200 text-slate-800 border-slate-400', icon: Clock },
  { id: 'expired', label: 'Expired', hint: 'Write off in Stock & Expiry', style: 'bg-red-100 text-red-900 border-red-400', icon: XCircle }
];
const groupOf = (id: ExpiryGroup) => GROUPS.find((g) => g.id === id)!;
const PAGE_SIZE = 100;

const isReturnable = (b: ExpiringBatch) => b.group === 'urgent' || b.group === 'return_window';

/** Quantity to return, as typed: > 0, at most 2 decimals, not more than the batch holds. */
export function validateReturnQuantity(raw: string, available: string): string | null {
  const v = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(v) || new Decimal(v).lte(0)) return 'Enter a quantity greater than 0 (at most 2 decimals).';
  if (new Decimal(v).gt(available)) return `Only ${available} in stock for this batch.`;
  return null;
}

function daysLabel(b: ExpiringBatch): string {
  if (b.daysToExpiry < 0) return `expired ${-b.daysToExpiry}d ago`;
  if (b.daysToExpiry === 0) return 'expires today';
  return `${b.daysToExpiry}d left`;
}

/** Stock close to expiry, by what can still be done with it. Listing only: selling is not blocked. */
export const ExpiringSoonTab: React.FC<{ suppliers: SupplierOption[] }> = ({ suppliers }) => {
  const [group, setGroup] = useState<ExpiryGroup | null>(null);
  const [supplierFilter, setSupplierFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<ExpiringResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [returning, setReturning] = useState<ExpiringBatch | null>(null);
  const [quantity, setQuantity] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const keyRef = useRef<string>(crypto.randomUUID());
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setIsLoading(true);
    setError(null);
    try {
      const qs = [
        `limit=${PAGE_SIZE}`,
        `offset=${offset}`,
        ...(group ? [`group=${group}`] : []),
        ...(supplierFilter ? [`supplierId=${supplierFilter}`] : [])
      ].join('&');
      const res = await api.get<ExpiringResponse>(`/supplier-returns/expiring?${qs}`);
      if (request === requestRef.current) setData(res);
    } catch (err) {
      if (request === requestRef.current) setError(getFriendlyErrorMessage(err));
    } finally {
      if (request === requestRef.current) setIsLoading(false);
    }
  }, [group, supplierFilter, offset]);

  useEffect(() => {
    load();
  }, [load]);

  const openReturn = (b: ExpiringBatch) => {
    setReturning(b);
    setQuantity(b.quantity);
    setSupplierId(b.supplierId ?? '');
    setReason(`Near expiry (${b.expiryDate})`);
    setFormError(null);
    setMessage(null);
    keyRef.current = crypto.randomUUID();
  };

  const quantityError = returning ? validateReturnQuantity(quantity, returning.quantity) : null;
  const valueAtCost = returning && !quantityError ? new Decimal(quantity.trim()).times(returning.unitCost).toFixed(2) : null;

  const submitReturn = async () => {
    if (!returning) return;
    const invalid =
      quantityError ?? (!supplierId ? 'Choose the supplier it is going back to.' : !reason.trim() ? 'A reason is required.' : null);
    setFormError(invalid);
    if (invalid) return;
    setIsSaving(true);
    try {
      const res = await api.post<{ supplierReturn?: { returnNo?: string } }>('/supplier-returns', {
        supplierId,
        reason: reason.trim(),
        items: [{ batchId: returning.batchId, quantity: Number(quantity.trim()) }],
        idempotencyKey: keyRef.current
      });
      setMessage(`Return ${res?.supplierReturn?.returnNo ?? ''} created for ${returning.productName} (${returning.batchNo}), quantity ${quantity.trim()}. Record the credit note when the supplier sends it.`);
      setReturning(null);
      window.dispatchEvent(new Event('pending-supplier-returns-changed'));
      await load();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3" role="group" aria-label="Expiry groups">
        {GROUPS.map((g) => {
          const t = data?.groups?.[g.id];
          const Icon = g.icon;
          return (
            <button
              key={g.id}
              type="button"
              aria-pressed={group === g.id}
              data-testid={`expiry-group-${g.id}`}
              onClick={() => {
                setOffset(0);
                setGroup(group === g.id ? null : g.id);
              }}
              className={`text-left border rounded-lg p-3 ${g.style} ${group === g.id ? 'ring-2 ring-offset-1 ring-slate-700' : ''}`}
            >
              <span className="flex items-center gap-1.5 font-bold">
                <Icon className="w-4 h-4" /> {g.label}
              </span>
              <span className="block mt-1 text-base font-bold">{t?.batchCount ?? 0} batch(es)</span>
              <span className="block">{formatMoney(t?.valueAtCost ?? '0.00')} at cost</span>
              <span className="block mt-1 text-[11px]">{g.hint}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-slate-600">
          {data &&
            `As of ${data.asOf}. Returnable from ${data.settings.startDays} to ${data.settings.deadlineDays} days before expiry (urgent from ${data.settings.urgentDays}), unless the supplier has its own window. These items can still be sold.`}
        </p>
        <select
          aria-label="Filter by supplier"
          value={supplierFilter}
          onChange={(e) => {
            setOffset(0);
            setSupplierFilter(e.target.value);
          }}
          className="px-2 py-1 border border-slate-300 rounded bg-white"
        >
          <option value="">All suppliers</option>
          <option value="none">No supplier recorded</option>
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      {error && <p role="alert" className="text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{error}</p>}
      {message && (
        <p role="status" className="flex items-center gap-1.5 text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
          <CheckCircle2 className="w-4 h-4" /> {message}
        </p>
      )}

      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-x-auto">
        {isLoading && !data ? (
          <p className="p-4 text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin inline mr-1" /> Loading…
          </p>
        ) : !data || data.items.length === 0 ? (
          <p className="p-4 text-slate-500">No stock in this group.</p>
        ) : (
          <table className="w-full text-left" data-testid="expiring-table">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Product</th>
                <th className="px-3 py-2">Batch</th>
                <th className="px-3 py-2">Expiry</th>
                <th className="px-3 py-2 text-right">Qty</th>
                <th className="px-3 py-2 text-right">Value at cost</th>
                <th className="px-3 py-2">Supplier</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.items.map((b) => {
                const g = groupOf(b.group);
                return (
                  <tr key={b.batchId}>
                    <td className="px-3 py-2">
                      <span className={`inline-block px-2 py-0.5 border rounded-full text-[10px] font-semibold whitespace-nowrap ${g.style}`}>{g.label}</span>
                    </td>
                    <td className="px-3 py-2 font-semibold text-slate-900">{b.productName}</td>
                    <td className="px-3 py-2 font-mono">{b.batchNo}</td>
                    <td className="px-3 py-2">
                      {b.expiryDate} <span className="text-slate-500">({daysLabel(b)})</span>
                      {isReturnable(b) && (
                        <div className="text-slate-500">
                          {b.daysToReturnDeadline === 0 ? 'Last day to return' : `${b.daysToReturnDeadline}d left to return`}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">{b.quantity}</td>
                    <td className="px-3 py-2 text-right">{formatMoney(b.valueAtCost)}</td>
                    <td className="px-3 py-2">
                      {b.supplierMissing ? <span className="text-amber-800">No supplier recorded (standard window used)</span> : b.supplierName}
                      {b.usesSupplierOverride && <div className="text-slate-500">Own return window</div>}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {b.supplierReturnOpen && <div className="text-amber-800">Units of this batch are already being returned</div>}
                      {new Decimal(b.quantityAlreadyReturned).gt(0) && <div className="text-slate-500">{b.quantityAlreadyReturned} already returned</div>}
                      {isReturnable(b) && (
                        <button
                          type="button"
                          onClick={() => openReturn(b)}
                          className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-semibold whitespace-nowrap"
                        >
                          Create supplier return
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {data && data.total > PAGE_SIZE && (
          <div className="flex items-center justify-between p-3 border-t border-slate-100 text-slate-600">
            <span>
              {offset + 1}–{Math.min(offset + PAGE_SIZE, data.total)} of {data.total}
            </span>
            <span className="space-x-2">
              <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))} className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40">
                Prev
              </button>
              <button type="button" disabled={offset + PAGE_SIZE >= data.total} onClick={() => setOffset(offset + PAGE_SIZE)} className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40">
                Next
              </button>
            </span>
          </div>
        )}
      </div>

      {returning && (
        <div className="fixed inset-0 bg-slate-900/60 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-label="Create supplier return">
          <div className="bg-white border border-slate-200 rounded-xl shadow-2xl p-5 w-full max-w-md space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">Return to supplier</h2>
              <button type="button" aria-label="Close" onClick={() => setReturning(null)}>
                <X className="w-4 h-4 text-slate-500" />
              </button>
            </div>
            <p className="text-slate-600">
              {returning.productName}, batch {returning.batchNo}, expires {returning.expiryDate}. {returning.quantity} in stock.
            </p>
            <label className="block font-semibold text-slate-600">
              Quantity
              <input aria-label="Return quantity" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} className="mt-1 w-full px-2 py-1.5 border border-slate-300 rounded font-normal" />
            </label>
            <label className="block font-semibold text-slate-600">
              Supplier
              {returning.supplierId ? (
                <span className="block mt-1 font-normal text-slate-900">{returning.supplierName}</span>
              ) : (
                <select aria-label="Return supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className="mt-1 w-full px-2 py-1.5 border border-slate-300 rounded font-normal bg-white">
                  <option value="">Choose…</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              )}
            </label>
            <label className="block font-semibold text-slate-600">
              Reason
              <input aria-label="Return reason" value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full px-2 py-1.5 border border-slate-300 rounded font-normal" />
            </label>
            <p className="text-amber-900 bg-amber-50 border border-amber-300 rounded px-3 py-2">
              Saving takes the quantity out of stock now{valueAtCost ? ` (${formatMoney(valueAtCost)} at cost)` : ''}. Supplier balance will reduce
              when the credit note is recorded.
            </p>
            {formError && <p role="alert" className="text-red-700">{formError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setReturning(null)} className="px-3 py-1.5 border border-slate-300 rounded">
                Cancel
              </button>
              <button type="button" onClick={submitReturn} disabled={isSaving} className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded font-semibold">
                {isSaving ? 'Saving…' : 'Create return'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
