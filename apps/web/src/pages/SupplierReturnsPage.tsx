import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Decimal from 'decimal.js';
import { api } from '../utils/api.js';
import { useAuth } from '../context/AuthContext.js';
import { formatMoney } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { CreditNotesTab } from '../components/supplier-returns/CreditNotesTab.js';
import { ExpiringSoonTab } from '../components/supplier-returns/ExpiringSoonTab.js';
import { StockReturnsTab } from '../components/supplier-returns/StockReturnsTab.js';
import { Loader2, Truck, Trash2, AlertTriangle, CheckCircle2, X, BadgeCheck } from 'lucide-react';

export type PendingStatus = 'pending' | 'sent_to_supplier' | 'supplier_credited' | 'written_off';

export interface PendingItem {
  id: string;
  productId: string;
  productName: string;
  batchId: string;
  batchNo: string;
  expiryDate: string;
  supplierId: string | null;
  supplierName: string | null;
  quantity: string;
  unitCost: string;
  valueAtCost: string;
  status: PendingStatus;
  salesReturnNo: string | null;
  returnDate: string;
  daysWaiting: number;
  supplierReturnId: string | null;
  supplierReturnNo: string | null;
  sentAt: string | null;
  supplierCreditId: string | null;
  creditedAmount: string | null;
  creditReference: string | null;
  resolutionReason: string | null;
}

interface PendingResponse {
  pendingCount: number;
  awaitingCreditCount: number;
  totalValueAtCost: string;
  items: PendingItem[];
}

interface SupplierOption {
  id: string;
  name: string;
  isActive: boolean;
}

type StatusFilter = PendingStatus | 'all';

export const STATUS_LABEL: Record<PendingStatus, string> = {
  pending: 'Awaiting return',
  sent_to_supplier: 'Sent, awaiting credit',
  supplier_credited: 'Supplier credited',
  written_off: 'Written off'
};

/** One shipment (supplier return) waiting for the supplier's credit note. */
export interface Shipment {
  supplierReturnId: string;
  supplierReturnNo: string | null;
  supplierName: string | null;
  items: PendingItem[];
  valueAtCost: string;
}

/** Groups sent items by shipment; value at cost covers only the items still awaiting credit. */
export function groupShipments(items: PendingItem[]): Shipment[] {
  const map = new Map<string, Shipment>();
  for (const i of items) {
    if (i.status !== 'sent_to_supplier' || !i.supplierReturnId) continue;
    const s = map.get(i.supplierReturnId) ?? {
      supplierReturnId: i.supplierReturnId,
      supplierReturnNo: i.supplierReturnNo,
      supplierName: i.supplierName,
      items: [],
      valueAtCost: '0.00'
    };
    s.items.push(i);
    s.valueAtCost = new Decimal(s.valueAtCost).plus(i.valueAtCost).toFixed(2);
    map.set(i.supplierReturnId, s);
  }
  return Array.from(map.values());
}

/** Validates a credit amount as entered: > 0, at most 2 decimals. Returns an error or null. */
export function validateCreditAmount(raw: string): string | null {
  const v = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return 'Enter the amount on the supplier credit note (e.g. 1250.00).';
  if (new Decimal(v).lte(0)) return 'The credit must be more than 0. If the supplier refused, write the items off instead.';
  return null;
}

type PageTab = 'late' | 'stock' | 'credit-notes' | 'expiring';
const TABS: { id: PageTab; label: string }[] = [
  { id: 'late', label: 'Late customer returns' },
  { id: 'stock', label: 'Returns from stock' },
  { id: 'credit-notes', label: 'Credit notes' },
  { id: 'expiring', label: 'Expiring soon' }
];

/** Opens on the tab named in `?tab=` (the expiry banner links to `?tab=expiring`). */
function initialTab(): PageTab {
  const wanted = new URLSearchParams(window.location.search).get('tab');
  return TABS.find((t) => t.id === wanted)?.id ?? 'late';
}

/** Owner and pharmacist only (route registry and API). */
export const SupplierReturnsPage: React.FC = () => {
  const [tab, setTab] = useState<PageTab>(initialTab);
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([]);

  useEffect(() => {
    api
      .get<{ suppliers: SupplierOption[] }>('/suppliers?limit=200')
      .then((res) => setSuppliers(res.suppliers || []))
      .catch(() => setSuppliers([]));
  }, []);

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div role="tablist" aria-label="Supplier returns" className="flex gap-1 border-b border-slate-300">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`px-4 py-2 text-xs font-semibold rounded-t-lg border border-b-0 ${
              tab === t.id ? 'bg-white border-slate-300 text-emerald-700' : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {/* A credit note or a return can still belong to a supplier that is no longer active. */}
      {tab === 'late' && <LateReturnsTab suppliers={suppliers.filter((s) => s.isActive)} />}
      {tab === 'stock' && <StockReturnsTab />}
      {tab === 'credit-notes' && <CreditNotesTab suppliers={suppliers} />}
      {tab === 'expiring' && <ExpiringSoonTab suppliers={suppliers} />}
    </div>
  );
};

/**
 * "Return to supplier": late customer returns are refunded but never restocked. They wait here,
 * are sent back to the supplier (no stock and NO ledger change), and the supplier balance is
 * reduced only when the supplier's credit is recorded, for the amount the supplier confirmed.
 * Owner only: write off (pending, or sent and refused by the supplier) with a reason.
 */
const LateReturnsTab: React.FC<{ suppliers: SupplierOption[] }> = ({ suppliers }) => {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';

  const [status, setStatus] = useState<StatusFilter>('pending');
  const [data, setData] = useState<PendingResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sendSupplierId, setSendSupplierId] = useState('');
  const [sendReason, setSendReason] = useState('');
  const [isSending, setIsSending] = useState(false);
  const sendKeyRef = useRef<string>(crypto.randomUUID());

  const [creditFor, setCreditFor] = useState<Shipment | null>(null);
  const [creditAmount, setCreditAmount] = useState('');
  const [creditReference, setCreditReference] = useState('');
  const [creditNotes, setCreditNotes] = useState('');
  const [creditError, setCreditError] = useState<string | null>(null);
  const [isCrediting, setIsCrediting] = useState(false);
  const creditKeyRef = useRef<string>(crypto.randomUUID());

  const [writeOffItem, setWriteOffItem] = useState<PendingItem | null>(null);
  const [writeOffReason, setWriteOffReason] = useState('');
  const [writeOffError, setWriteOffError] = useState<string | null>(null);
  const [isWritingOff, setIsWritingOff] = useState(false);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await api.get<PendingResponse>(`/supplier-returns/pending?status=${status}`);
      setData(res);
      setSelected(new Set());
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setIsLoading(false);
    }
  }, [status]);

  useEffect(() => {
    load();
  }, [load]);

  const items = data?.items || [];
  const shipments = useMemo(() => groupShipments(items), [items]);

  const selectedItems = useMemo(() => items.filter((i) => selected.has(i.id)), [items, selected]);

  // Default the supplier to the one recorded on the selected batches (if they agree).
  useEffect(() => {
    const ids = Array.from(new Set(selectedItems.map((i) => i.supplierId).filter(Boolean))) as string[];
    if (ids.length === 1) setSendSupplierId(ids[0]);
  }, [selectedItems]);

  const supplierConflict = useMemo(() => {
    if (!sendSupplierId) return false;
    return selectedItems.some((i) => i.supplierId && i.supplierId !== sendSupplierId);
  }, [selectedItems, sendSupplierId]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const changed = () => window.dispatchEvent(new Event('pending-supplier-returns-changed'));

  const handleSend = async () => {
    setError(null);
    setMessage(null);
    if (selectedItems.length === 0) return setError('Select at least one item.');
    if (!sendSupplierId) return setError('Choose the supplier the items are going back to.');
    if (supplierConflict) return setError('Some selected items were bought from a different supplier.');
    if (!sendReason.trim()) return setError('A reason is required.');
    setIsSending(true);
    try {
      const res = await api.post<{ supplierReturn?: { returnNo?: string } }>('/supplier-returns/pending/send', {
        pendingIds: selectedItems.map((i) => i.id),
        supplierId: sendSupplierId,
        reason: sendReason.trim(),
        idempotencyKey: sendKeyRef.current
      });
      const no = res?.supplierReturn?.returnNo;
      setMessage(
        `Sent ${selectedItems.length} item(s) to supplier${no ? ` (${no})` : ''}. ` +
          'The supplier balance is not changed yet: record the credit when the supplier confirms it.'
      );
      sendKeyRef.current = crypto.randomUUID();
      setSendReason('');
      changed();
      await load();
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setIsSending(false);
    }
  };

  const openCredit = (s: Shipment) => {
    setCreditFor(s);
    setCreditAmount(s.valueAtCost);
    setCreditReference('');
    setCreditNotes('');
    setCreditError(null);
    creditKeyRef.current = crypto.randomUUID();
  };

  const creditDifference = useMemo(() => {
    if (!creditFor || validateCreditAmount(creditAmount)) return null;
    return new Decimal(creditAmount.trim()).minus(creditFor.valueAtCost);
  }, [creditFor, creditAmount]);

  const handleCredit = async () => {
    if (!creditFor) return;
    const amountError = validateCreditAmount(creditAmount);
    if (amountError) return setCreditError(amountError);
    if (!creditReference.trim()) return setCreditError('Enter the supplier credit note number.');
    setIsCrediting(true);
    setCreditError(null);
    try {
      await api.post('/supplier-returns/pending/credit', {
        supplierReturnId: creditFor.supplierReturnId,
        amount: new Decimal(creditAmount.trim()).toFixed(2),
        reference: creditReference.trim(),
        notes: creditNotes.trim() || undefined,
        idempotencyKey: creditKeyRef.current
      });
      setMessage(
        `Supplier credit ${formatMoney(new Decimal(creditAmount.trim()).toFixed(2))} recorded for ${creditFor.supplierReturnNo ?? 'the shipment'}.`
      );
      setCreditFor(null);
      changed();
      await load();
    } catch (err) {
      setCreditError(getFriendlyErrorMessage(err));
    } finally {
      setIsCrediting(false);
    }
  };

  const handleWriteOff = async () => {
    if (!writeOffItem) return;
    if (writeOffReason.trim().length < 3) {
      setWriteOffError('Enter a reason (at least 3 characters).');
      return;
    }
    setIsWritingOff(true);
    setWriteOffError(null);
    try {
      await api.post(`/supplier-returns/pending/${writeOffItem.id}/write-off`, { reason: writeOffReason.trim() });
      setMessage(`${writeOffItem.productName} (${writeOffItem.batchNo}) written off.`);
      setWriteOffItem(null);
      setWriteOffReason('');
      changed();
      await load();
    } catch (err) {
      setWriteOffError(getFriendlyErrorMessage(err));
    } finally {
      setIsWritingOff(false);
    }
  };

  const canWriteOff = (i: PendingItem) => isOwner && (i.status === 'pending' || i.status === 'sent_to_supplier');

  return (
    <div className="p-6 space-y-4 bg-slate-950 rounded-lg">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-100">Return to Supplier</h1>
          <p className="text-xs text-slate-400">
            Late customer returns: refunded, not put back on the shelf. Send them to the supplier, then record the credit the
            supplier confirms.
          </p>
        </div>
        <select
          aria-label="Status filter"
          value={status}
          onChange={(e) => setStatus(e.target.value as StatusFilter)}
          className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200"
        >
          <option value="pending">Awaiting return</option>
          <option value="sent_to_supplier">Sent, awaiting credit</option>
          <option value="supplier_credited">Supplier credited</option>
          <option value="written_off">Written off</option>
          <option value="all">All</option>
        </select>
      </div>

      {data && (
        <div className="flex gap-4 text-xs" data-testid="pending-summary">
          <div className="bg-slate-900 border border-slate-800 rounded px-3 py-2">
            <span className="text-slate-400">Awaiting return: </span>
            <span className="font-bold text-amber-300">{data.pendingCount}</span>
          </div>
          <div className="bg-slate-900 border border-slate-800 rounded px-3 py-2">
            <span className="text-slate-400">Sent, awaiting credit: </span>
            <span className="font-bold text-sky-300" data-testid="awaiting-credit-count">
              {data.awaitingCreditCount ?? 0}
            </span>
          </div>
          <div className="bg-slate-900 border border-slate-800 rounded px-3 py-2">
            <span className="text-slate-400">Value at cost (shown): </span>
            <span className="font-bold text-slate-100">{formatMoney(data.totalValueAtCost)}</span>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center gap-2 text-xs text-red-300 bg-red-950/40 border border-red-800 rounded px-3 py-2">
          <AlertTriangle className="w-4 h-4" /> {error}
        </div>
      )}
      {message && (
        <div role="status" className="flex items-center gap-2 text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-800 rounded px-3 py-2">
          <CheckCircle2 className="w-4 h-4" /> {message}
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center gap-2 text-slate-400 text-sm">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading…
        </div>
      ) : items.length === 0 ? (
        <p className="text-sm text-slate-400">Nothing here.</p>
      ) : (
        <table className="w-full text-xs text-slate-200">
          <thead className="text-slate-400 border-b border-slate-800">
            <tr>
              <th className="py-2 w-8"></th>
              <th className="text-left">Product</th>
              <th className="text-left">Batch / Expiry</th>
              <th className="text-left">Supplier</th>
              <th className="text-right">Qty</th>
              <th className="text-right">Value at cost</th>
              <th className="text-left">Returned</th>
              <th className="text-left">Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className="border-b border-slate-900">
                <td className="py-2">
                  {i.status === 'pending' && (
                    <input
                      type="checkbox"
                      aria-label={`Select ${i.productName} ${i.batchNo}`}
                      checked={selected.has(i.id)}
                      onChange={() => toggle(i.id)}
                    />
                  )}
                </td>
                <td>{i.productName}</td>
                <td>
                  {i.batchNo} <span className="text-slate-500">/ {i.expiryDate}</span>
                </td>
                <td>{i.supplierName || <span className="text-slate-500">Unknown</span>}</td>
                <td className="text-right">{i.quantity}</td>
                <td className="text-right">{formatMoney(i.valueAtCost)}</td>
                <td>
                  {i.returnDate} <span className="text-slate-500">({i.daysWaiting}d ago)</span>
                  {i.salesReturnNo && <div className="text-slate-500">{i.salesReturnNo}</div>}
                </td>
                <td>
                  {STATUS_LABEL[i.status] ?? i.status}
                  {i.supplierReturnNo && <div className="text-slate-500">{i.supplierReturnNo}</div>}
                  {i.status === 'supplier_credited' && i.creditedAmount && (
                    <div className="text-slate-500">
                      Credit {formatMoney(i.creditedAmount)} ({i.creditReference})
                    </div>
                  )}
                  {i.resolutionReason && <div className="text-slate-500">{i.resolutionReason}</div>}
                </td>
                <td className="text-right">
                  {canWriteOff(i) && (
                    <button
                      type="button"
                      onClick={() => {
                        setWriteOffItem(i);
                        setWriteOffReason(i.status === 'sent_to_supplier' ? 'Supplier refused' : '');
                        setWriteOffError(null);
                      }}
                      className="inline-flex items-center gap-1 text-red-300 hover:text-red-200"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Write off
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {status === 'pending' && items.length > 0 && (
        <div className="bg-slate-900 border border-slate-800 rounded p-4 space-y-3" data-testid="send-panel">
          <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Truck className="w-4 h-4" /> Send selected to supplier ({selectedItems.length})
          </h2>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-slate-400">
              Supplier
              <select
                aria-label="Supplier"
                value={sendSupplierId}
                onChange={(e) => setSendSupplierId(e.target.value)}
                className="mt-1 w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
              >
                <option value="">Choose…</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-slate-400">
              Reason
              <input
                aria-label="Reason"
                value={sendReason}
                onChange={(e) => setSendReason(e.target.value)}
                placeholder="e.g. Customer return after 7 days"
                className="mt-1 w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
              />
            </label>
          </div>
          {supplierConflict && <p className="text-xs text-amber-300">Some selected items were bought from a different supplier.</p>}
          <p className="text-[11px] text-slate-500">
            No stock is deducted (these units were never restocked) and the supplier balance does not change yet. Record the
            supplier's credit when it is confirmed.
          </p>
          <button
            type="button"
            onClick={handleSend}
            disabled={isSending || selectedItems.length === 0}
            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded text-xs font-semibold text-white"
          >
            {isSending ? 'Sending…' : 'Sent to supplier'}
          </button>
        </div>
      )}

      {(status === 'sent_to_supplier' || status === 'all') && shipments.length > 0 && (
        <div className="space-y-2" data-testid="awaiting-credit">
          <h2 className="text-sm font-semibold text-slate-100">Awaiting supplier credit</h2>
          {shipments.map((s) => (
            <div
              key={s.supplierReturnId}
              className="flex items-center justify-between bg-slate-900 border border-slate-800 rounded px-3 py-2 text-xs"
            >
              <span className="text-slate-300">
                {s.supplierReturnNo ?? 'Shipment'} · {s.supplierName ?? 'Unknown supplier'} · {s.items.length} item(s) ·{' '}
                {formatMoney(s.valueAtCost)} at cost
              </span>
              <button
                type="button"
                onClick={() => openCredit(s)}
                className="inline-flex items-center gap-1 px-2 py-1 bg-sky-700 hover:bg-sky-600 rounded text-white font-semibold"
              >
                <BadgeCheck className="w-3.5 h-3.5" /> Record supplier credit
              </button>
            </div>
          ))}
        </div>
      )}

      {creditFor && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" role="dialog" aria-modal="true" aria-label="Record supplier credit">
          <div className="bg-slate-900 border border-slate-700 rounded-lg p-5 w-full max-w-md space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Supplier credit for {creditFor.supplierReturnNo ?? 'shipment'}</h2>
              <button type="button" aria-label="Close" onClick={() => setCreditFor(null)}>
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <p className="text-xs text-slate-400">
              {creditFor.items.length} item(s), {formatMoney(creditFor.valueAtCost)} at cost. Enter the amount the supplier
              confirmed; it reduces what we owe them. If they refused, close this and write the items off.
            </p>
            <label className="text-xs text-slate-400 block">
              Credit amount (Rs.)
              <input
                aria-label="Credit amount"
                inputMode="decimal"
                value={creditAmount}
                onChange={(e) => setCreditAmount(e.target.value)}
                className="mt-1 w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
              />
            </label>
            {creditDifference && !creditDifference.isZero() && (
              <p className="text-xs text-amber-300" data-testid="credit-difference">
                {creditDifference.isNegative() ? 'Below' : 'Above'} cost by {formatMoney(creditDifference.abs().toFixed(2))}
              </p>
            )}
            <label className="text-xs text-slate-400 block">
              Credit note / reference (required)
              <input
                aria-label="Credit reference"
                value={creditReference}
                onChange={(e) => setCreditReference(e.target.value)}
                className="mt-1 w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400 block">
              Notes
              <input
                aria-label="Credit notes"
                value={creditNotes}
                onChange={(e) => setCreditNotes(e.target.value)}
                className="mt-1 w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
              />
            </label>
            {creditError && (
              <p role="alert" className="text-xs text-red-300">
                {creditError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCreditFor(null)} className="px-3 py-1.5 text-xs text-slate-300">
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCredit}
                disabled={isCrediting}
                className="px-3 py-1.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 rounded text-xs font-semibold text-white"
              >
                {isCrediting ? 'Saving…' : 'Record credit'}
              </button>
            </div>
          </div>
        </div>
      )}

      {writeOffItem && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" role="dialog" aria-modal="true" aria-label="Write off">
          <div className="bg-slate-900 border border-slate-700 rounded-lg p-5 w-full max-w-md space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Write off {writeOffItem.productName}</h2>
              <button type="button" aria-label="Close" onClick={() => setWriteOffItem(null)}>
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <p className="text-xs text-slate-400">
              Batch {writeOffItem.batchNo}, qty {writeOffItem.quantity}, {formatMoney(writeOffItem.valueAtCost)} at cost.
              No money moves: the refund and cost of the original sale stay as they are, and the supplier balance is unchanged.
            </p>
            <label className="text-xs text-slate-400 block">
              Reason (required)
              <input
                aria-label="Write-off reason"
                value={writeOffReason}
                onChange={(e) => setWriteOffReason(e.target.value)}
                className="mt-1 w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
              />
            </label>
            {writeOffError && (
              <p role="alert" className="text-xs text-red-300">
                {writeOffError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setWriteOffItem(null)} className="px-3 py-1.5 text-xs text-slate-300">
                Cancel
              </button>
              <button
                type="button"
                onClick={handleWriteOff}
                disabled={isWritingOff}
                className="px-3 py-1.5 bg-red-600 hover:bg-red-500 disabled:opacity-50 rounded text-xs font-semibold text-white"
              >
                {isWritingOff ? 'Writing off…' : 'Confirm write-off'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
