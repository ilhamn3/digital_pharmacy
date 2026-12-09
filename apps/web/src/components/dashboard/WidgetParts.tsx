import React, { useState } from 'react';
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Download, Inbox, Loader2, Minus, RefreshCw } from 'lucide-react';
import { ApiError } from '../../utils/api.js';
import { getFriendlyErrorMessage } from '../../utils/errors.js';
import { downloadReportCsv, ReportName, ReportQuery } from '../../utils/reportsApi.js';
import { Delta } from '../../utils/reportFormat.js';

/** Turns a failed report request into a sentence the user can act on. */
export function reportErrorMessage(err: unknown): string {
  if (err instanceof ApiError && err.status === 400 && err.message) return err.message;
  return getFriendlyErrorMessage(err, 'Could not load this report.');
}

interface WidgetProps {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
  'data-testid'?: string;
}

/** A dashboard card: a title row with optional actions, then its content. */
export const Widget: React.FC<WidgetProps> = ({ title, subtitle, actions, className = '', children, ...rest }) => (
  <section
    className={`bg-white border border-slate-200 rounded-xl shadow-sm flex flex-col min-w-0 ${className}`}
    aria-label={title}
    data-testid={rest['data-testid']}
  >
    <header className="flex items-start justify-between gap-3 px-4 pt-3.5 pb-2.5 border-b border-slate-100">
      <div className="min-w-0">
        <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
        {subtitle && <div className="text-[11px] text-slate-500 mt-0.5">{subtitle}</div>}
      </div>
      {actions && <div className="flex items-center gap-1.5 shrink-0">{actions}</div>}
    </header>
    <div className="p-4 flex-1 min-w-0">{children}</div>
  </section>
);

interface QueryLike {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => unknown;
  isFetching?: boolean;
}

interface WidgetStateProps {
  query: QueryLike;
  isEmpty?: boolean;
  emptyMessage?: string;
  skeleton?: React.ReactNode;
  children: () => React.ReactNode;
}

/** Shows loading, error or empty states for a widget, or its content. */
export const WidgetState: React.FC<WidgetStateProps> = ({ query, isEmpty, emptyMessage, skeleton, children }) => {
  if (query.isPending) return <>{skeleton ?? <SkeletonRows rows={4} />}</>;
  if (query.isError) return <ErrorState message={reportErrorMessage(query.error)} onRetry={() => query.refetch()} />;
  if (isEmpty) return <EmptyState message={emptyMessage ?? 'Nothing to show yet.'} />;
  return <>{children()}</>;
};

export const SkeletonRows: React.FC<{ rows?: number; className?: string }> = ({ rows = 4, className = '' }) => (
  <div className={`space-y-2 animate-pulse ${className}`} role="status" aria-label="Loading">
    {Array.from({ length: rows }, (_, i) => (
      <div key={i} className="h-5 rounded bg-slate-100" style={{ width: `${92 - ((i * 13) % 30)}%` }} />
    ))}
    <span className="sr-only">Loading…</span>
  </div>
);

export const ErrorState: React.FC<{ message: string; onRetry: () => void }> = ({ message, onRetry }) => (
  <div role="alert" className="flex flex-col items-center justify-center text-center gap-2 py-6 text-xs">
    <AlertTriangle className="w-5 h-5 text-red-500" aria-hidden="true" />
    <p className="text-slate-700 max-w-xs">{message}</p>
    <button
      type="button"
      onClick={onRetry}
      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 text-slate-700 hover:bg-slate-50"
    >
      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
      Try again
    </button>
  </div>
);

export const EmptyState: React.FC<{ message: string }> = ({ message }) => (
  <div className="flex flex-col items-center justify-center text-center gap-2 py-6 text-xs text-slate-500">
    <Inbox className="w-5 h-5 text-slate-400" aria-hidden="true" />
    <p>{message}</p>
  </div>
);

interface CsvButtonProps {
  report: ReportName;
  params?: ReportQuery;
  label?: string;
  disabled?: boolean;
}

/** Downloads the server's CSV export for a report (the export is audited server-side). */
export const CsvButton: React.FC<CsvButtonProps> = ({ report, params, label = 'CSV', disabled }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onClick = async () => {
    setBusy(true);
    setError(null);
    try {
      await downloadReportCsv(report, params);
    } catch (err) {
      setError(reportErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-1.5">
      {error && (
        <span role="alert" className="text-[11px] text-red-600 max-w-[14rem] truncate" title={error}>
          {error}
        </span>
      )}
      <button
        type="button"
        onClick={onClick}
        disabled={busy || disabled}
        title={`Download ${label === 'CSV' ? 'this report' : label} as CSV`}
        aria-label={`Export ${label === 'CSV' ? report : label} as CSV`}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-300 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Download className="w-3.5 h-3.5" aria-hidden="true" />}
        CSV
      </button>
    </span>
  );
};

interface DeltaTextProps {
  delta: Delta | null;
  /** Whether a rise is good news (sales) or bad news (returns). */
  upIsGood?: boolean;
  comparedTo?: string;
}

/** A signed change with an arrow, so direction never relies on colour alone. */
export const DeltaText: React.FC<DeltaTextProps> = ({ delta, upIsGood = true, comparedTo }) => {
  if (!delta) return <span className="text-[11px] text-slate-400">No comparison</span>;
  const good = delta.trend === 'flat' ? null : (delta.trend === 'up') === upIsGood;
  const color = good === null ? 'text-slate-500' : good ? 'text-emerald-700' : 'text-red-700';
  const Icon = delta.trend === 'up' ? ArrowUpRight : delta.trend === 'down' ? ArrowDownRight : Minus;
  const text = delta.percent ?? delta.label;
  return (
    <span className={`inline-flex items-center gap-0.5 text-[11px] font-medium ${color}`} title={delta.label}>
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
      {comparedTo && <span className="font-normal text-slate-500 ml-1">{comparedTo}</span>}
    </span>
  );
};

export interface Column<T> {
  key: string;
  header: string;
  align?: 'left' | 'right';
  className?: string;
  render: (row: T, index: number) => React.ReactNode;
}

interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  caption: string;
  footer?: React.ReactNode;
  maxRows?: number;
}

/** Compact table for dashboard widgets. Numbers line up with tabular figures. */
export function DataTable<T>({ columns, rows, rowKey, caption, footer, maxRows }: DataTableProps<T>) {
  const shown = maxRows ? rows.slice(0, maxRows) : rows;
  return (
    <div className="overflow-x-auto -mx-4 px-4">
      <table className="w-full text-xs">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="text-[10px] uppercase tracking-wide text-slate-500 border-b border-slate-200">
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={`py-1.5 px-2 first:pl-0 last:pr-0 font-semibold whitespace-nowrap ${c.align === 'right' ? 'text-right' : 'text-left'}`}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((row, i) => (
            <tr key={rowKey(row, i)} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
              {columns.map((c) => (
                <td
                  key={c.key}
                  className={`py-1.5 px-2 first:pl-0 last:pr-0 ${c.align === 'right' ? 'text-right tabular-nums whitespace-nowrap' : 'text-left'} ${c.className ?? ''}`}
                >
                  {c.render(row, i)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer && <tfoot>{footer}</tfoot>}
      </table>
      {maxRows && rows.length > maxRows && (
        <p className="text-[11px] text-slate-500 mt-2">
          Showing {maxRows} of {rows.length}. Export the CSV for the full list.
        </p>
      )}
    </div>
  );
}

interface SegmentedProps<V extends string> {
  label: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (value: V) => void;
}

/** A small button group for switching a widget's view. */
export function Segmented<V extends string>({ label, value, options, onChange }: SegmentedProps<V>) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-md border border-slate-300 overflow-hidden">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={`px-2 py-1 text-[11px] font-medium border-l border-slate-300 first:border-l-0 ${
            o.value === value ? 'bg-slate-800 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
