import React from 'react';
import Decimal from 'decimal.js';
import { useQuery } from '@tanstack/react-query';
import { AlertOctagon, CalendarClock, PackageMinus } from 'lucide-react';
import { formatMoney } from '../../utils/cartMath.js';
import { formatCount, formatDate, formatQuantity } from '../../utils/reportFormat.js';
import { InventoryRiskReport, LowStockProduct, reportsApi, RiskBatch, StockBucket } from '../../utils/reportsApi.js';
import { Column, CsvButton, DataTable, SkeletonRows, Widget, WidgetState } from './WidgetParts.js';

type Tone = 'amber' | 'red' | 'slate';

const TONES: Record<Tone, string> = {
  amber: 'border-amber-200 bg-amber-50/60 text-amber-700',
  red: 'border-red-200 bg-red-50/60 text-red-700',
  slate: 'border-slate-200 bg-slate-50 text-slate-500'
};

interface RiskTileProps {
  label: string;
  value: string;
  detail: string;
  tone: Tone;
  icon: React.ElementType;
}

const RiskTile: React.FC<RiskTileProps> = ({ label, value, detail, tone, icon: Icon }) => (
  <div className={`rounded-lg border p-3 min-w-0 ${TONES[tone]}`}>
    <div className="flex items-center gap-1.5 text-[11px] font-medium">
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </div>
    <div className="text-base font-semibold text-slate-900 mt-1">{value}</div>
    <div className="text-[11px] text-slate-500">{detail}</div>
  </div>
);

function batches(bucket: StockBucket): string {
  return `${formatCount(bucket.batchCount)} ${bucket.batchCount === 1 ? 'batch' : 'batches'} · ${formatQuantity(bucket.quantity)} units`;
}

function hasNoRisk(r: InventoryRiskReport): boolean {
  return (
    r.cumulative.within90.batchCount === 0 &&
    r.expired.batchCount === 0 &&
    r.lowStock.productCount === 0 &&
    new Decimal(r.expired.valueAtCost).isZero()
  );
}

const batchColumns: Column<RiskBatch>[] = [
  {
    key: 'product',
    header: 'Product',
    render: (b) => (
      <span className="font-medium text-slate-800 truncate block max-w-[12rem]" title={b.productName}>
        {b.productName}
      </span>
    )
  },
  { key: 'batch', header: 'Batch', render: (b) => <span className="font-mono text-[11px] text-slate-600 whitespace-nowrap">{b.batchNo}</span> },
  { key: 'expiry', header: 'Expiry', align: 'right', render: (b) => formatDate(b.expiryDate) },
  { key: 'days', header: 'Days left', align: 'right', render: (b) => formatCount(b.daysToExpiry) },
  { key: 'qty', header: 'Qty', align: 'right', render: (b) => formatQuantity(b.quantity) },
  { key: 'value', header: 'Value at cost', align: 'right', render: (b) => formatMoney(b.valueAtCost) }
];

const lowStockColumns: Column<LowStockProduct>[] = [
  {
    key: 'product',
    header: 'Product',
    render: (p) => (
      <span className="font-medium text-slate-800 truncate block max-w-[12rem]" title={p.name}>
        {p.name}
      </span>
    )
  },
  {
    key: 'stock',
    header: 'On hand',
    align: 'right',
    render: (p) =>
      new Decimal(p.stockOnHand).isZero() ? <span className="font-semibold text-red-700">Out of stock</span> : formatQuantity(p.stockOnHand)
  },
  { key: 'reorder', header: 'Reorder at', align: 'right', render: (p) => formatQuantity(p.reorderLevel) },
  { key: 'value', header: 'Value at cost', align: 'right', render: (p) => formatMoney(p.valueAtCost) }
];

export const InventoryRiskWidget: React.FC = () => {
  const query = useQuery({ queryKey: ['reports', 'inventory-risk'], queryFn: reportsApi.inventoryRisk });
  const data = query.data;

  return (
    <Widget
      title="Inventory risk"
      subtitle={data ? `Value at cost, as of ${formatDate(data.asOf)}` : 'Expiring, expired and low stock'}
      data-testid="inventory-risk-widget"
      actions={<CsvButton report="inventory-risk" label="inventory risk" disabled={!data} />}
    >
      <WidgetState
        query={query}
        isEmpty={!!data && hasNoRisk(data)}
        emptyMessage="No stock is expiring in the next 90 days, nothing has expired and nothing is below its reorder level."
        skeleton={<SkeletonRows rows={6} />}
      >
        {() =>
          data && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                <RiskTile label="Expiring in 0–30 days" value={formatMoney(data.expiring.days0to30.valueAtCost)} detail={batches(data.expiring.days0to30)} tone="amber" icon={CalendarClock} />
                <RiskTile label="Expiring in 31–60 days" value={formatMoney(data.expiring.days31to60.valueAtCost)} detail={batches(data.expiring.days31to60)} tone="slate" icon={CalendarClock} />
                <RiskTile label="Expiring in 61–90 days" value={formatMoney(data.expiring.days61to90.valueAtCost)} detail={batches(data.expiring.days61to90)} tone="slate" icon={CalendarClock} />
                <RiskTile label="Expired, still on shelf" value={formatMoney(data.expired.valueAtCost)} detail={batches(data.expired)} tone="red" icon={AlertOctagon} />
                <RiskTile
                  label="Low stock"
                  value={`${formatCount(data.lowStock.productCount)} ${data.lowStock.productCount === 1 ? 'product' : 'products'}`}
                  detail={`${formatCount(data.lowStock.outOfStockCount)} out of stock · ${formatMoney(data.lowStock.valueAtCost)}`}
                  tone="amber"
                  icon={PackageMinus}
                />
              </div>
              <p className="text-[11px] text-slate-500">
                Within 90 days in total: {formatMoney(data.cumulative.within90.valueAtCost)} across {batches(data.cumulative.within90)}.
              </p>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div>
                  <h3 className="text-xs font-semibold text-slate-700 mb-1.5">Expiring soonest</h3>
                  {data.expiringBatches.length === 0 ? (
                    <p className="text-xs text-slate-500">Nothing expires in the next 90 days.</p>
                  ) : (
                    <DataTable caption="Batches expiring soonest" columns={batchColumns} rows={data.expiringBatches} rowKey={(b) => b.batchId} maxRows={8} />
                  )}
                </div>
                <div>
                  <h3 className="text-xs font-semibold text-slate-700 mb-1.5">Below reorder level</h3>
                  {data.lowStock.products.length === 0 ? (
                    <p className="text-xs text-slate-500">Every product is above its reorder level.</p>
                  ) : (
                    <DataTable caption="Products below reorder level" columns={lowStockColumns} rows={data.lowStock.products} rowKey={(p) => p.productId} maxRows={8} />
                  )}
                </div>
              </div>
            </div>
          )
        }
      </WidgetState>
    </Widget>
  );
};
