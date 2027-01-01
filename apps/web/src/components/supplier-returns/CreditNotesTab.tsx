import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Decimal from 'decimal.js';
import { AlertTriangle, CheckCircle2, Loader2, ReceiptText } from 'lucide-react';
import { api } from '../../utils/api.js';
import { formatMoney } from '../../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../../utils/errors.js';
import { colomboToday } from '../../utils/reportFormat.js';
import { differenceLabel } from './StockReturnsTab.js';

export interface CreditableReturn {
  supplierReturnId: string;
  returnNo: string;
  source: 'stock' | 'pending_queue';
  sentDate: string;
  reason: string;
  valueAtCost: string;
  items: { productName: string; batchNo: string; quantity: string; valueAtCost: string }[];
}

export interface CreditNote {
  id: string;
  supplierName: string;
  creditNoteNumber: string;
  creditNoteDate: string;
  totalAmount: string;
  valueAtCost: string;
  difference: string;
  notes: string | null;
  createdBy: string;
  allocations: { supplierReturnId: string; returnNo: string; allocatedAmount: string; valueAtCost: string }[];
}

interface SupplierOption {
  id: string;
  name: string;
}

const PAGE_SIZE = 20;
const isAmount = (v: string) => /^\d{1,10}(\.\d{1,2})?$/.test(v.trim()) && new Decimal(v.trim()).gt(0);

/** Sum of the amounts entered per return, or null while any of them is not a valid amount. */
export function sumAllocations(amounts: string[]): Decimal | null {
  if (amounts.some((a) => !isAmount(a))) return null;
  return amounts.reduce((s, a) => s.plus(a.trim()), new Decimal(0));
}

const input = 'mt-1 w-full px-2 py-1.5 border border-slate-300 rounded text-xs font-normal text-slate-900 bg-white';

const SOURCE_LABEL: Record<CreditableReturn['source'], string> = { stock: 'From stock', pending_queue: 'Late customer return' };

/** One supplier credit note covering one or more returns, and the history of recorded notes. */
export const CreditNotesTab: React.FC<{ suppliers: SupplierOption[] }> = ({ suppliers }) => {
  const [supplierId, setSupplierId] = useState('');
  const [number, setNumber] = useState('');
  const [date, setDate] = useState('');
  const [total, setTotal] = useState('');
  const [notes, setNotes] = useState('');
  const [returns, setReturns] = useState<CreditableReturn[]>([]);
  const [isLoadingReturns, setIsLoadingReturns] = useState(false);
  /** Ticked returns: supplierReturnId -> amount as typed. */
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const keyRef = useRef<string>(crypto.randomUUID());

  const [history, setHistory] = useState<{ total: number; creditNotes: CreditNote[] }>({ total: 0, creditNotes: [] });
  const [historySupplier, setHistorySupplier] = useState('');
  const [offset, setOffset] = useState(0);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const loadReturns = useCallback(async (id: string, isCurrent: () => boolean = () => true) => {
    setReturns([]);
    setAmounts({});
    if (!id) return;
    setIsLoadingReturns(true);
    try {
      const res = await api.get<{ returns: CreditableReturn[] }>(`/supplier-returns/creditable?supplierId=${id}`);
      if (isCurrent()) setReturns(res.returns || []);
    } catch (err) {
      if (isCurrent()) setError(getFriendlyErrorMessage(err));
    } finally {
      if (isCurrent()) setIsLoadingReturns(false);
    }
  }, []);

  useEffect(() => {
    let current = true;
    loadReturns(supplierId, () => current);
    return () => {
      current = false;
    };
  }, [supplierId, loadReturns]);

  const loadHistory = useCallback(async () => {
    setHistoryError(null);
    try {
      const filter = historySupplier ? `&supplierId=${historySupplier}` : '';
      const res = await api.get<{ total: number; creditNotes: CreditNote[] }>(
        `/supplier-credit-notes?limit=${PAGE_SIZE}&offset=${offset}${filter}`
      );
      setHistory({ total: res.total ?? 0, creditNotes: res.creditNotes || [] });
    } catch (err) {
      setHistoryError(getFriendlyErrorMessage(err));
    }
  }, [historySupplier, offset]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const ticked = returns.filter((r) => amounts[r.supplierReturnId] !== undefined);
  const sum = useMemo(() => sumAllocations(ticked.map((r) => amounts[r.supplierReturnId])), [ticked, amounts]);
  const difference = sum && isAmount(total) ? new Decimal(total.trim()).minus(sum) : null;

  const toggle = (r: CreditableReturn) =>
    setAmounts((prev) => {
      const next = { ...prev };
      if (next[r.supplierReturnId] === undefined) next[r.supplierReturnId] = r.valueAtCost;
      else delete next[r.supplierReturnId];
      return next;
    });

  const problem = (): string | null => {
    if (!supplierId) return 'Choose the supplier who sent the credit note.';
    if (!number.trim()) return 'Enter the credit note number.';
    if (!date) return 'Enter the date printed on the credit note.';
    if (date > colomboToday()) return 'The credit note date cannot be in the future.';
    if (!isAmount(total)) return 'Enter the credit note total (e.g. 1250.00).';
    if (ticked.length === 0) return 'Tick the returns this credit note covers.';
    if (!sum) return 'Enter an amount greater than 0 for each ticked return (at most 2 decimals).';
    if (!difference?.isZero()) return 'The amounts per return must add up to the credit note total.';
    return null;
  };

  const save = async () => {
    setMessage(null);
    const invalid = problem();
    setError(invalid);
    if (invalid) return;
    setIsSaving(true);
    try {
      await api.post('/supplier-credit-notes', {
        supplierId,
        creditNoteNumber: number.trim(),
        creditNoteDate: date,
        totalAmount: new Decimal(total.trim()).toFixed(2),
        notes: notes.trim() || undefined,
        allocations: ticked.map((r) => ({
          supplierReturnId: r.supplierReturnId,
          amount: new Decimal(amounts[r.supplierReturnId].trim()).toFixed(2)
        })),
        idempotencyKey: keyRef.current
      });
      setMessage(
        `Credit note ${number.trim()} for ${formatMoney(new Decimal(total.trim()).toFixed(2))} recorded against ${ticked.length} return(s). The supplier balance is reduced by this amount.`
      );
      keyRef.current = crypto.randomUUID();
      setNumber('');
      setDate('');
      setTotal('');
      setNotes('');
      window.dispatchEvent(new Event('pending-supplier-returns-changed'));
      await loadReturns(supplierId);
      if (offset === 0) await loadHistory();
      else setOffset(0);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <section className="bg-white rounded-lg border border-slate-200 shadow-sm p-4 space-y-3 text-xs" aria-label="Record credit note">
        <div>
          <h2 className="text-sm font-bold text-slate-800 flex items-center gap-2">
            <ReceiptText className="w-4 h-4" /> Record credit note
          </h2>
          <p className="text-slate-500">
            One note can cover several returns: late customer returns that were sent, and returns from stock. The supplier balance
            goes down by the total on the note, which may differ from the value at cost.
          </p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <label className="font-semibold text-slate-600">
            Supplier
            <select aria-label="Credit note supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className={input}>
              <option value="">Choose…</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="font-semibold text-slate-600">
            Credit note number
            <input aria-label="Credit note number" maxLength={100} value={number} onChange={(e) => setNumber(e.target.value)} className={input} />
          </label>
          <label className="font-semibold text-slate-600">
            Date on the note
            <input aria-label="Credit note date" type="date" max={colomboToday()} value={date} onChange={(e) => setDate(e.target.value)} className={input} />
          </label>
          <label className="font-semibold text-slate-600">
            Total on the note (Rs.)
            <input aria-label="Credit note total" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} className={input} />
          </label>
        </div>

        {supplierId &&
          (isLoadingReturns ? (
            <p className="text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin inline mr-1" /> Loading returns…
            </p>
          ) : returns.length === 0 ? (
            <p className="text-slate-500">No return to this supplier is waiting for a credit.</p>
          ) : (
            <table className="w-full text-left" data-testid="creditable-returns">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-2 py-2 w-8"></th>
                  <th className="px-2 py-2">Return</th>
                  <th className="px-2 py-2">Sent</th>
                  <th className="px-2 py-2">Items</th>
                  <th className="px-2 py-2 text-right">Value at cost</th>
                  <th className="px-2 py-2 w-36">Credited (Rs.)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {returns.map((r) => {
                  const amount = amounts[r.supplierReturnId];
                  return (
                    <tr key={r.supplierReturnId}>
                      <td className="px-2 py-2">
                        <input type="checkbox" aria-label={`Cover ${r.returnNo}`} checked={amount !== undefined} onChange={() => toggle(r)} />
                      </td>
                      <td className="px-2 py-2">
                        <span className="font-mono">{r.returnNo}</span>
                        <div className="text-slate-500">{SOURCE_LABEL[r.source]}</div>
                      </td>
                      <td className="px-2 py-2">{r.sentDate}</td>
                      <td className="px-2 py-2 text-slate-600">{r.items.map((i) => `${i.productName} ×${i.quantity}`).join(', ')}</td>
                      <td className="px-2 py-2 text-right">{formatMoney(r.valueAtCost)}</td>
                      <td className="px-2 py-2">
                        <input
                          aria-label={`Amount for ${r.returnNo}`}
                          inputMode="decimal"
                          disabled={amount === undefined}
                          value={amount ?? ''}
                          onChange={(e) => setAmounts((prev) => ({ ...prev, [r.supplierReturnId]: e.target.value }))}
                          className="w-full px-2 py-1 border border-slate-300 rounded text-right disabled:bg-slate-100"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ))}

        {ticked.length > 0 && (
          <p data-testid="allocation-sum" className="text-slate-700">
            {ticked.length} return(s) ticked, adding up to <strong>{sum ? formatMoney(sum.toFixed(2)) : '—'}</strong>
            {difference?.isZero() && <span className="text-emerald-700"> (matches the note)</span>}
          </p>
        )}
        {ticked.length > 0 && difference && !difference.isZero() && (
          <p data-testid="allocation-difference" className="flex items-center gap-1.5 font-semibold text-amber-800 bg-amber-50 border border-amber-300 rounded px-3 py-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            {formatMoney(difference.abs().toFixed(2))} {difference.isNegative() ? 'more than the note total' : 'of the note is not assigned to a return'}
          </p>
        )}

        <label className="block font-semibold text-slate-600">
          Notes (optional)
          <input aria-label="Credit note remarks" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} className={input} />
        </label>
        {error && (
          <p role="alert" className="flex items-center gap-1.5 text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
          </p>
        )}
        {message && (
          <p role="status" className="flex items-center gap-1.5 text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" /> {message}
          </p>
        )}
        <button
          type="button"
          onClick={save}
          disabled={isSaving}
          className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded font-semibold"
        >
          {isSaving ? 'Saving…' : 'Save credit note'}
        </button>
      </section>

      <section className="bg-white rounded-lg border border-slate-200 shadow-sm p-4 space-y-3 text-xs" aria-label="Credit note history">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-800">Recorded credit notes</h2>
          <select
            aria-label="History supplier"
            value={historySupplier}
            onChange={(e) => {
              setOffset(0);
              setHistorySupplier(e.target.value);
            }}
            className="px-2 py-1 border border-slate-300 rounded bg-white"
          >
            <option value="">All suppliers</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        {historyError && <p role="alert" className="text-red-700">{historyError}</p>}
        {history.creditNotes.length === 0 ? (
          <p className="text-slate-500">No credit notes recorded.</p>
        ) : (
          <table className="w-full text-left" data-testid="credit-note-history">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-2 py-2">Number</th>
                <th className="px-2 py-2">Date</th>
                <th className="px-2 py-2">Supplier</th>
                <th className="px-2 py-2">Returns covered</th>
                <th className="px-2 py-2 text-right">Value at cost</th>
                <th className="px-2 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {history.creditNotes.map((n) => (
                <tr key={n.id}>
                  <td className="px-2 py-2 font-mono font-semibold">{n.creditNoteNumber}</td>
                  <td className="px-2 py-2">{n.creditNoteDate}</td>
                  <td className="px-2 py-2">{n.supplierName}</td>
                  <td className="px-2 py-2">
                    {n.allocations.map((a) => (
                      <div key={a.supplierReturnId}>
                        <span className="font-mono">{a.returnNo}</span> {formatMoney(a.allocatedAmount)}
                      </div>
                    ))}
                  </td>
                  <td className="px-2 py-2 text-right">{formatMoney(n.valueAtCost)}</td>
                  <td className="px-2 py-2 text-right font-bold">
                    {formatMoney(n.totalAmount)}
                    {differenceLabel(n.difference) && <div className="font-normal text-slate-600">{differenceLabel(n.difference)}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {history.total > PAGE_SIZE && (
          <div className="flex items-center justify-between text-slate-600">
            <span>
              {offset + 1}–{Math.min(offset + PAGE_SIZE, history.total)} of {history.total}
            </span>
            <span className="space-x-2">
              <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))} className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40">
                Prev
              </button>
              <button type="button" disabled={offset + PAGE_SIZE >= history.total} onClick={() => setOffset(offset + PAGE_SIZE)} className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40">
                Next
              </button>
            </span>
          </div>
        )}
      </section>
    </div>
  );
};
