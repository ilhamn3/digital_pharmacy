import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../utils/api.js';
import { formatMoney } from '../utils/cartMath.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { Upload, Download, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface PreviewRow {
  lineNumber: number;
  customerName: string;
  phone: string;
  openingBalance: string;
  asOfDate: string;
  creditLimit: string | null;
  action: 'create_customer' | 'existing_customer';
}

interface Issue {
  lineNumber: number;
  field?: string;
  message: string;
}

export interface DryRunResult {
  fileHash: string;
  alreadyImported: boolean;
  totalRows: number;
  validCount: number;
  errorCount: number;
  warningCount: number;
  customersToCreate: number;
  totalAmount: string;
  canCommit: boolean;
  todayClosed: boolean;
  rows: PreviewRow[];
  errors: Issue[];
  warnings: Issue[];
}

interface ImportHistory {
  id: string;
  filename: string | null;
  rowCount: number;
  customersCreated: number;
  totalAmount: string;
  importedBy: string;
  createdAt: string;
}

export const OPENING_BALANCE_TEMPLATE =
  'customer_name,phone,opening_balance,as_of_date,credit_limit\n' +
  'Nimal Perera,0771234567,2500.00,2026-01-31,5000.00\n' +
  'Kamala Silva,0719876543,850.50,2026-01-31,\n';

/**
 * Owner-only: import customers' credit balances carried over from the old system.
 * Step 1 dry run (preview, errors by line); step 2 commit the same file (same hash). All-or-nothing.
 */
export const OpeningBalancesPage: React.FC = () => {
  const [filename, setFilename] = useState<string>('');
  const [csvContent, setCsvContent] = useState<string>('');
  const [preview, setPreview] = useState<DryRunResult | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [history, setHistory] = useState<ImportHistory[]>([]);

  const loadHistory = useCallback(async () => {
    try {
      const res = await api.get<{ imports: ImportHistory[] }>('/customers/opening-balance-imports');
      setHistory(res.imports || []);
    } catch {
      setHistory([]);
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const downloadTemplate = () => {
    const blob = new Blob([OPENING_BALANCE_TEMPLATE], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'customer_opening_balances.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setPreview(null);
    setError(null);
    setMessage(null);
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setError('The file is larger than 5 MB.');
      return;
    }
    setFilename(file.name);
    setCsvContent(await file.text());
  };

  const runDryRun = async () => {
    if (!csvContent) return setError('Choose a CSV file first.');
    setIsBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await api.post<DryRunResult>('/customers/import-opening-balances', {
        csvContent,
        filename,
        dryRun: true
      });
      setPreview(res);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setIsBusy(false);
    }
  };

  const commit = async () => {
    if (!preview) return;
    setIsBusy(true);
    setError(null);
    try {
      const res = await api.post<{ message: string; alreadyImported?: boolean }>(
        '/customers/import-opening-balances',
        { csvContent, filename, dryRun: false, fileHash: preview.fileHash }
      );
      setMessage(res.message);
      setPreview(null);
      setCsvContent('');
      await loadHistory();
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="text-xl font-bold text-slate-100">Customer Opening Balances</h1>
        <p className="text-xs text-slate-400">
          Import what customers already owe from the old books. Unknown phone numbers create new customers. Each customer
          can have only one opening balance; ageing starts from the as-of date.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={downloadTemplate}
          className="inline-flex items-center gap-1 px-3 py-1.5 border border-slate-700 rounded text-xs text-slate-200"
        >
          <Download className="w-3.5 h-3.5" /> Download template
        </button>
        <label className="text-xs text-slate-300">
          <span className="sr-only">CSV file</span>
          <input aria-label="CSV file" type="file" accept=".csv,text/csv" onChange={onFile} />
        </label>
        <button
          type="button"
          onClick={runDryRun}
          disabled={!csvContent || isBusy}
          className="inline-flex items-center gap-1 px-3 py-1.5 bg-slate-700 disabled:opacity-50 rounded text-xs font-semibold text-white"
        >
          {isBusy && !preview ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
          Check file (dry run)
        </button>
      </div>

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

      {preview && (
        <div className="space-y-3" data-testid="import-preview">
          <div className="flex flex-wrap gap-3 text-xs">
            <span className="bg-slate-900 border border-slate-800 rounded px-3 py-1.5">Rows: {preview.totalRows}</span>
            <span className="bg-slate-900 border border-slate-800 rounded px-3 py-1.5">Valid: {preview.validCount}</span>
            <span className="bg-slate-900 border border-slate-800 rounded px-3 py-1.5 text-red-300">Errors: {preview.errorCount}</span>
            <span className="bg-slate-900 border border-slate-800 rounded px-3 py-1.5 text-amber-300">Warnings: {preview.warningCount}</span>
            <span className="bg-slate-900 border border-slate-800 rounded px-3 py-1.5">New customers: {preview.customersToCreate}</span>
            <span className="bg-slate-900 border border-slate-800 rounded px-3 py-1.5">Total: {formatMoney(preview.totalAmount)}</span>
          </div>

          {preview.alreadyImported && (
            <p className="text-xs text-amber-300">This exact file has already been imported. Committing again changes nothing.</p>
          )}
          {preview.todayClosed && <p className="text-xs text-amber-300">Today is already closed; imports are blocked.</p>}

          {preview.errors.length > 0 && (
            <div className="text-xs">
              <h2 className="font-semibold text-red-300 mb-1">Errors (fix the file and check again — nothing is imported while any remain)</h2>
              <ul className="space-y-0.5" data-testid="import-errors">
                {preview.errors.map((e, idx) => (
                  <li key={idx} className="text-red-200">
                    Line {e.lineNumber}
                    {e.field ? ` (${e.field})` : ''}: {e.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.warnings.length > 0 && (
            <div className="text-xs">
              <h2 className="font-semibold text-amber-300 mb-1">Warnings</h2>
              <ul className="space-y-0.5">
                {preview.warnings.map((w, idx) => (
                  <li key={idx} className="text-amber-200">
                    Line {w.lineNumber}
                    {w.field ? ` (${w.field})` : ''}: {w.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview.rows.length > 0 && (
            <table className="w-full text-xs text-slate-200">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="text-left py-1">Line</th>
                  <th className="text-left">Customer</th>
                  <th className="text-left">Phone</th>
                  <th className="text-right">Opening balance</th>
                  <th className="text-left">As of</th>
                  <th className="text-left">Action</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r) => (
                  <tr key={r.lineNumber} className="border-b border-slate-900">
                    <td className="py-1">{r.lineNumber}</td>
                    <td>{r.customerName}</td>
                    <td>{r.phone}</td>
                    <td className="text-right">{formatMoney(r.openingBalance)}</td>
                    <td>{r.asOfDate}</td>
                    <td>{r.action === 'create_customer' ? 'New customer' : 'Existing customer'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <button
            type="button"
            onClick={commit}
            disabled={!preview.canCommit || isBusy}
            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded text-xs font-semibold text-white"
          >
            {isBusy ? 'Importing…' : `Import ${preview.validCount} balance(s)`}
          </button>
        </div>
      )}

      {history.length > 0 && (
        <div className="text-xs">
          <h2 className="font-semibold text-slate-200 mb-1">Previous imports</h2>
          <ul className="space-y-0.5 text-slate-400">
            {history.map((h) => (
              <li key={h.id}>
                {new Date(h.createdAt).toLocaleString()} · {h.filename || 'unnamed'} · {h.rowCount} rows ·{' '}
                {h.customersCreated} new · {formatMoney(h.totalAmount)} · {h.importedBy}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
