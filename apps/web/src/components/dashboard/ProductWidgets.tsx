import React, { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { formatMoney } from '../../utils/cartMath.js';
import { DateRange, formatDate, formatPercent, formatQuantity, formatRange } from '../../utils/reportFormat.js';
import { ProductPerformance, reportsApi, SlowMover, TopProductsBy } from '../../utils/reportsApi.js';
import { Column, CsvButton, DataTable, Segmented, Widget, WidgetState } from './WidgetParts.js';

const ProductName: React.FC<{ name: string; detail?: string | null }> = ({ name, detail }) => (
  <div className="min-w-0">
    <div className="font-medium text-slate-800 truncate max-w-[11rem]" title={name}>
      {name}
    </div>
    {detail && <div className="text-[10px] text-slate-500 truncate max-w-[11rem]">{detail}</div>}
  </div>
);

interface TopProductsWidgetProps {
  range: DateRange;
  by: TopProductsBy;
}

export const TopProductsWidget: React.FC<TopProductsWidgetProps> = ({ range, by }) => {
  const query = useQuery({
    queryKey: ['reports', 'top-products', by, range.from, range.to],
    queryFn: () => reportsApi.topProducts(range, by, 10),
    placeholderData: keepPreviousData
  });
  const products = query.data?.products ?? [];
  const title = by === 'quantity' ? 'Top 10 by quantity' : 'Top 10 by profit';

  const columns: Column<ProductPerformance>[] = [
    { key: 'rank', header: '#', render: (_p, i) => <span className="text-slate-400 tabular-nums">{i + 1}</span> },
    { key: 'name', header: 'Product', render: (p) => <ProductName name={p.name} detail={p.genericName ?? p.category} /> },
    { key: 'qty', header: 'Net qty', align: 'right', render: (p) => formatQuantity(p.netQuantity) },
    { key: 'net', header: 'Net sales', align: 'right', render: (p) => formatMoney(p.netSales) },
    { key: 'profit', header: 'Profit', align: 'right', render: (p) => formatMoney(p.grossProfit) },
    { key: 'margin', header: 'Margin', align: 'right', render: (p) => formatPercent(p.marginPercent) }
  ];

  return (
    <Widget
      title={title}
      subtitle={formatRange(range)}
      data-testid={`top-products-${by}`}
      actions={<CsvButton report="top-products" params={{ ...range, by, limit: 10 }} label={title.toLowerCase()} disabled={!query.data} />}
    >
      <WidgetState query={query} isEmpty={products.length === 0} emptyMessage={`No products sold in ${formatRange(range)}.`}>
        {() => (
          <div className={query.isPlaceholderData ? 'opacity-60' : ''}>
            <DataTable caption={title} columns={columns} rows={products} rowKey={(p) => p.productId} />
          </div>
        )}
      </WidgetState>
    </Widget>
  );
};

const WINDOWS = [30, 90, 180] as const;
type SlowWindow = (typeof WINDOWS)[number];

export const SlowMoversWidget: React.FC = () => {
  const [days, setDays] = useState<SlowWindow>(90);
  const query = useQuery({
    queryKey: ['reports', 'slow-movers', days],
    queryFn: () => reportsApi.slowMovers(days),
    placeholderData: keepPreviousData
  });
  const data = query.data;

  const columns: Column<SlowMover>[] = [
    { key: 'name', header: 'Product', render: (p) => <ProductName name={p.name} detail={p.genericName ?? p.category} /> },
    { key: 'category', header: 'Category', render: (p) => <span className="text-slate-600">{p.category}</span> },
    {
      key: 'status',
      header: 'Status',
      render: (p) =>
        p.status === 'dead' ? (
          <span className="inline-block px-1.5 py-0.5 rounded border border-red-200 bg-red-50 text-red-700 text-[10px] font-semibold">
            No sales
          </span>
        ) : (
          <span className="inline-block px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-800 text-[10px] font-semibold">
            Slow
          </span>
        )
    },
    { key: 'stock', header: 'On hand', align: 'right', render: (p) => formatQuantity(p.stockOnHand) },
    { key: 'value', header: 'Value at cost', align: 'right', render: (p) => formatMoney(p.stockValueAtCost) },
    { key: 'sold', header: `Sold (${days}d)`, align: 'right', render: (p) => formatQuantity(p.quantitySoldInWindow) },
    {
      key: 'cover',
      header: 'Cover',
      align: 'right',
      render: (p) => (p.stockCoverDays === null ? '—' : `${formatQuantity(p.stockCoverDays)} days`)
    },
    { key: 'last', header: 'Last sale', align: 'right', render: (p) => formatDate(p.lastSaleDate) }
  ];

  return (
    <Widget
      title="Slow movers"
      subtitle={
        data
          ? `Stock with no sales, or more than ${data.slowCoverDays} days of cover, based on the last ${data.days} days. As of ${formatDate(data.asOf)}.`
          : 'Stock that is not selling'
      }
      data-testid="slow-movers-widget"
      actions={
        <>
          <Segmented
            label="Sales window"
            value={String(days) as `${SlowWindow}`}
            onChange={(v) => setDays(Number(v) as SlowWindow)}
            options={WINDOWS.map((w) => ({ value: String(w) as `${SlowWindow}`, label: `${w} days` }))}
          />
          <CsvButton report="slow-movers" params={{ days }} label="slow movers" disabled={!data} />
        </>
      }
    >
      <WidgetState query={query} isEmpty={!!data && data.products.length === 0} emptyMessage="Every product in stock is selling. Nothing is slow.">
        {() =>
          data && (
            <div className={query.isPlaceholderData ? 'opacity-60' : ''}>
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-600 mb-3">
                <span>
                  <span className="font-semibold text-slate-800">{data.deadCount}</span> with no sales ·{' '}
                  <span className="tabular-nums">{formatMoney(data.deadValueAtCost)}</span> at cost
                </span>
                <span>
                  <span className="font-semibold text-slate-800">{data.slowCount}</span> slow ·{' '}
                  <span className="tabular-nums">{formatMoney(data.slowValueAtCost)}</span> at cost
                </span>
              </div>
              <DataTable caption="Slow-moving products" columns={columns} rows={data.products} rowKey={(p) => p.productId} maxRows={12} />
            </div>
          )
        }
      </WidgetState>
    </Widget>
  );
};
