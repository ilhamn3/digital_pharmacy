import React, { useState, useEffect, useCallback } from 'react';
import Decimal from 'decimal.js';
import { api } from '../utils/api.js';
import { formatMoney, formatNumber } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { useAuth } from '../context/AuthContext.js';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, SlidersHorizontal, Upload, X } from 'lucide-react';

type StockTab = 'low' | 'expiring' | 'expired' | 'adjustments' | 'opening-import';

export const StockPage: React.FC = () => {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [tab, setTab] = useState<StockTab>('low');
  const [expiringDays, setExpiringDays] = useState<30 | 60 | 90>(90);
  const [lowStock, setLowStock] = useState<any[]>([]);
  const [expiring, setExpiring] = useState<any[]>([]);
  const [expired, setExpired] = useState<any[]>([]);
  const [adjustments, setAdjustments] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Reconcile modal
  const [reconcileData, setReconcileData] = useState<any | null>(null);

  // Adjustment modal
  const [isAdjOpen, setIsAdjOpen] = useState(false);
  const [adjBatchId, setAdjBatchId] = useState('');
  const [adjBatchLabel, setAdjBatchLabel] = useState('');
  const [adjType, setAdjType] = useState<'damage' | 'expired_write_off' | 'correction'>('damage');
  const [adjQtyChange, setAdjQtyChange] = useState('');
  const [adjReason, setAdjReason] = useState('');
  const [adjError, setAdjError] = useState<string | null>(null);
  const [isAdjusting, setIsAdjusting] = useState(false);

  // Opening Stock Import state (Owner only)
  const [importCsvText, setImportCsvText] = useState('');
  const [importFilename, setImportFilename] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<any | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  const loadData = useCallback(async () => {
    if (tab === 'opening-import') return;
    setIsLoading(true);
    setError(null);
    try {
      if (tab === 'low') {
        const res = await api.get<{ products: any[] }>('/stock/low-stock');
        setLowStock(res.products || []);
      } else if (tab === 'expiring') {
        const res = await api.get<{ batches: any[] }>(`/stock/expiring?days=${expiringDays}`);
        setExpiring(res.batches || []);
      } else if (tab === 'expired') {
        const res = await api.get<{ batches: any[] }>('/stock/expired');
        setExpired(res.batches || []);
      } else {
        const res = await api.get<{ adjustments: any[] }>('/stock/adjustments?limit=50');
        setAdjustments(res.adjustments || []);
      }
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load stock data'));
    } finally {
      setIsLoading(false);
    }
  }, [tab, expiringDays]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleReconcile = async (batchId: string) => {
    try {
      const res = await api.get(`/stock/reconcile/${batchId}`);
      setReconcileData(res);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to reconcile batch'));
    }
  };

  const openAdjustmentModal = (
    batchId = '',
    batchLabel = '',
    type: 'damage' | 'expired_write_off' | 'correction' = 'damage',
    qtyChange = ''
  ) => {
    setAdjBatchId(batchId);
    setAdjBatchLabel(batchLabel);
    setAdjType(type);
    setAdjQtyChange(qtyChange);
    setAdjReason('');
    setAdjError(null);
    setIsAdjOpen(true);
  };

  const handleSubmitAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdjError(null);

    if (!adjBatchId.trim()) {
      setAdjError('Batch ID is required.');
      return;
    }
    let qtyDec: Decimal;
    try {
      qtyDec = new Decimal(adjQtyChange || '0');
      if (qtyDec.isZero()) {
        setAdjError('Quantity change must not be zero.');
        return;
      }
    } catch {
      setAdjError('Invalid quantity change.');
      return;
    }
    if (adjReason.trim().length < 3) {
      setAdjError('Reason is mandatory and must be at least 3 characters.');
      return;
    }

    setIsAdjusting(true);
    try {
      await api.post('/stock/adjustments', {
        batchId: adjBatchId.trim(),
        adjustmentType: adjType,
        quantityChange: qtyDec.toNumber(),
        reason: adjReason.trim()
      });
      setStatusMessage('Stock adjustment recorded successfully.');
      setIsAdjOpen(false);
      await loadData();
    } catch (err) {
      setAdjError(getFriendlyErrorMessage(err, 'Failed to submit stock adjustment'));
    } finally {
      setIsAdjusting(false);
    }
  };

  const handleOpeningCsvFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFilename(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      setImportCsvText(String(reader.result || ''));
      setImportResult(null);
      setImportError(null);
    };
    reader.readAsText(file);
  };

  const handleRunOpeningImport = async (dryRun: boolean) => {
    if (!importCsvText.trim()) {
      setImportError('Please upload or paste a CSV file first.');
      return;
    }
    setIsImporting(true);
    setImportError(null);
    try {
      const res = await api.post(`/stock/opening-import?dry_run=${dryRun}`, {
        csvContent: importCsvText,
        filename: importFilename,
        dryRun
      });
      setImportResult(res);
      if (!dryRun) {
        setStatusMessage(res.message || 'Opening stock import completed.');
      }
    } catch (err: any) {
      if (err?.details) {
        setImportResult({ errors: err.details });
      }
      setImportError(getFriendlyErrorMessage(err, 'Opening stock import failed'));
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {(
            [
              { id: 'low', label: 'Low Stock' },
              { id: 'expiring', label: 'Expiring Soon' },
              { id: 'expired', label: 'Expired (Write-Off)' },
              { id: 'adjustments', label: 'Adjustment Log' },
              ...(isOwner ? [{ id: 'opening-import' as const, label: 'Opening Stock Import' }] : [])
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`px-3 py-1.5 rounded-lg font-semibold ${
                tab === t.id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {t.label}
            </button>
          ))}

          {tab === 'expiring' && (
            <select
              value={expiringDays}
              onChange={(e) => setExpiringDays(Number(e.target.value) as 30 | 60 | 90)}
              className="ml-2 px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white text-xs"
            >
              <option value={30}>Next 30 Days</option>
              <option value={60}>Next 60 Days</option>
              <option value={90}>Next 90 Days</option>
            </select>
          )}
        </div>

        <button
          type="button"
          onClick={() => openAdjustmentModal()}
          className="flex items-center space-x-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          <span>New Adjustment</span>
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
        {tab === 'opening-import' ? (
          <div className="p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-sm text-slate-900">Opening Stock Batch Import (Owner Only)</h3>
                <p className="text-slate-500">
                  Columns: <code>barcode</code> or <code>product_id</code>, <code>batch_no</code>, <code>expiry_date</code> (YYYY-MM-DD, or a month such as 12/2026, stored as its last day),{' '}
                  <code>quantity</code>, <code>cost_price</code> (or <code>pack_cost</code> + <code>pack_size</code>), <code>mrp</code>. Max 5,000 rows.
                </p>
              </div>
              <Upload className="w-5 h-5 text-emerald-600" />
            </div>

            <input type="file" accept=".csv,text/csv" onChange={handleOpeningCsvFile} className="block text-xs" />
            <textarea
              rows={6}
              value={importCsvText}
              onChange={(e) => {
                setImportCsvText(e.target.value);
                setImportResult(null);
              }}
              placeholder="barcode,batch_no,expiry_date,quantity,cost_price,mrp"
              className="w-full p-2.5 border border-slate-300 rounded-lg font-mono text-[11px]"
            />

            {importError && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{importError}</div>
            )}

            {importResult && (
              <div className="space-y-3">
                {importResult.alreadyImported && (
                  <div className="p-2.5 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg font-semibold">
                    Warning: This exact file has already been imported. Confirming will be blocked.
                  </div>
                )}
                {importResult.dryRun && (
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                    Dry-Run Summary: Total <strong>{importResult.totalRows}</strong> · Valid{' '}
                    <strong className="text-emerald-700">{importResult.validCount}</strong> · Errors{' '}
                    <strong className="text-red-700">{importResult.errorCount}</strong> · Warnings{' '}
                    <strong className="text-amber-700">{importResult.warningCount}</strong>
                  </div>
                )}
                {Array.isArray(importResult.errors) && importResult.errors.length > 0 && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg max-h-40 overflow-y-auto space-y-1">
                    <div className="font-bold text-red-900">Row Validation Errors:</div>
                    {importResult.errors.map((er: any, idx: number) => (
                      <div key={idx} className="text-red-800">
                        Row {er.rowNumber} ({er.identifier}): {(er.errors || []).join('; ')}
                      </div>
                    ))}
                  </div>
                )}
                {Array.isArray(importResult.previewRows) && importResult.previewRows.length > 0 && (
                  <table className="w-full text-left border border-slate-200">
                    <thead className="bg-slate-50 border-b border-slate-200">
                      <tr>
                        <th className="px-2 py-1.5">Row</th>
                        <th className="px-2 py-1.5">Product</th>
                        <th className="px-2 py-1.5">Batch</th>
                        <th className="px-2 py-1.5">Expiry</th>
                        <th className="px-2 py-1.5 text-right">Qty</th>
                        <th className="px-2 py-1.5 text-right">Unit Cost</th>
                        <th className="px-2 py-1.5 text-right">MRP</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {importResult.previewRows.map((pr: any) => (
                        <tr key={pr.rowNumber}>
                          <td className="px-2 py-1.5">{pr.rowNumber}</td>
                          <td className="px-2 py-1.5 font-medium">{pr.productName}</td>
                          <td className="px-2 py-1.5 font-mono">{pr.batchNo}</td>
                          <td className="px-2 py-1.5">{pr.expiryDate}</td>
                          <td className="px-2 py-1.5 text-right">{pr.quantity}</td>
                          <td className="px-2 py-1.5 text-right font-mono">Rs. {pr.costPrice}</td>
                          <td className="px-2 py-1.5 text-right">{formatMoney(pr.mrp)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            <div className="flex justify-end space-x-2">
              <button
                type="button"
                disabled={isImporting}
                onClick={() => handleRunOpeningImport(true)}
                className="px-3.5 py-1.5 border border-slate-300 rounded-lg font-medium hover:bg-slate-50"
              >
                Dry-Run Preview
              </button>
              <button
                type="button"
                disabled={isImporting}
                onClick={() => handleRunOpeningImport(false)}
                className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg disabled:opacity-50"
              >
                {isImporting ? 'Importing...' : 'Confirm Import'}
              </button>
            </div>
          </div>
        ) : isLoading ? (
          <div className="p-8 text-center text-xs text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
            Loading stock data...
          </div>
        ) : tab === 'low' ? (
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
              <tr>
                <th className="px-4 py-2.5">Product</th>
                <th className="px-3 py-2.5">Category</th>
                <th className="px-3 py-2.5 text-right">Current Stock</th>
                <th className="px-3 py-2.5 text-right">Reorder Level</th>
                <th className="px-4 py-2.5 text-right">Value at Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lowStock.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                    All active products are above reorder level.
                  </td>
                </tr>
              ) : (
                lowStock.map((p) => (
                  <tr key={p.id}>
                    <td className="px-4 py-2.5 font-semibold text-slate-900">{p.name}</td>
                    <td className="px-3 py-2.5">{p.category}</td>
                    <td className="px-3 py-2.5 text-right font-bold text-red-700">{formatNumber(p.currentStock)}</td>
                    <td className="px-3 py-2.5 text-right">{formatNumber(p.reorderLevel)}</td>
                    <td className="px-4 py-2.5 text-right">{formatMoney(p.valueAtCost)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        ) : tab === 'expiring' || tab === 'expired' ? (
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
              <tr>
                <th className="px-4 py-2.5">Product / Batch</th>
                <th className="px-3 py-2.5">Expiry Date</th>
                <th className="px-3 py-2.5 text-right">Qty</th>
                <th className="px-3 py-2.5 text-right">Value at Cost</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(tab === 'expiring' ? expiring : expired).length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                    No batches in this category.
                  </td>
                </tr>
              ) : (
                (tab === 'expiring' ? expiring : expired).map((b) => (
                  <tr key={b.batchId}>
                    <td className="px-4 py-2.5">
                      <div className="font-semibold text-slate-900">{b.productName}</div>
                      <div className="text-[11px] font-mono text-slate-500">Batch: {b.batchNo}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      {String(b.expiryDate).split('T')[0]}{' '}
                      <span className="text-[11px] text-slate-500">
                        ({tab === 'expiring' ? `${b.daysUntilExpiry}d left` : `${b.daysExpired}d ago`})
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-semibold">{formatNumber(b.currentQuantity)}</td>
                    <td className="px-3 py-2.5 text-right">{formatMoney(b.valueAtCost)}</td>
                    <td className="px-4 py-2.5 text-right space-x-1">
                      <button
                        type="button"
                        onClick={() => handleReconcile(b.batchId)}
                        className="px-2 py-1 border border-slate-200 rounded hover:bg-slate-100 inline-flex items-center space-x-1"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Reconcile</span>
                      </button>
                      {tab === 'expired' && (
                        <button
                          type="button"
                          onClick={() =>
                            openAdjustmentModal(
                              b.batchId,
                              `${b.productName} (${b.batchNo})`,
                              'expired_write_off',
                              `-${b.currentQuantity}`
                            )
                          }
                          className="px-2 py-1 border border-red-200 text-red-700 bg-red-50 rounded hover:bg-red-100"
                        >
                          Write Off
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
              <tr>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-3 py-2.5">Product / Batch</th>
                <th className="px-3 py-2.5">Type</th>
                <th className="px-3 py-2.5 text-right">Qty Change</th>
                <th className="px-3 py-2.5">Reason</th>
                <th className="px-4 py-2.5">By</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {adjustments.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                    No stock adjustments recorded.
                  </td>
                </tr>
              ) : (
                adjustments.map((a) => (
                  <tr key={a.id}>
                    <td className="px-4 py-2.5">{new Date(a.createdAt).toLocaleString()}</td>
                    <td className="px-3 py-2.5">
                      <div className="font-semibold">{a.productName}</div>
                      <div className="text-[11px] font-mono text-slate-500">{a.batchNo}</div>
                    </td>
                    <td className="px-3 py-2.5 font-mono">{a.adjustmentType}</td>
                    <td className="px-3 py-2.5 text-right font-bold">{formatNumber(a.quantityChange)}</td>
                    <td className="px-3 py-2.5">{a.reason}</td>
                    <td className="px-4 py-2.5">{a.adjustedByName}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Reconcile Modal */}
      {reconcileData && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Batch Stock Reconciliation</h2>
              <button type="button" onClick={() => setReconcileData(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 text-xs space-y-2">
              <div><span className="text-slate-500">Product:</span> <strong>{reconcileData.productName}</strong></div>
              <div><span className="text-slate-500">Batch No:</span> <strong className="font-mono">{reconcileData.batchNo}</strong></div>
              <div><span className="text-slate-500">Batch Current Qty:</span> <strong>{formatNumber(reconcileData.batchCurrentQuantity)}</strong></div>
              <div><span className="text-slate-500">Sum of Movements:</span> <strong>{formatNumber(reconcileData.sumOfMovements)}</strong></div>
              <div className={`p-2 rounded font-semibold ${reconcileData.isReconciled ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>
                {reconcileData.isReconciled ? 'Reconciled: Batch matches stock_movements ledger.' : `Discrepancy: ${reconcileData.discrepancy}`}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Adjustment Modal */}
      {isAdjOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Record Stock Adjustment</h2>
              <button type="button" onClick={() => setIsAdjOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmitAdjustment} className="p-5 space-y-3 text-xs">
              {adjError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{adjError}</div>}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Batch ID (UUID) *</label>
                {adjBatchLabel && <div className="text-[11px] text-slate-500 mb-1">{adjBatchLabel}</div>}
                <input
                  type="text"
                  value={adjBatchId}
                  onChange={(e) => setAdjBatchId(e.target.value)}
                  placeholder="Batch UUID"
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Adjustment Type *</label>
                <select
                  value={adjType}
                  onChange={(e) => setAdjType(e.target.value as any)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="damage">Damage</option>
                  <option value="expired_write_off">Expired Write-Off</option>
                  <option value="correction">Correction</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Quantity Change * (negative to reduce)</label>
                <input
                  type="number"
                  step="0.01"
                  value={adjQtyChange}
                  onChange={(e) => setAdjQtyChange(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Reason * (min 3 chars)</label>
                <textarea
                  rows={2}
                  value={adjReason}
                  onChange={(e) => setAdjReason(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setIsAdjOpen(false)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isAdjusting} className="px-4 py-1.5 bg-emerald-600 text-white font-semibold rounded-lg">
                  {isAdjusting ? 'Submitting...' : 'Submit Adjustment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
