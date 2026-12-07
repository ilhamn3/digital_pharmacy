import React, { useState, useEffect, useCallback } from 'react';
import Decimal from 'decimal.js';
import { api } from '../utils/api.js';
import { formatMoney } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { Customer } from '../types/pos.js';
import { CustomerRepaymentDialog } from '../components/CustomerRepaymentDialog.js';
import { Search, Plus, Edit2, Power, BookOpen, Banknote, X, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface CustomerLedgerRow {
  id: string;
  entryType: string;
  amount: string;
  balanceAfter: string;
  refType: string;
  createdAt: string;
}

export const CustomersPage: React.FC = () => {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [formName, setFormName] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formLimit, setFormLimit] = useState('0');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const [ledgerCustomer, setLedgerCustomer] = useState<Customer | null>(null);
  const [ledger, setLedger] = useState<CustomerLedgerRow[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerOffset, setLedgerOffset] = useState(0);
  const [isLoadingLedger, setIsLoadingLedger] = useState(false);

  const [repayingCustomer, setRepayingCustomer] = useState<Customer | null>(null);

  const loadCustomers = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const q = search.trim() ? `?search=${encodeURIComponent(search.trim())}` : '';
      const res = await api.get<{ customers: Customer[] }>(`/customers${q}`);
      setCustomers(res.customers || []);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load customers'));
    } finally {
      setIsLoading(false);
    }
  }, [search]);

  useEffect(() => {
    loadCustomers();
  }, [loadCustomers]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) {
      setFormError('Customer name is required.');
      return;
    }
    let limitNum = 0;
    try {
      const dec = new Decimal(formLimit || '0');
      if (dec.isNegative()) {
        setFormError('Credit limit cannot be negative.');
        return;
      }
      limitNum = dec.toNumber();
    } catch {
      setFormError('Invalid credit limit.');
      return;
    }

    setIsSaving(true);
    setFormError(null);
    try {
      const payload = {
        name: formName.trim(),
        phone: formPhone.trim() || null,
        creditLimit: limitNum
      };
      if (editing) {
        await api.put(`/customers/${editing.id}`, payload);
        setStatusMessage(`Updated customer "${payload.name}".`);
      } else {
        await api.post('/customers', payload);
        setStatusMessage(`Created customer "${payload.name}".`);
      }
      setIsFormOpen(false);
      await loadCustomers();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err, 'Failed to save customer'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleStatus = async (c: Customer) => {
    if (!window.confirm(`Are you sure you want to ${c.isActive ? 'deactivate' : 'reactivate'} "${c.name}"?`)) return;
    try {
      await api.patch(`/customers/${c.id}/status`, { isActive: !c.isActive });
      setStatusMessage(`Customer "${c.name}" ${c.isActive ? 'deactivated' : 'reactivated'}.`);
      await loadCustomers();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to update customer status'));
    }
  };

  const openLedger = async (c: Customer, nextOffset = 0) => {
    setLedgerCustomer(c);
    setLedgerOffset(nextOffset);
    setIsLoadingLedger(true);
    try {
      const res = await api.get<{ total?: number; ledger: CustomerLedgerRow[] }>(
        `/customers/${c.id}/ledger?limit=20&offset=${nextOffset}`
      );
      setLedger(res.ledger || []);
      setLedgerTotal(res.total ?? (res.ledger?.length || 0));
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load customer ledger'));
    } finally {
      setIsLoadingLedger(false);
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
            placeholder="Search customer name or phone..."
            className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg"
          />
        </div>
        <button
          type="button"
          onClick={() => {
            setEditing(null);
            setFormName('');
            setFormPhone('');
            setFormLimit('0');
            setFormError(null);
            setIsFormOpen(true);
          }}
          className="flex items-center space-x-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold"
        >
          <Plus className="w-4 h-4" />
          <span>New Customer</span>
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
              <th className="px-4 py-2.5">Customer</th>
              <th className="px-3 py-2.5">Phone</th>
              <th className="px-3 py-2.5 text-right">Credit Balance</th>
              <th className="px-3 py-2.5 text-right">Credit Limit</th>
              <th className="px-3 py-2.5 text-center">Status</th>
              <th className="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {isLoading ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
                  Loading customers...
                </td>
              </tr>
            ) : customers.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                  No customers found.
                </td>
              </tr>
            ) : (
              customers.map((c) => (
                <tr key={c.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-2.5 font-semibold text-slate-900">{c.name}</td>
                  <td className="px-3 py-2.5">{c.phone || '—'}</td>
                  <td className="px-3 py-2.5 text-right font-bold text-amber-700">
                    {formatMoney(c.creditBalance)}
                  </td>
                  <td className="px-3 py-2.5 text-right text-slate-700">{formatMoney(c.creditLimit)}</td>
                  <td className="px-3 py-2.5 text-center">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        c.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {c.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right space-x-1">
                    <button
                      type="button"
                      onClick={() => openLedger(c)}
                      className="px-2 py-1 border border-slate-200 rounded hover:bg-slate-100 inline-flex items-center space-x-1"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      <span>Ledger</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRepayingCustomer(c)}
                      className="px-2 py-1 border border-emerald-200 text-emerald-700 bg-emerald-50 rounded hover:bg-emerald-100 inline-flex items-center space-x-1"
                    >
                      <Banknote className="w-3.5 h-3.5" />
                      <span>Repay</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(c);
                        setFormName(c.name);
                        setFormPhone(c.phone || '');
                        setFormLimit(String(c.creditLimit || '0'));
                        setFormError(null);
                        setIsFormOpen(true);
                      }}
                      className="p-1.5 border border-slate-200 rounded hover:bg-slate-100"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleStatus(c)}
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
              <h2 className="font-bold text-sm">{editing ? 'Edit Customer' : 'New Customer'}</h2>
              <button type="button" onClick={() => setIsFormOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSave} className="p-5 space-y-3 text-xs">
              {formError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{formError}</div>}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Customer Name *</label>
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
                <label className="block font-semibold text-slate-700 mb-1">Credit Limit (Rs.)</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={formLimit}
                  onChange={(e) => setFormLimit(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setIsFormOpen(false)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isSaving} className="px-4 py-1.5 bg-emerald-600 text-white font-semibold rounded-lg">
                  {isSaving ? 'Saving...' : 'Save Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {ledgerCustomer && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Customer Ledger — {ledgerCustomer.name}</h2>
              <button type="button" onClick={() => setLedgerCustomer(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto text-xs space-y-3">
              {isLoadingLedger ? (
                <div className="py-6 text-center text-slate-400">Loading ledger...</div>
              ) : ledger.length === 0 ? (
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
                      {ledger.map((l) => (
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
                        onClick={() => openLedger(ledgerCustomer, Math.max(0, ledgerOffset - 20))}
                        className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        disabled={ledgerOffset + 20 >= ledgerTotal}
                        onClick={() => openLedger(ledgerCustomer, ledgerOffset + 20)}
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

      <CustomerRepaymentDialog
        isOpen={Boolean(repayingCustomer)}
        onClose={() => setRepayingCustomer(null)}
        customer={repayingCustomer}
        onRepaymentSuccess={() => {
          setRepayingCustomer(null);
          loadCustomers();
        }}
      />
    </div>
  );
};
