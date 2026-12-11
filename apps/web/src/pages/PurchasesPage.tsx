import React, { useState, useEffect, useCallback } from 'react';
import Decimal from 'decimal.js';
import { api } from '../utils/api.js';
import { formatMoney, formatNumber } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { useAuth } from '../context/AuthContext.js';
import {
  calculatePurchaseLine,
  calculatePurchaseGrandTotal,
  monthInputToExpiryDate
} from '../utils/purchaseMath.js';
import {
  Plus,
  Trash2,
  Eye,
  Ban,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  X,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';

interface SupplierOption {
  id: string;
  name: string;
  isActive: boolean;
}

interface ProductOption {
  id: string;
  name: string;
  barcode: string | null;
  packSize: number;
  unit: string;
}

interface GrnLine {
  key: string;
  productId: string;
  productSearch: string;
  batchNo: string;
  expiryMonth: string;
  expiryDate: string;
  packsReceived: string;
  packSize: string;
  packCost: string;
  /** Step 8c: MRP of one pack as printed; the pack's selling price (12 tablets at 25.00 => 25.00). */
  packMrp: string;
  overrideExpiry: boolean;
  overrideReason: string;
}

interface PurchaseRow {
  id: string;
  supplierId: string;
  supplierName: string;
  invoiceNo: string;
  purchaseDate: string;
  dueDate?: string | null;
  totalAmount: string;
  status: string;
  voidReason: string | null;
  itemCount: number;
}

const PAGE_SIZE = 20;

export const PurchasesPage: React.FC = () => {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';

  const [purchases, setPurchases] = useState<PurchaseRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [apiWarnings, setApiWarnings] = useState<string[]>([]);

  // GRN Form State
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [supplierId, setSupplierId] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  // Owner-only override; empty = purchase date + the supplier's credit days (set by the server).
  const [dueDate, setDueDate] = useState('');
  const [purchaseDate, setPurchaseDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [notes, setNotes] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [lines, setLines] = useState<GrnLine[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Detail / Void Modal State
  const [detailData, setDetailData] = useState<any | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [voidTarget, setVoidTarget] = useState<PurchaseRow | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState<string | null>(null);
  const [isVoiding, setIsVoiding] = useState(false);

  const loadPurchases = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await api.get<{ total: number; purchases: PurchaseRow[] }>(
        `/purchases?limit=${PAGE_SIZE}&offset=${offset}`
      );
      setPurchases(res.purchases || []);
      setTotal(res.total || 0);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load purchases'));
    } finally {
      setIsLoading(false);
    }
  }, [offset]);

  useEffect(() => {
    loadPurchases();
  }, [loadPurchases]);

  const makeEmptyLine = (): GrnLine => ({
    key: crypto.randomUUID(),
    productId: '',
    productSearch: '',
    batchNo: '',
    expiryMonth: '',
    expiryDate: '',
    packsReceived: '1',
    packSize: '1',
    packCost: '0.00',
    packMrp: '0.00',
    overrideExpiry: false,
    overrideReason: ''
  });

  const openCreateGrn = async () => {
    setFormError(null);
    setApiWarnings([]);
    setInvoiceNo('');
    setDueDate('');
    setNotes('');
    setPurchaseDate(new Date().toISOString().split('T')[0]);
    setIdempotencyKey(crypto.randomUUID());
    setLines([makeEmptyLine()]);
    setIsCreateOpen(true);

    try {
      const [supRes, prodRes] = await Promise.all([
        api.get<{ suppliers: SupplierOption[] }>('/suppliers?isActive=true&limit=200'),
        api.get<{ products: ProductOption[] }>('/products?isActive=true&limit=200')
      ]);
      const activeSups = supRes.suppliers || [];
      setSuppliers(activeSups);
      if (activeSups.length > 0) setSupplierId(activeSups[0].id);
      setProducts(prodRes.products || []);
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err, 'Failed to load suppliers/products'));
    }
  };

  const updateLine = (key: string, patch: Partial<GrnLine>) => {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };

  const handleProductSelect = (key: string, productId: string) => {
    const prod = products.find((p) => p.id === productId);
    updateLine(key, {
      productId,
      packSize: prod ? String(prod.packSize) : '1'
    });
  };

  const handleSubmitGrn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setFormError(null);

    if (!supplierId) {
      setFormError('Please select a supplier.');
      return;
    }
    if (!invoiceNo.trim()) {
      setFormError('Supplier invoice number is required.');
      return;
    }
    if (lines.length === 0) {
      setFormError('At least one line item is required.');
      return;
    }

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l.productId || !l.batchNo.trim() || !l.expiryDate) {
        setFormError(`Line ${i + 1}: Product, batch number, and expiry date are required.`);
        return;
      }
      if (new Decimal(l.packsReceived || 0).lte(0)) {
        setFormError(`Line ${i + 1}: Packs received must be greater than zero.`);
        return;
      }
      if (new Decimal(l.packCost || 0).lt(0) || new Decimal(l.packMrp || 0).lt(0)) {
        setFormError(`Line ${i + 1}: Pack cost and MRP cannot be negative.`);
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const payload = {
        idempotencyKey,
        supplierId,
        invoiceNo: invoiceNo.trim(),
        purchaseDate,
        ...(isOwner && dueDate ? { dueDate } : {}),
        notes: notes.trim() || undefined,
        items: lines.map((l) => ({
          productId: l.productId,
          batchNo: l.batchNo.trim(),
          expiryDate: l.expiryDate,
          packsReceived: Number(l.packsReceived),
          packSize: parseInt(l.packSize, 10) || 1,
          packCost: Number(l.packCost),
          packMrp: Number(l.packMrp),
          ...(l.overrideExpiry ? { overrideExpiry: true, overrideReason: l.overrideReason.trim() } : {})
        }))
      };

      const res = await api.post<{ purchase: any; warnings?: string[] }>('/purchases', payload);
      setApiWarnings(res.warnings || []);
      setStatusMessage(`Purchase GRN "${payload.invoiceNo}" received successfully (${formatMoney(res.purchase?.totalAmount)}).`);
      setIsCreateOpen(false);
      await loadPurchases();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err, 'Failed to record purchase GRN'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const openDetail = async (id: string) => {
    setIsLoadingDetail(true);
    setDetailData({ loading: true });
    try {
      const res = await api.get(`/purchases/${id}`);
      setDetailData(res);
    } catch (err) {
      setDetailData(null);
      setError(getFriendlyErrorMessage(err, 'Failed to load purchase detail'));
    } finally {
      setIsLoadingDetail(false);
    }
  };

  const handleVoidPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidTarget) return;
    if (voidReason.trim().length < 3) {
      setVoidError('Void reason must be at least 3 characters.');
      return;
    }
    if (!window.confirm(`Confirm voiding purchase invoice "${voidTarget.invoiceNo}"?`)) return;

    setIsVoiding(true);
    setVoidError(null);
    try {
      await api.post(`/purchases/${voidTarget.id}/void`, { reason: voidReason.trim() });
      setStatusMessage(`Purchase "${voidTarget.invoiceNo}" voided and stock reversed.`);
      setVoidTarget(null);
      await loadPurchases();
    } catch (err) {
      setVoidError(getFriendlyErrorMessage(err, 'Failed to void purchase'));
    } finally {
      setIsVoiding(false);
    }
  };

  const grandTotal = calculatePurchaseGrandTotal(lines);

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex items-center justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-800">Goods Received Notes (Purchases)</h2>
          <p className="text-xs text-slate-500">Record supplier deliveries, inspect 4-decimal unit costs, and void intact GRNs.</p>
        </div>
        <button
          type="button"
          onClick={openCreateGrn}
          className="flex items-center space-x-1.5 px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold"
        >
          <Plus className="w-4 h-4" />
          <span>New Purchase (GRN)</span>
        </button>
      </div>

      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg space-y-1">
          <div className="flex items-center space-x-2 font-semibold">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span>{statusMessage}</span>
          </div>
          {apiWarnings.length > 0 && (
            <ul className="list-disc pl-6 text-amber-800">
              {apiWarnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Purchase List */}
      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
            <tr>
              <th className="px-4 py-2.5">Invoice No</th>
              <th className="px-3 py-2.5">Supplier</th>
              <th className="px-3 py-2.5">Date</th>
              <th className="px-3 py-2.5 text-center">Items</th>
              <th className="px-3 py-2.5 text-right">Total Amount</th>
              <th className="px-3 py-2.5 text-center">Status</th>
              <th className="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {isLoading ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
                  Loading purchases...
                </td>
              </tr>
            ) : purchases.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                  No purchases recorded yet.
                </td>
              </tr>
            ) : (
              purchases.map((p) => (
                <tr key={p.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-2.5 font-mono font-semibold text-slate-900">{p.invoiceNo}</td>
                  <td className="px-3 py-2.5">{p.supplierName}</td>
                  <td className="px-3 py-2.5">
                    {String(p.purchaseDate).split('T')[0]}
                    {p.dueDate && <div className="text-[10px] text-slate-500">due {p.dueDate}</div>}
                  </td>
                  <td className="px-3 py-2.5 text-center">{p.itemCount}</td>
                  <td className="px-3 py-2.5 text-right font-bold">{formatMoney(p.totalAmount)}</td>
                  <td className="px-3 py-2.5 text-center">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        p.status === 'received' ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-700'
                      }`}
                    >
                      {p.status}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right space-x-1">
                    <button
                      type="button"
                      onClick={() => openDetail(p.id)}
                      className="px-2 py-1 border border-slate-200 rounded hover:bg-slate-100 inline-flex items-center space-x-1"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>View</span>
                    </button>
                    {p.status === 'received' && (
                      <button
                        type="button"
                        onClick={() => {
                          setVoidTarget(p);
                          setVoidReason('');
                          setVoidError(null);
                        }}
                        className="px-2 py-1 border border-red-200 text-red-700 bg-red-50 rounded hover:bg-red-100 inline-flex items-center space-x-1"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>Void</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
          <span>
            Showing {purchases.length === 0 ? 0 : offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}
          </span>
          <div className="flex items-center space-x-1">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={offset + PAGE_SIZE >= total}
              onClick={() => setOffset(offset + PAGE_SIZE)}
              className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Create GRN Modal */}
      {isCreateOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Create Purchase (GRN)</h2>
              <button type="button" onClick={() => setIsCreateOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmitGrn} className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {formError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{formError}</div>}

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Supplier *</label>
                  <select
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg bg-white"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Invoice No *</label>
                  <input
                    type="text"
                    value={invoiceNo}
                    onChange={(e) => setInvoiceNo(e.target.value)}
                    placeholder="e.g. INV-SUP-001"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Purchase Date *</label>
                  <input
                    type="date"
                    value={purchaseDate}
                    onChange={(e) => setPurchaseDate(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                {isOwner && (
                  <div>
                    <label htmlFor="grn-due-date" className="block font-semibold text-slate-700 mb-1">
                      Due date (optional)
                    </label>
                    <input
                      id="grn-due-date"
                      type="date"
                      min={purchaseDate}
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                    />
                    <p className="text-[10px] text-slate-500 mt-0.5">Empty = purchase date + supplier credit days.</p>
                  </div>
                )}
              </div>

              {/* Lines */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-800">Line Items</span>
                  <button
                    type="button"
                    onClick={() => setLines((prev) => [...prev, makeEmptyLine()])}
                    className="px-2.5 py-1 bg-slate-800 text-white rounded text-[11px] font-semibold"
                  >
                    + Add Line
                  </button>
                </div>

                {lines.map((line, index) => {
                  const math = calculatePurchaseLine(line);
                  const filteredProducts = line.productSearch.trim()
                    ? products.filter(
                        (p) =>
                          p.name.toLowerCase().includes(line.productSearch.toLowerCase()) ||
                          (p.barcode && p.barcode.includes(line.productSearch.trim()))
                      )
                    : products;

                  return (
                    <div key={line.key} className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-700">Line #{index + 1}</span>
                        {lines.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}
                            className="text-red-600 hover:underline inline-flex items-center space-x-1"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remove</span>
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-6 gap-2">
                        <div className="col-span-2">
                          <label className="block text-[11px] text-slate-600 mb-0.5">Product / Barcode *</label>
                          <input
                            type="text"
                            value={line.productSearch}
                            onChange={(e) => updateLine(line.key, { productSearch: e.target.value })}
                            placeholder="Filter product or barcode..."
                            className="w-full px-2 py-1 border border-slate-300 rounded mb-1 text-[11px]"
                          />
                          <select
                            value={line.productId}
                            onChange={(e) => handleProductSelect(line.key, e.target.value)}
                            className="w-full px-2 py-1 border border-slate-300 rounded bg-white"
                          >
                            <option value="">-- Select Product --</option>
                            {filteredProducts.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} {p.barcode ? `(${p.barcode})` : ''}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] text-slate-600 mb-0.5">Batch No *</label>
                          <input
                            type="text"
                            value={line.batchNo}
                            onChange={(e) => updateLine(line.key, { batchNo: e.target.value })}
                            className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] text-slate-600 mb-0.5">Expiry (Month or Date) *</label>
                          <input
                            type="month"
                            value={line.expiryMonth}
                            onChange={(e) => {
                              const m = e.target.value;
                              updateLine(line.key, {
                                expiryMonth: m,
                                expiryDate: monthInputToExpiryDate(m)
                              });
                            }}
                            className="w-full px-2 py-1 border border-slate-300 rounded mb-1 text-[11px]"
                          />
                          <input
                            type="date"
                            title="Expiry date"
                            value={line.expiryDate}
                            onChange={(e) => updateLine(line.key, { expiryDate: e.target.value })}
                            className="w-full px-2 py-1 border border-slate-300 rounded text-[11px]"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] text-slate-600 mb-0.5">Packs × Size *</label>
                          <div className="flex space-x-1">
                            <input
                              type="number"
                              min="0.01"
                              step="0.01"
                              value={line.packsReceived}
                              onChange={(e) => updateLine(line.key, { packsReceived: e.target.value })}
                              className="w-1/2 px-2 py-1.5 border border-slate-300 rounded"
                              title="Packs Received"
                            />
                            <input
                              type="number"
                              min="1"
                              step="1"
                              value={line.packSize}
                              onChange={(e) => updateLine(line.key, { packSize: e.target.value })}
                              className="w-1/2 px-2 py-1.5 border border-slate-300 rounded"
                              title="Pack Size"
                            />
                          </div>
                          <div className="text-[10px] text-slate-500 mt-0.5">Units: {math.quantity}</div>
                        </div>

                        <div>
                          <label className="block text-[11px] text-slate-600 mb-0.5">Pack Cost / Pack MRP *</label>
                          <div className="flex space-x-1">
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={line.packCost}
                              onChange={(e) => updateLine(line.key, { packCost: e.target.value })}
                              className="w-1/2 px-2 py-1.5 border border-slate-300 rounded"
                              title="Pack Cost"
                            />
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={line.packMrp}
                              onChange={(e) => updateLine(line.key, { packMrp: e.target.value })}
                              className="w-1/2 px-2 py-1.5 border border-slate-300 rounded"
                              title="MRP per pack"
                            />
                          </div>
                          <div className="text-[10px] text-slate-700 mt-0.5">
                            Unit Cost: <span className="font-mono font-semibold">Rs. {math.unitCostPrice}</span>
                            {math.mrpPerUnit && <> · MRP/unit: <span className="font-mono">Rs. {math.mrpPerUnit}</span></>} · Total:{' '}
                            <span className="font-semibold">{formatMoney(math.lineTotal)}</span>
                          </div>
                        </div>
                      </div>

                      {math.warnings.length > 0 && (
                        <div className="p-2 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-900 space-y-1">
                          {math.warnings.map((w, wi) => (
                            <div key={wi} className="flex items-center space-x-1.5">
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                              <span>{w}</span>
                            </div>
                          ))}
                          {math.isExpired && isOwner && (
                            <div className="pt-1 flex items-center space-x-2">
                              <label className="flex items-center space-x-1 font-semibold">
                                <input
                                  type="checkbox"
                                  checked={line.overrideExpiry}
                                  onChange={(e) => updateLine(line.key, { overrideExpiry: e.target.checked })}
                                />
                                <span>Owner Override Expiry</span>
                              </label>
                              {line.overrideExpiry && (
                                <input
                                  type="text"
                                  value={line.overrideReason}
                                  onChange={(e) => updateLine(line.key, { overrideReason: e.target.value })}
                                  placeholder="Documented override reason..."
                                  className="flex-1 px-2 py-1 border border-amber-300 rounded bg-white"
                                />
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-slate-200">
                <div className="text-sm font-bold text-slate-900">
                  Grand Total: <span className="text-emerald-700">{formatMoney(grandTotal)}</span>
                </div>
                <div className="flex space-x-2">
                  <button
                    type="button"
                    onClick={() => setIsCreateOpen(false)}
                    className="px-3 py-1.5 border border-slate-300 rounded-lg"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg disabled:opacity-50"
                  >
                    {isSubmitting ? 'Submitting GRN...' : 'Submit Purchase (GRN)'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Detail Modal */}
      {detailData && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">
                Purchase Detail {detailData.purchase ? `— ${detailData.purchase.invoiceNo}` : ''}
              </h2>
              <button type="button" onClick={() => setDetailData(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto text-xs space-y-3">
              {isLoadingDetail ? (
                <div className="py-8 text-center text-slate-400">Loading purchase details...</div>
              ) : detailData.purchase ? (
                <>
                  <div className="grid grid-cols-3 gap-3 bg-slate-50 p-3 rounded-lg border border-slate-200">
                    <div>
                      <span className="text-slate-500">Supplier:</span>{' '}
                      <span className="font-semibold">{detailData.purchase.supplierName}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">Status:</span>{' '}
                      <span className="font-semibold uppercase">{detailData.purchase.status}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">Total:</span>{' '}
                      <span className="font-bold">{formatMoney(detailData.purchase.totalAmount)}</span>
                    </div>
                  </div>
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200">
                      <tr>
                        <th className="px-2 py-2">Product</th>
                        <th className="px-2 py-2">Batch</th>
                        <th className="px-2 py-2">Expiry</th>
                        <th className="px-2 py-2 text-right">Qty</th>
                        <th className="px-2 py-2 text-right">Unit Cost</th>
                        <th className="px-2 py-2 text-right">MRP</th>
                        <th className="px-2 py-2 text-right">Line Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(detailData.items || []).map((it: any) => (
                        <tr key={it.id}>
                          <td className="px-2 py-2 font-medium">{it.productName}</td>
                          <td className="px-2 py-2 font-mono">{it.batchNo}</td>
                          <td className="px-2 py-2">{String(it.expiryDate).split('T')[0]}</td>
                          <td className="px-2 py-2 text-right">{formatNumber(it.quantity)}</td>
                          <td className="px-2 py-2 text-right font-mono">Rs. {new Decimal(it.costPrice).toFixed(4)}</td>
                          <td className="px-2 py-2 text-right">{formatMoney(it.mrp)}</td>
                          <td className="px-2 py-2 text-right font-semibold">{formatMoney(it.lineTotal)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Void Modal */}
      {voidTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-red-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Void Purchase — {voidTarget.invoiceNo}</h2>
              <button type="button" onClick={() => setVoidTarget(null)} className="text-red-200 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleVoidPurchase} className="p-5 space-y-3 text-xs">
              {voidError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{voidError}</div>}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Void Reason * (min 3 chars)</label>
                <textarea
                  rows={3}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setVoidTarget(null)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isVoiding} className="px-4 py-1.5 bg-red-600 text-white font-semibold rounded-lg">
                  {isVoiding ? 'Voiding...' : 'Confirm Void'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
