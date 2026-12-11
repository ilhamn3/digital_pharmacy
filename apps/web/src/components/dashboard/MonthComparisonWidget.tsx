import React, { useState } from 'react';
import Decimal from 'decimal.js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { formatMoney } from '../../utils/cartMath.js';
import { computeDelta, formatCount, formatMonth, formatPercent } from '../../utils/reportFormat.js';
import { MonthComparison, reportsApi } from '../../utils/reportsApi.js';
import { CsvButton, DeltaText, SkeletonRows, Widget, WidgetState } from './WidgetParts.js';

type Kind = 'money' | 'count' | 'points';

interface Metric {
  label: string;
  kind: Kind;
  upIsGood: boolean;
  pick: (m: MonthComparison) => { current: string | number | null; previous: string | number | null };
}

const METRICS: Metric[] = [
  { label: 'Net sales', kind: 'money', upIsGood: true, pick: (m) => m.netSales },
  { label: 'Gross profit', kind: 'money', upIsGood: true, pick: (m) => m.grossProfit },
  { label: 'Margin', kind: 'points', upIsGood: true, pick: (m) => m.marginPercent },
  { label: 'Bills', kind: 'count', upIsGood: true, pick: (m) => m.billCount },
  { label: 'Average bill', kind: 'money', upIsGood: true, pick: (m) => m.averageBill },
  { label: 'Returns', kind: 'money', upIsGood: false, pick: (m) => m.returns },
  { label: 'Tax collected', kind: 'money', upIsGood: true, pick: (m) => m.taxCollected }
];

function show(value: string | number | null, kind: Kind): string {
  if (value === null) return '—';
  if (kind === 'money') return formatMoney(value);
  if (kind === 'points') return formatPercent(value);
  return formatCount(Number(value));
}

const money = (v: Decimal) => formatMoney(v);

export const MonthComparisonWidget: React.FC<{ currentMonth: string; className?: string }> = ({ currentMonth, className }) => {
  const [month, setMonth] = useState(currentMonth);
  const query = useQuery({
    queryKey: ['reports', 'compare', month],
    queryFn: () => reportsApi.compare(month),
    placeholderData: keepPreviousData
  });
  const data = query.data;
  const isEmpty = !!data && data.current.billCount === 0 && data.previous.billCount === 0 && new Decimal(data.netSales.current).isZero() && new Decimal(data.netSales.previous).isZero();

  return (
    <Widget
      title="Month comparison"
      subtitle={data ? `${formatMonth(data.month, true)} against ${formatMonth(data.previousMonth, true)}` : 'This month against last month'}
      className={className}
      data-testid="month-comparison-widget"
      actions={
        <>
          <label className="sr-only" htmlFor="compare-month">
            Month
          </label>
          <input
            id="compare-month"
            type="month"
            value={month}
            max={currentMonth}
            min="2000-01"
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            className="px-1.5 py-0.5 border border-slate-300 rounded-md text-[11px] text-slate-700"
          />
          <CsvButton report="compare" params={{ month }} label="month comparison" disabled={!data} />
        </>
      }
    >
      <WidgetState query={query} isEmpty={isEmpty} emptyMessage="No sales in either month." skeleton={<SkeletonRows rows={7} />}>
        {() =>
          data && (
            <div className={query.isPlaceholderData ? 'opacity-60' : ''}>
              {data.isCurrentMonth && (
                <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 mb-2">
                  {formatMonth(data.month, true)} is still in progress, so it is compared with all of {formatMonth(data.previousMonth, true)}.
                </p>
              )}
              <table className="w-full text-xs">
                <caption className="sr-only">Month comparison</caption>
                <thead>
                  <tr className="text-[10px] uppercase tracking-wide text-slate-500 border-b border-slate-200">
                    <th scope="col" className="py-1.5 text-left font-semibold">Metric</th>
                    <th scope="col" className="py-1.5 px-2 text-right font-semibold">{formatMonth(data.month)}</th>
                    <th scope="col" className="py-1.5 pl-2 text-right font-semibold">{formatMonth(data.previousMonth)}</th>
                  </tr>
                </thead>
                <tbody>
                  {METRICS.map((metric) => {
                    const { current, previous } = metric.pick(data);
                    return (
                      <tr key={metric.label} className="border-b border-slate-100 last:border-0 align-top">
                        <th scope="row" className="py-1.5 text-left font-normal text-slate-600">{metric.label}</th>
                        <td className="py-1.5 px-2 text-right">
                          <div className="font-semibold text-slate-800 tabular-nums whitespace-nowrap">{show(current, metric.kind)}</div>
                          <DeltaText delta={computeDelta(current, previous, metric.kind, money)} upIsGood={metric.upIsGood} />
                        </td>
                        <td className="py-1.5 pl-2 text-right text-slate-500 tabular-nums whitespace-nowrap">{show(previous, metric.kind)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        }
      </WidgetState>
    </Widget>
  );
};
