import React from 'react';
import Decimal from 'decimal.js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { formatMoney } from '../../utils/cartMath.js';
import { comparisonRange, computeDelta, DateRange, formatCount, formatPercent, formatRange } from '../../utils/reportFormat.js';
import { reportsApi, SalesSummary } from '../../utils/reportsApi.js';
import { CsvButton, DeltaText, EmptyState, ErrorState, reportErrorMessage, SkeletonRows } from './WidgetParts.js';

const money = (v: Decimal) => formatMoney(v);

export function useSummary(range: DateRange) {
  return useQuery({
    queryKey: ['reports', 'summary', range.from, range.to],
    queryFn: () => reportsApi.summary(range),
    placeholderData: keepPreviousData
  });
}

export function isEmptySummary(s: SalesSummary): boolean {
  return s.billCount === 0 && new Decimal(s.netSales).isZero() && new Decimal(s.returns).isZero();
}

interface MetricRowProps {
  label: string;
  value: string;
  delta: ReturnType<typeof computeDelta>;
}

const MetricRow: React.FC<MetricRowProps> = ({ label, value, delta }) => (
  <div className="flex items-baseline justify-between gap-2 py-1.5 border-t border-slate-100">
    <dt className="text-[11px] text-slate-500">{label}</dt>
    <dd className="text-right">
      <div className="text-xs font-semibold text-slate-800 tabular-nums">{value}</div>
      <DeltaText delta={delta} />
    </dd>
  </div>
);

interface PeriodCardProps {
  title: string;
  range: DateRange;
  comparedLabel: string;
}

/** KPI tiles for one period, each with its change against the comparison period. */
export const PeriodCard: React.FC<PeriodCardProps> = ({ title, range, comparedLabel }) => {
  const previousRange = comparisonRange(range);
  const current = useSummary(range);
  const previous = useSummary(previousRange);

  const isLoading = current.isPending || previous.isPending;
  const error = current.error ?? previous.error;
  const cur = current.data;
  const prev = previous.data;
  const refetching = current.isPlaceholderData || previous.isPlaceholderData;

  return (
    <section
      aria-label={`${title} overview`}
      className="bg-white border border-slate-200 rounded-xl shadow-sm p-4 flex flex-col min-w-0"
    >
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
          <p className="text-[11px] text-slate-500">{formatRange(range)}</p>
        </div>
        <CsvButton report="summary" params={{ ...range }} label={`${title} summary`} disabled={!cur} />
      </header>

      {isLoading ? (
        <SkeletonRows rows={5} className="mt-3" />
      ) : error ? (
        <ErrorState
          message={reportErrorMessage(error)}
          onRetry={() => {
            current.refetch();
            previous.refetch();
          }}
        />
      ) : cur && prev ? (
        <div className={refetching ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
          <div className="mt-3 mb-2">
            <div className="text-[11px] text-slate-500">Net sales</div>
            <div className="text-xl font-semibold text-slate-900">{formatMoney(cur.netSales)}</div>
            <DeltaText delta={computeDelta(cur.netSales, prev.netSales, 'money', money)} comparedTo={comparedLabel} />
          </div>
          {isEmptySummary(cur) ? (
            <EmptyState message={`No sales recorded for ${formatRange(range)}.`} />
          ) : (
            <dl>
              <MetricRow
                label="Gross profit"
                value={formatMoney(cur.grossProfit)}
                delta={computeDelta(cur.grossProfit, prev.grossProfit, 'money', money)}
              />
              <MetricRow
                label="Margin"
                value={formatPercent(cur.marginPercent)}
                delta={computeDelta(cur.marginPercent, prev.marginPercent, 'points', money)}
              />
              <MetricRow label="Bills" value={formatCount(cur.billCount)} delta={computeDelta(cur.billCount, prev.billCount, 'count', money)} />
              <MetricRow
                label="Average bill"
                value={cur.averageBill === null ? '—' : formatMoney(cur.averageBill)}
                delta={computeDelta(cur.averageBill, prev.averageBill, 'money', money)}
              />
            </dl>
          )}
        </div>
      ) : null}
    </section>
  );
};

function comparedLabelFor(range: DateRange): string {
  const prev = comparisonRange(range);
  if (range.from === range.to) return 'vs previous day';
  return `vs ${formatRange(prev)}`;
}

interface OverviewWidgetProps {
  today: string;
  monthStart: string;
  customRange: DateRange;
}

export const OverviewWidget: React.FC<OverviewWidgetProps> = ({ today, monthStart, customRange }) => {
  const todayRange = { from: today, to: today };
  const monthRange = { from: monthStart, to: today };
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4" data-testid="overview-widget">
      <PeriodCard title="Today" range={todayRange} comparedLabel={comparedLabelFor(todayRange)} />
      <PeriodCard title="This month" range={monthRange} comparedLabel={comparedLabelFor(monthRange)} />
      <PeriodCard title="Selected range" range={customRange} comparedLabel={comparedLabelFor(customRange)} />
    </div>
  );
};
