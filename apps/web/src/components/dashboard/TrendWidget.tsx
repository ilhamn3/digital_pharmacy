import React, { useState } from 'react';
import Decimal from 'decimal.js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { formatMoney } from '../../utils/cartMath.js';
import { DateRange, dayCount, formatCount, formatPercent, formatRange } from '../../utils/reportFormat.js';
import { Granularity, reportsApi, SalesTrendPoint } from '../../utils/reportsApi.js';
import { periodLabel, TrendChart } from './TrendChart.js';
import { Column, CsvButton, DataTable, Segmented, SkeletonRows, Widget, WidgetState } from './WidgetParts.js';

/** Days for short ranges, weeks up to about four months, months beyond that. */
export function defaultGranularity(range: DateRange): Granularity {
  const days = dayCount(range.from, range.to);
  if (days <= 45) return 'day';
  if (days <= 120) return 'week';
  return 'month';
}

function isEmptyTrend(points: SalesTrendPoint[]): boolean {
  return points.every((p) => p.billCount === 0 && new Decimal(p.netSales).isZero() && new Decimal(p.returns).isZero());
}

export const TrendWidget: React.FC<{ range: DateRange; className?: string }> = ({ range, className }) => {
  const [chosen, setChosen] = useState<Granularity | null>(null);
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const granularity = chosen ?? defaultGranularity(range);

  const query = useQuery({
    queryKey: ['reports', 'sales-trend', range.from, range.to, granularity],
    queryFn: () => reportsApi.salesTrend(range, granularity),
    placeholderData: keepPreviousData
  });

  const points = query.data?.points ?? [];
  const shownGranularity = query.data?.granularity ?? granularity;

  const columns: Column<SalesTrendPoint>[] = [
    { key: 'period', header: 'Period', render: (p) => periodLabel(p, shownGranularity) },
    { key: 'net', header: 'Net sales', align: 'right', render: (p) => formatMoney(p.netSales) },
    { key: 'profit', header: 'Gross profit', align: 'right', render: (p) => formatMoney(p.grossProfit) },
    { key: 'margin', header: 'Margin', align: 'right', render: (p) => formatPercent(p.marginPercent) },
    { key: 'bills', header: 'Bills', align: 'right', render: (p) => formatCount(p.billCount) }
  ];

  return (
    <Widget
      title="Sales and profit trend"
      subtitle={`Net sales and gross profit by ${granularity}, ${formatRange(range)}`}
      className={className}
      data-testid="trend-widget"
      actions={
        <>
          <Segmented
            label="Group by"
            value={granularity}
            onChange={setChosen}
            options={[
              { value: 'day', label: 'Day' },
              { value: 'week', label: 'Week' },
              { value: 'month', label: 'Month' }
            ]}
          />
          <Segmented
            label="View"
            value={view}
            onChange={setView}
            options={[
              { value: 'chart', label: 'Chart' },
              { value: 'table', label: 'Table' }
            ]}
          />
          <CsvButton report="sales-trend" params={{ ...range, granularity }} label="sales trend" disabled={!query.data} />
        </>
      }
    >
      <WidgetState
        query={query}
        isEmpty={isEmptyTrend(points)}
        emptyMessage={`No sales recorded for ${formatRange(range)}.`}
        skeleton={<SkeletonRows rows={8} />}
      >
        {() => (
          <div className={query.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
            {view === 'chart' ? (
              <TrendChart points={points} granularity={shownGranularity} />
            ) : (
              <div className="max-h-[330px] overflow-y-auto">
                <DataTable
                  caption="Net sales and gross profit by period"
                  columns={columns}
                  rows={points}
                  rowKey={(p) => p.periodStart}
                />
              </div>
            )}
          </div>
        )}
      </WidgetState>
    </Widget>
  );
};
