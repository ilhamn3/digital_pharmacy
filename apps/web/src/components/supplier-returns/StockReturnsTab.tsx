import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.js';
import { api } from '../../utils/api.js';
import { formatMoney } from '../../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../../utils/errors.js';

export type CreditStatus = 'awaiting_credit' | 'credited' | 'written_off' | 'credited_at_return';

export interface StockReturn {
  id: string;
  returnNo: string;
  supplierName: string;
  totalAmount: string;
  reason: string;
  businessDate: string;
  creditStatus: CreditStatus;
  credit: { amount: string; difference: string; reference: string } | null;
  writeOff: { reason: string } | null;
  items: { productName: string; batchNo: string; quantity: string }[];
}

const STATUS: Record<CreditStatus, { label: string; style: string }> = {
  awaiting_credit: { label: 'Awaiting credit', style: 'bg-amber-100 text-amber-900 border-amber-400' },
  credited: { label: 'Credited', style: 'bg-emerald-100 text-emerald-900 border-emerald-400' },
  written_off: { label: 'Written off', style: 'bg-slate-200 text-slate-800 border-slate-400' },
  credited_at_return: { label: 'Credited when returned', style: 'bg-slate-100 text-slate-700 border-slate-300' }
};
const PAGE_SIZE = 50;

/** "+Rs. 1.00 above cost" / "Rs. 1.00 below cost"; null when the credit equals the cost. */
export function differenceLabel(difference: string): string | null {
  if (/^-?0+(\.0+)?$/.test(difference)) return null;
  return difference.startsWith('-') ? `${formatMoney(difference.slice(1))} below cost` : `${formatMoney(difference)} above cost`;
}

/**
 * Returns made from stock. The stock left when the return was created; the supplier balance falls only
 * when the credit note is recorded (Credit notes tab). Owner only: write off what will not be credited.
 */
export const StockReturnsTab: React.FC = () => {
  const { user } = useAuth();
  const [status, setStatus] = useState<CreditStatus | 'all'>('awaiting_credit');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; supplierReturns: StockReturn[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [writingOff, setWritingOff] = useState<StockReturn | null>(null);
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setError(null);
    try {
      const filter = status === 'all' ? '' : `&creditStatus=${status}`;
      const res = await api.get<{ total: number; supplierReturns: StockReturn[] }>(
        `/supplier-returns?source=stock&limit=${PAGE_SIZE}&offset=${offset}${filter}`
      );
      if (request === requestRef.current) setData(res);
    } catch (err) {
      if (request === requestRef.current) setError(getFriendlyErrorMessage(err));
    }
  }, [status, offset]);

  useEffect(() => {
    load();
  }, [load]);

  const submitWriteOff = async () => {
    if (!writingOff) return;
    if (reason.trim().length < 3) return setFormError('Enter a reason (at least 3 characters).');
    setIsSaving(true);
    setFormError(null);
    try {
      await api.post(`/supplier-returns/${writingOff.id}/write-off`, { reason: reason.trim() });
      setMessage(`${writingOff.returnNo} written off. The supplier balance is unchanged.`);
      setWritingOff(null);
      window.dispatchEvent(new Event('pending-supplier-returns-changed'));
      await load();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err));
    } finally {
      setIsSaving(false);
    }
  };

  const returns = data?.supplierReturns ?? [];
  return (
    <div className="space-y-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-slate-600">
          Stock sent back to a supplier. The supplier balance will reduce when the credit note is recorded in Credit notes.
        </p>
        <select
          aria-label="Credit status"
          value={status}
          onChange={(e) => {
            setOffset(0);
            setStatus(e.target.value as CreditStatus | 'all');
          }}
          className="px-2 py-1 border border-slate-300 rounded bg-white"
        >
          {(Object.keys(STATUS) as CreditStatus[]).map((s) => (
            <option key={s} value={s}>
              {STATUS[s].label}
            </option>
          ))}
          <option value="all">All</option>
        </select>
      </div>
      {error && <p role="alert" className="text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{error}</p>}
      {message && (
        <p role="status" className="flex items-center gap-1.5 text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
          <CheckCircle2 className="w-4 h-4" /> {message}
        </p>
      )}

      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-x-auto">
        {!data && !error ? (
          <p className="p-4 text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin inline mr-1" /> Loading…
          </p>
        ) : returns.length === 0 ? (
          <p className="p-4 text-slate-500">No returns with this status.</p>
        ) : (
          <table className="w-full text-left" data-testid="stock-returns-table">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-2">Return</th>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Supplier</th>
                <th className="px-3 py-2">Items</th>
                <th className="px-3 py-2 text-right">Value at cost</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {returns.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 font-mono">{r.returnNo}</td>
                  <td className="px-3 py-2">{new Date(r.businessDate).toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' })}</td>
                  <td className="px-3 py-2">{r.supplierName}</td>
                  <td className="px-3 py-2 text-slate-600">{r.items.map((i) => `${i.productName} ×${i.quantity}`).join(', ')}</td>
                  <td className="px-3 py-2 text-right">{formatMoney(r.totalAmount)}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-block px-2 py-0.5 border rounded-full text-[10px] font-semibold whitespace-nowrap ${STATUS[r.creditStatus].style}`}>
                      {STATUS[r.creditStatus].label}
                    </span>
                    {r.credit && (
                      <div className="text-slate-600">
                        {formatMoney(r.credit.amount)} on {r.credit.reference}
                        {differenceLabel(r.credit.difference) && ` (${differenceLabel(r.credit.difference)})`}
                      </div>
                    )}
                    {r.writeOff && <div className="text-slate-600">{r.writeOff.reason}</div>}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {user?.role === 'owner' && r.creditStatus === 'awaiting_credit' && (
                      <button
                        type="button"
                        onClick={() => {
                          setWritingOff(r);
                          setReason('');
                          setFormError(null);
                          setMessage(null);
                        }}
                        className="px-2 py-1 border border-red-300 text-red-700 hover:bg-red-50 rounded whitespace-nowrap"
                      >
                        Write off
                      </button>
                    )}
                  </td>
                </tr>
              ))}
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

      {writingOff && (
        <div className="fixed inset-0 bg-slate-900/60 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-label="Write off return">
          <div className="bg-white border border-slate-200 rounded-xl shadow-2xl p-5 w-full max-w-md space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">Write off {writingOff.returnNo}</h2>
              <button type="button" aria-label="Close" onClick={() => setWritingOff(null)}>
                <X className="w-4 h-4 text-slate-500" />
              </button>
            </div>
            <p className="text-slate-600">
              Use this when {writingOff.supplierName} will not credit the return. {formatMoney(writingOff.totalAmount)} at cost becomes a loss: what
              we owe the supplier stays the same, and the stock does not come back. This cannot be undone.
            </p>
            <label className="block font-semibold text-slate-600">
              Reason (required)
              <input aria-label="Write-off reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full px-2 py-1.5 border border-slate-300 rounded font-normal" />
            </label>
            {formError && <p role="alert" className="text-red-700">{formError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setWritingOff(null)} className="px-3 py-1.5 border border-slate-300 rounded">
                Cancel
              </button>
              <button type="button" onClick={submitWriteOff} disabled={isSaving} className="px-3 py-1.5 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white rounded font-semibold">
                {isSaving ? 'Writing off…' : 'Confirm write-off'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
