import React, { useState, useEffect, useCallback } from 'react';
import Decimal from 'decimal.js';
import { api, getAccessToken } from '../utils/api.js';
import { formatMoney, formatNumber } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { daysToExpiry } from '../utils/expiry.js';
import {
  Search,
  Plus,
  Edit2,
  Power,
  Upload,
  Download,
  Layers,
  X,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';

interface ProductRow {
  id: string;
  name: string;
  genericName: string | null;
  barcode: string | null;
  category: string;
  unit: string;
  packSize: number;
  isRxRequired: boolean;
  isTaxable?: boolean;
  loosePrice?: string | null;
  reorderLevel: string;
  isActive: boolean;
  totalStock: string;
  expiredQuantity: string;
  shortShelfLifeQuantity?: string;
  activeBatchCount: number;
  mrp: string | null;
}

interface BatchDetail {
  id: string;
  batchNo: string;
  expiryDate: string;
  mrp: string;
  costPrice?: string;
  supplierName?: string | null;
  initialQuantity: string;
  currentQuantity: string;
  isExpired: boolean;
}

const PAGE_SIZE = 20;

export function getExpiryBadge(expiryDateStr: string): { label: string; className: string } {
  const diffDays = daysToExpiry(expiryDateStr) ?? 0;

  if (diffDays <= 0) {
    return { label: 'Expired', className: 'bg-red-100 text-red-800 border-red-300' };
  }
  if (diffDays < 30) {
    return { label: `${diffDays}d (<30d)`, className: 'bg-orange-100 text-orange-800 border-orange-300' };
  }
  if (diffDays < 60) {
    return { label: `${diffDays}d (<60d)`, className: 'bg-amber-100 text-amber-800 border-amber-300' };
  }
  if (diffDays < 90) {
    return { label: `${diffDays}d (<90d)`, className: 'bg-yellow-100 text-yellow-800 border-yellow-300' };
  }
  return { label: 'OK', className: 'bg-emerald-100 text-emerald-800 border-emerald-300' };
}

export const ProductsPage: React.FC = () => {
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [activeFilter, setActiveFilter] = useState<'all' | 'true' | 'false'>('all');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Create / Edit modal state
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<ProductRow | null>(null);
  const [formName, setFormName] = useState('');
  const [formGeneric, setFormGeneric] = useState('');
  const [formBarcode, setFormBarcode] = useState('');
  const [formCategory, setFormCategory] = useState('Analgesics');
  const [formUnit, setFormUnit] = useState('tablet');
  const [formPackSize, setFormPackSize] = useState('1');
  const [formReorderLevel, setFormReorderLevel] = useState('10');
  const [formIsRx, setFormIsRx] = useState(false);
  const [formIsTaxable, setFormIsTaxable] = useState(true);
  const [formLoosePrice, setFormLoosePrice] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Batches drawer/modal state
  const [batchesProduct, setBatchesProduct] = useState<ProductRow | null>(null);
  const [batches, setBatches] = useState<BatchDetail[]>([]);
  const [isLoadingBatches, setIsLoadingBatches] = useState(false);

  // CSV Import modal state
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [csvContent, setCsvContent] = useState('');
  const [importPreview, setImportPreview] = useState<any | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  const loadProducts = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset)
      });
      if (search.trim()) params.set('search', search.trim());
      if (activeFilter !== 'all') params.set('isActive', activeFilter);

      const res = await api.get<{ total: number; products: ProductRow[] }>(
        `/products?${params.toString()}`
      );
      setProducts(res.products || []);
      setTotal(res.total || 0);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load products'));
    } finally {
      setIsLoading(false);
    }
  }, [offset, search, activeFilter]);

  useEffect(() => {
    loadProducts();
  }, [loadProducts]);

  const openCreateForm = () => {
    setEditingProduct(null);
    setFormName('');
    setFormGeneric('');
    setFormBarcode('');
    setFormCategory('Analgesics');
    setFormUnit('tablet');
    setFormPackSize('1');
    setFormReorderLevel('10');
    setFormIsRx(false);
    setFormIsTaxable(true);
    setFormLoosePrice('');
    setFormError(null);
    setIsFormOpen(true);
  };

  const openEditForm = (p: ProductRow) => {
    setEditingProduct(p);
    setFormName(p.name);
    setFormGeneric(p.genericName || '');
    setFormBarcode(p.barcode || '');
    setFormCategory(p.category);
    setFormUnit(p.unit);
    setFormPackSize(String(p.packSize));
    setFormReorderLevel(String(p.reorderLevel));
    setFormIsRx(p.isRxRequired);
    setFormIsTaxable(Boolean(p.isTaxable));
    setFormLoosePrice(p.loosePrice ?? '');
    setFormError(null);
    setIsFormOpen(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!formName.trim()) {
      setFormError('Product name is required.');
      return;
    }
    if (!formCategory.trim() || !formUnit.trim()) {
      setFormError('Category and unit are required.');
      return;
    }

    const packSizeNum = parseInt(formPackSize, 10);
    if (isNaN(packSizeNum) || packSizeNum < 1) {
      setFormError('Pack size must be a whole number of at least 1.');
      return;
    }

    let reorderNum = 0;
    try {
      const dec = new Decimal(formReorderLevel || '0');
      if (dec.isNegative()) {
        setFormError('Reorder level cannot be negative.');
        return;
      }
      reorderNum = dec.toNumber();
    } catch {
      setFormError('Reorder level must be a valid number.');
      return;
    }

    setIsSaving(true);
    try {
      const loose = formLoosePrice.trim();
      if (loose && packSizeNum > 1 && !/^\d+(\.\d{1,2})?$/.test(loose)) {
        setFormError('Loose price must be an amount with at most 2 decimals.');
        setIsSaving(false);
        return;
      }
      const payload = {
        name: formName.trim(),
        genericName: formGeneric.trim() || null,
        barcode: formBarcode.trim() || null,
        category: formCategory.trim(),
        unit: formUnit.trim(),
        packSize: packSizeNum,
        isRxRequired: formIsRx,
        isTaxable: formIsTaxable,
        // Empty = use pack price / pack size rounded up; pack size 1 has no loose option.
        loosePrice: packSizeNum > 1 && loose ? loose : null,
        reorderLevel: reorderNum
      };

      if (editingProduct) {
        await api.put(`/products/${editingProduct.id}`, payload);
        setStatusMessage(`Updated product "${payload.name}".`);
      } else {
        await api.post('/products', payload);
        setStatusMessage(`Created product "${payload.name}".`);
      }
      setIsFormOpen(false);
      await loadProducts();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err, 'Failed to save product'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleStatus = async (p: ProductRow) => {
    const actionLabel = p.isActive ? 'deactivate' : 'reactivate';
    if (!window.confirm(`Are you sure you want to ${actionLabel} "${p.name}"?`)) return;

    try {
      await api.patch(`/products/${p.id}/status`, { isActive: !p.isActive });
      setStatusMessage(`Product "${p.name}" ${p.isActive ? 'deactivated' : 'reactivated'}.`);
      await loadProducts();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, `Failed to ${actionLabel} product`));
    }
  };

  const openBatchesModal = async (p: ProductRow) => {
    setBatchesProduct(p);
    setBatches([]);
    setIsLoadingBatches(true);
    try {
      const res = await api.get<{ product: { batches: BatchDetail[] } }>(`/products/${p.id}`);
      setBatches(res.product?.batches || []);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load product batches'));
    } finally {
      setIsLoadingBatches(false);
    }
  };

  const handleExportCsv = async () => {
    try {
      const token = getAccessToken();
      const res = await fetch('/api/v1/products/export-csv', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: 'include'
      });
      if (!res.ok) throw new Error('CSV export failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `products-export-${new Date().toISOString().split('T')[0]}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to export CSV'));
    }
  };

  const handleCsvFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setCsvContent(String(reader.result || ''));
      setImportPreview(null);
      setImportError(null);
    };
    reader.readAsText(file);
  };

  const handleRunImport = async (dryRun: boolean) => {
    if (!csvContent.trim()) {
      setImportError('Please select a CSV file or paste CSV content first.');
      return;
    }
    setIsImporting(true);
    setImportError(null);
    try {
      const res = await api.post(`/products/import-csv?dryRun=${dryRun}`, {
        csvContent,
        dryRun
      });
      setImportPreview(res);
      if (!dryRun) {
        setStatusMessage(`CSV import completed: ${res.importedRows || 0} rows imported.`);
        setIsImportOpen(false);
        await loadProducts();
      }
    } catch (err: any) {
      if (err?.details) {
        setImportPreview({ errors: err.details });
      }
      setImportError(getFriendlyErrorMessage(err, 'CSV import validation failed'));
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      {/* Toolbar */}
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
          <div className="relative flex-1 max-w-sm">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setOffset(0);
                setSearch(e.target.value);
              }}
              placeholder="Search name, generic name, or barcode..."
              className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-500"
            />
          </div>
          <select
            value={activeFilter}
            onChange={(e) => {
              setOffset(0);
              setActiveFilter(e.target.value as any);
            }}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
          >
            <option value="all">All Status</option>
            <option value="true">Active Only</option>
            <option value="false">Inactive Only</option>
          </select>
        </div>

        <div className="flex items-center space-x-2 text-xs">
          <button
            type="button"
            onClick={() => {
              setCsvContent('');
              setImportPreview(null);
              setImportError(null);
              setIsImportOpen(true);
            }}
            className="flex items-center space-x-1.5 px-3 py-1.5 border border-slate-300 rounded-lg hover:bg-slate-50 font-medium text-slate-700"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Import CSV</span>
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            className="flex items-center space-x-1.5 px-3 py-1.5 border border-slate-300 rounded-lg hover:bg-slate-50 font-medium text-slate-700"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={openCreateForm}
            className="flex items-center space-x-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-semibold"
          >
            <Plus className="w-4 h-4" />
            <span>New Product</span>
          </button>
        </div>
      </div>

      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg flex items-center justify-between">
          <span className="flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span>{statusMessage}</span>
          </span>
          <button type="button" onClick={() => setStatusMessage(null)} className="text-emerald-700 hover:underline">
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Products Table */}
      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
              <tr>
                <th className="px-4 py-2.5">Product / Generic</th>
                <th className="px-3 py-2.5">Barcode</th>
                <th className="px-3 py-2.5">Category</th>
                <th className="px-3 py-2.5 text-right">Stock On Hand</th>
                <th className="px-3 py-2.5 text-right">Reorder</th>
                <th className="px-3 py-2.5 text-center">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                    <Loader2 className="w-5 h-5 animate-spin inline mr-2 text-emerald-600" />
                    Loading products...
                  </td>
                </tr>
              ) : products.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                    No products found matching your search.
                  </td>
                </tr>
              ) : (
                products.map((p) => {
                  const stockDec = new Decimal(p.totalStock || '0');
                  const reorderDec = new Decimal(p.reorderLevel || '0');
                  const isLow = stockDec.lte(reorderDec);
                  return (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5">
                        <div className="font-semibold text-slate-900 flex items-center gap-1.5">
                          <span>{p.name}</span>
                          {p.isRxRequired && (
                            <span className="px-1.5 py-0.2 text-[10px] font-bold bg-rose-100 text-rose-700 rounded border border-rose-200">
                              Rx
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {p.genericName || '—'} · Pack {p.packSize} {p.unit}
                          {p.isTaxable ? ' · VAT' : ''}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-slate-700">{p.barcode || '—'}</td>
                      <td className="px-3 py-2.5 text-slate-700">{p.category}</td>
                      <td className="px-3 py-2.5 text-right font-semibold">
                        <span className={isLow ? 'text-amber-700' : 'text-slate-900'}>
                          {formatNumber(p.totalStock)}
                        </span>
                        {new Decimal(p.expiredQuantity || '0').gt(0) && (
                          <div className="text-[10px] text-red-600">
                            +{formatNumber(p.expiredQuantity)} expired
                          </div>
                        )}
                        {new Decimal(p.shortShelfLifeQuantity || '0').gt(0) && (
                          <div className="text-[10px] text-amber-700">
                            +{formatNumber(p.shortShelfLifeQuantity!)} under minimum shelf life
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-600">
                        {formatNumber(p.reorderLevel)}
                      </td>
                      <td className="px-3 py-2.5 text-center">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            p.isActive
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-slate-200 text-slate-600'
                          }`}
                        >
                          {p.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center space-x-1">
                          <button
                            type="button"
                            onClick={() => openBatchesModal(p)}
                            title="View Batches"
                            className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-700 inline-flex items-center space-x-1"
                          >
                            <Layers className="w-3.5 h-3.5" />
                            <span>Batches ({p.activeBatchCount})</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditForm(p)}
                            title="Edit Product"
                            className="p-1.5 rounded border border-slate-200 hover:bg-slate-100 text-slate-700"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleToggleStatus(p)}
                            title={p.isActive ? 'Deactivate' : 'Reactivate'}
                            className={`p-1.5 rounded border ${
                              p.isActive
                                ? 'border-amber-200 text-amber-700 hover:bg-amber-50'
                                : 'border-emerald-200 text-emerald-700 hover:bg-emerald-50'
                            }`}
                          >
                            <Power className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
          <span>
            Showing {products.length === 0 ? 0 : offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}
          </span>
          <div className="flex items-center space-x-1">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40 hover:bg-white"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={offset + PAGE_SIZE >= total}
              onClick={() => setOffset(offset + PAGE_SIZE)}
              className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40 hover:bg-white"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Create / Edit Product Modal */}
      {isFormOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">{editingProduct ? 'Edit Product' : 'Create New Product'}</h2>
              <button type="button" onClick={() => setIsFormOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveProduct} className="p-5 space-y-3 text-xs">
              {formError && (
                <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{formError}</div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <label className="block font-semibold text-slate-700 mb-1">Product Name *</label>
                  <input
                    type="text"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="e.g. Panadol 500mg"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Generic Name</label>
                  <input
                    type="text"
                    value={formGeneric}
                    onChange={(e) => setFormGeneric(e.target.value)}
                    placeholder="e.g. Paracetamol"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Barcode</label>
                  <input
                    type="text"
                    value={formBarcode}
                    onChange={(e) => setFormBarcode(e.target.value)}
                    placeholder="Unique barcode"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Category *</label>
                  <input
                    type="text"
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Unit *</label>
                  <input
                    type="text"
                    value={formUnit}
                    onChange={(e) => setFormUnit(e.target.value)}
                    placeholder="tablet / capsule / bottle"
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Pack Size *</label>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={formPackSize}
                    onChange={(e) => setFormPackSize(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Reorder Level *</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={formReorderLevel}
                    onChange={(e) => setFormReorderLevel(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              <label className="flex items-center space-x-2 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={formIsRx}
                  onChange={(e) => setFormIsRx(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-600"
                />
                <span className="font-medium text-slate-700">Prescription Required (Rx)</span>
              </label>
              <label className="flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  aria-label="Taxable (VAT)"
                  checked={formIsTaxable}
                  onChange={(e) => setFormIsTaxable(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-600"
                />
                <span className="font-medium text-slate-700">Taxable (VAT applies)</span>
              </label>
              {parseInt(formPackSize, 10) > 1 && (
                <div>
                  <label htmlFor="product-loose-price" className="block font-semibold text-slate-700 mb-1">
                    Loose price per {formUnit || 'unit'} (optional)
                  </label>
                  <input
                    id="product-loose-price"
                    type="text"
                    inputMode="decimal"
                    placeholder="Auto: pack price ÷ pack size, rounded up"
                    value={formLoosePrice}
                    onChange={(e) => setFormLoosePrice(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
              )}
              <div className="pt-3 flex justify-end space-x-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setIsFormOpen(false)}
                  className="px-3 py-1.5 border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg disabled:opacity-50"
                >
                  {isSaving ? 'Saving...' : 'Save Product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Batches Modal */}
      {batchesProduct && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-3xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <h2 className="font-bold text-sm">Batches — {batchesProduct.name}</h2>
                <p className="text-[11px] text-slate-400">FEFO order with expiry alerts</p>
              </div>
              <button type="button" onClick={() => setBatchesProduct(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto flex-1">
              {isLoadingBatches ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
                  Loading batches...
                </div>
              ) : batches.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">No active batches for this product.</div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2">Batch No</th>
                      <th className="px-3 py-2">Expiry Date</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2 text-right">Cost</th>
                      <th className="px-3 py-2 text-right">MRP</th>
                      <th className="px-3 py-2 text-right">Qty</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {batches.map((b) => {
                      const badge = getExpiryBadge(b.expiryDate);
                      return (
                        <tr key={b.id}>
                          <td className="px-3 py-2 font-mono font-semibold text-slate-800">{b.batchNo}</td>
                          <td className="px-3 py-2">{String(b.expiryDate).split('T')[0]}</td>
                          <td className="px-3 py-2">
                            <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${badge.className}`}>
                              {badge.label}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-right font-mono">
                            {b.costPrice !== undefined ? `Rs. ${new Decimal(b.costPrice).toFixed(4)}` : '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-semibold">{formatMoney(b.mrp)}</td>
                          <td className="px-3 py-2 text-right font-semibold">{formatNumber(b.currentQuantity)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* CSV Import Modal */}
      {isImportOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Opening Stock CSV Import</h2>
              <button type="button" onClick={() => setIsImportOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 overflow-y-auto text-xs flex-1">
              <input type="file" accept=".csv,text/csv" onChange={handleCsvFileChange} className="block w-full text-xs" />
              <textarea
                rows={5}
                value={csvContent}
                onChange={(e) => {
                  setCsvContent(e.target.value);
                  setImportPreview(null);
                }}
                placeholder="Paste CSV content (headers: name,generic_name,barcode,category,unit,pack_size,is_rx_required,reorder_level,batch_no,expiry_date,quantity,cost_price,mrp)"
                className="w-full p-2.5 border border-slate-300 rounded-lg font-mono text-[11px]"
              />
              {importError && (
                <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{importError}</div>
              )}
              {importPreview?.errors && Array.isArray(importPreview.errors) && importPreview.errors.length > 0 && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg max-h-40 overflow-y-auto space-y-1">
                  <div className="font-bold text-amber-900">Row Errors:</div>
                  {importPreview.errors.map((er: any, idx: number) => (
                    <div key={idx} className="text-amber-800">
                      Row {er.rowNumber ?? er.row ?? idx + 1}: {Array.isArray(er.errors) ? er.errors.join('; ') : er.message || JSON.stringify(er)}
                    </div>
                  ))}
                </div>
              )}
              {importPreview?.preview && Array.isArray(importPreview.preview) && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-900">
                  Dry-run passed: {importPreview.totalRows || importPreview.preview.length} valid rows ready to import.
                </div>
              )}
            </div>
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end space-x-2 text-xs">
              <button
                type="button"
                disabled={isImporting}
                onClick={() => handleRunImport(true)}
                className="px-3 py-1.5 border border-slate-300 rounded-lg font-medium hover:bg-white"
              >
                Dry-Run Preview
              </button>
              <button
                type="button"
                disabled={isImporting}
                onClick={() => handleRunImport(false)}
                className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg"
              >
                {isImporting ? 'Importing...' : 'Confirm Import'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
