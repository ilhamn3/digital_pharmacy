import React, { useState, useEffect, useCallback } from 'react';
import Decimal from 'decimal.js';
import { api } from '../utils/api.js';
import { formatMoney } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { Search, Plus, Edit2, Power, BookOpen, CreditCard, X, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface SupplierRow {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  outstandingBalance: string;
  isActive: boolean;
}

interface LedgerEntry {
  id: string;
  entryType: string;
  amount: string;
  balanceAfter: string;
  refType: string;
  createdAt: string;
}

export const SuppliersPage: React.FC = () => {
  const [suppliers, setSuppliers] = useState<SupplierRow[]>([]);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Create / Edit modal
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editing, setEditing] = useState<SupplierRow | null>(null);
  const [formName, setFormName] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Ledger modal
  const [ledgerSupplier, setLedgerSupplier] = useState<SupplierRow | null>(null);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerOffset, setLedgerOffset] = useState(0);
  const [isLoadingLedger, setIsLoadingLedger] = useState(false);

  // Payment modal
  const [payingSupplier, setPayingSupplier] = useState<SupplierRow | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<'cash' | 'bank_transfer' | 'cheque' | 'card'>('cash');
  const [payRef, setPayRef] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [allowOverpayment, setAllowOverpayment] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [isPaying, setIsPaying] = useState(false);

  const loadSuppliers = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const q = search.trim() ? `?search=${encodeURIComponent(search.trim())}` : '';
      const res = await api.get<{ suppliers: SupplierRow[] }>(`/suppliers${q}`);
      setSuppliers(res.suppliers || []);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load suppliers'));
    } finally {
      setIsLoading(false);
    }
  }, [search]);

  useEffect(() => {
    loadSuppliers();
  }, [loadSuppliers]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) {
      setFormError('Supplier name is required.');
      return;
    }
    setIsSaving(true);
    setFormError(null);
    try {
      const payload = {
        name: formName.trim(),
        phone: formPhone.trim() || null,
        address: formAddress.trim() || null
      };
      if (editing) {
        await api.put(`/suppliers/${editing.id}`, payload);
        setStatusMessage(`Updated supplier "${payload.name}".`);
      } else {
        await api.post('/suppliers', payload);
        setStatusMessage(`Created supplier "${payload.name}".`);
      }
      setIsFormOpen(false);
      await loadSuppliers();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err, 'Failed to save supplier'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleStatus = async (s: SupplierRow) => {
    if (!window.confirm(`Are you sure you want to ${s.isActive ? 'deactivate' : 'reactivate'} "${s.name}"?`)) return;
    try {
      await api.patch(`/suppliers/${s.id}/status`, { isActive: !s.isActive });
      setStatusMessage(`Supplier "${s.name}" ${s.isActive ? 'deactivated' : 'reactivated'}.`);
      await loadSuppliers();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to update supplier status'));
    }
  };

  const openLedger = async (s: SupplierRow, nextOffset = 0) => {
    setLedgerSupplier(s);
    setLedgerOffset(nextOffset);
    setIsLoadingLedger(true);
    try {
      const res = await api.get<{ total: number; ledger: LedgerEntry[] }>(
        `/suppliers/${s.id}/ledger?limit=20&offset=${nextOffset}`
      );
      setLedgerEntries(res.ledger || []);
      setLedgerTotal(res.total ?? 0);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load supplier ledger'));
    } finally {
      setIsLoadingLedger(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingSupplier) return;
    setPayError(null);

    let amtDec: Decimal;
    try {
      amtDec = new Decimal(payAmount || '0');
      if (amtDec.lte(0)) {
        setPayError('Payment amount must be greater than zero.');
        return;
      }
    } catch {
      setPayError('Invalid payment amount.');
      return;
    }

    const balDec = new Decimal(payingSupplier.outstandingBalance || '0');
    if (amtDec.gt(balDec) && !allowOverpayment) {
      setPayError(
        `Amount (${formatMoney(amtDec)}) exceeds outstanding balance (${formatMoney(balDec)}). Check "Allow Overpayment" to proceed.`
      );
      return;
    }

    setIsPaying(true);
    try {
      await api.post(`/suppliers/${payingSupplier.id}/payments`, {
        amount: amtDec.toNumber(),
        paymentMethod: payMethod,
        referenceNo: payRef.trim() || null,
        notes: payNotes.trim() || null,
        allowOverpayment
      });
      setStatusMessage(`Recorded payment of ${formatMoney(amtDec)} to "${payingSupplier.name}".`);
      setPayingSupplier(null);
      await loadSuppliers();
    } catch (err) {
      setPayError(getFriendlyErrorMessage(err, 'Failed to record supplier payment'));
    } finally {
      setIsPaying(false);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search supplier name or phone..."
            className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg"
          />
        </div>
        <button
          type="button"
          onClick={() => {
            setEditing(null);
            setFormName('');
            setFormPhone('');
            setFormAddress('');
            setFormError(null);
            setIsFormOpen(true);
          }}
          className="flex items-center space-x-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold"
        >
          <Plus className="w-4 h-4" />
          <span>New Supplier</span>
        </button>
      </div>

      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg flex items-center space-x-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          <span>{statusMessage}</span>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
            <tr>
              <th className="px-4 py-2.5">Supplier</th>
              <th className="px-3 py-2.5">Phone</th>
              <th className="px-3 py-2.5 text-right">Outstanding Balance</th>
              <th className="px-3 py-2.5 text-center">Status</th>
              <th className="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {isLoading ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
                  Loading suppliers...
                </td>
              </tr>
            ) : suppliers.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                  No suppliers found.
                </td>
              </tr>
            ) : (
              suppliers.map((s) => (
                <tr key={s.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-2.5">
                    <div className="font-semibold text-slate-900">{s.name}</div>
                    <div className="text-[11px] text-slate-500">{s.address || '—'}</div>
                  </td>
                  <td className="px-3 py-2.5">{s.phone || '—'}</td>
                  <td className="px-3 py-2.5 text-right font-bold text-slate-900">
                    {formatMoney(s.outstandingBalance)}
                  </td>
                  <td className="px-3 py-2.5 text-center">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        s.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {s.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right space-x-1">
                    <button
                      type="button"
                      onClick={() => openLedger(s)}
                      className="px-2 py-1 border border-slate-200 rounded hover:bg-slate-100 inline-flex items-center space-x-1"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      <span>Ledger</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPayingSupplier(s);
                        setPayAmount(new Decimal(s.outstandingBalance || '0').gt(0) ? new Decimal(s.outstandingBalance).toFixed(2) : '');
                        setPayMethod('cash');
                        setPayRef('');
                        setPayNotes('');
                        setAllowOverpayment(false);
                        setPayError(null);
                      }}
                      className="px-2 py-1 border border-emerald-200 text-emerald-700 bg-emerald-50 rounded hover:bg-emerald-100 inline-flex items-center space-x-1"
                    >
                      <CreditCard className="w-3.5 h-3.5" />
                      <span>Pay</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(s);
                        setFormName(s.name);
                        setFormPhone(s.phone || '');
                        setFormAddress(s.address || '');
                        setFormError(null);
                        setIsFormOpen(true);
                      }}
                      className="p-1.5 border border-slate-200 rounded hover:bg-slate-100"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleStatus(s)}
                      className="p-1.5 border border-slate-200 rounded hover:bg-slate-100"
                    >
                      <Power className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {isFormOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">{editing ? 'Edit Supplier' : 'New Supplier'}</h2>
              <button type="button" onClick={() => setIsFormOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSave} className="p-5 space-y-3 text-xs">
              {formError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{formError}</div>}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Supplier Name *</label>
                <input
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Phone</label>
                <input
                  type="text"
                  value={formPhone}
                  onChange={(e) => setFormPhone(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Address</label>
                <textarea
                  rows={2}
                  value={formAddress}
                  onChange={(e) => setFormAddress(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setIsFormOpen(false)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isSaving} className="px-4 py-1.5 bg-emerald-600 text-white font-semibold rounded-lg">
                  {isSaving ? 'Saving...' : 'Save Supplier'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {ledgerSupplier && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Supplier Ledger — {ledgerSupplier.name}</h2>
              <button type="button" onClick={() => setLedgerSupplier(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto text-xs space-y-3">
              {isLoadingLedger ? (
                <div className="py-6 text-center text-slate-400">Loading ledger...</div>
              ) : ledgerEntries.length === 0 ? (
                <div className="py-6 text-center text-slate-400">No ledger entries recorded yet.</div>
              ) : (
                <>
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200">
                      <tr>
                        <th className="px-3 py-2">Date</th>
                        <th className="px-3 py-2">Type</th>
                        <th className="px-3 py-2 text-right">Amount</th>
                        <th className="px-3 py-2 text-right">Balance After</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {ledgerEntries.map((l) => (
                        <tr key={l.id}>
                          <td className="px-3 py-2">{new Date(l.createdAt).toLocaleString()}</td>
                          <td className="px-3 py-2 font-mono">{l.entryType}</td>
                          <td className="px-3 py-2 text-right font-semibold">{formatMoney(l.amount)}</td>
                          <td className="px-3 py-2 text-right font-bold">{formatMoney(l.balanceAfter)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-slate-600">
                    <span>Total: {ledgerTotal}</span>
                    <div className="space-x-2">
                      <button
                        type="button"
                        disabled={ledgerOffset === 0}
                        onClick={() => openLedger(ledgerSupplier, Math.max(0, ledgerOffset - 20))}
                        className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        disabled={ledgerOffset + 20 >= ledgerTotal}
                        onClick={() => openLedger(ledgerSupplier, ledgerOffset + 20)}
                        className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {payingSupplier && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Record Supplier Payment — {payingSupplier.name}</h2>
              <button type="button" onClick={() => setPayingSupplier(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleRecordPayment} className="p-5 space-y-3 text-xs">
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex justify-between">
                <span className="text-slate-600">Outstanding Balance:</span>
                <span className="font-bold text-slate-900">{formatMoney(payingSupplier.outstandingBalance)}</span>
              </div>
              {payError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{payError}</div>}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Amount (Rs.) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Method</label>
                <select
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value as any)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="cash">Cash</option>
                  <option value="bank_transfer">Bank Transfer</option>
                  <option value="cheque">Cheque</option>
                  <option value="card">Card</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Reference No</label>
                <input
                  type="text"
                  value={payRef}
                  onChange={(e) => setPayRef(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <label className="flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowOverpayment}
                  onChange={(e) => setAllowOverpayment(e.target.checked)}
                />
                <span>Allow Overpayment (record advance)</span>
              </label>
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setPayingSupplier(null)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isPaying} className="px-4 py-1.5 bg-emerald-600 text-white font-semibold rounded-lg">
                  {isPaying ? 'Recording...' : 'Record Payment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
