import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { formatMoney } from '../../utils/cartMath.js';
import { formatCount, formatDate } from '../../utils/reportFormat.js';
import { Ageing, AGEING_BUCKETS, AGEING_LABELS, CustomerCredit, reportsApi, SupplierDue } from '../../utils/reportsApi.js';
import { Column, CsvButton, DataTable, SkeletonRows, Widget, WidgetState } from './WidgetParts.js';

function ageingColumns<T extends { ageing: Ageing }>(): Column<T>[] {
  return AGEING_BUCKETS.map((b) => ({
    key: `age_${b}`,
    header: AGEING_LABELS[b],
    align: 'right' as const,
    render: (row: T) => <span className={row.ageing[b] === '0.00' ? 'text-slate-300' : ''}>{formatMoney(row.ageing[b])}</span>
  }));
}

const FooterRow: React.FC<{ label: string; cells: React.ReactNode[] }> = ({ label, cells }) => (
  <tr className="border-t border-slate-300 font-semibold text-slate-800">
    <td className="py-1.5 pr-2">{label}</td>
    {cells.map((c, i) => (
      <td key={i} className="py-1.5 px-2 last:pr-0 text-right tabular-nums whitespace-nowrap">
        {c}
      </td>
    ))}
  </tr>
);

const daysText = (days: number | null) => (days === null ? '—' : `${formatCount(days)} days`);

export const CustomerCreditWidget: React.FC = () => {
  const query = useQuery({ queryKey: ['reports', 'credit-outstanding'], queryFn: reportsApi.creditOutstanding });
  const data = query.data;

  const columns: Column<CustomerCredit>[] = [
    {
      key: 'name',
      header: 'Customer',
      render: (c) => (
        <span className="inline-flex items-center gap-1.5">
          <span className="font-medium text-slate-800 truncate max-w-[12rem]" title={c.name}>
            {c.name}
          </span>
          {c.overLimit && (
            <span className="px-1.5 py-0.5 rounded border border-red-200 bg-red-50 text-red-700 text-[10px] font-semibold whitespace-nowrap">
              Over limit
            </span>
          )}
        </span>
      )
    },
    { key: 'balance', header: 'Balance', align: 'right', render: (c) => <span className="font-semibold">{formatMoney(c.balance)}</span> },
    { key: 'limit', header: 'Credit limit', align: 'right', render: (c) => formatMoney(c.creditLimit) },
    ...ageingColumns<CustomerCredit>(),
    { key: 'oldest', header: 'Oldest unpaid', align: 'right', render: (c) => daysText(c.daysOutstanding) },
    { key: 'lastPayment', header: 'Last payment', align: 'right', render: (c) => formatDate(c.lastPaymentDate) }
  ];

  return (
    <Widget
      title="Customer credit"
      subtitle={
        data
          ? `${formatCount(data.totals.customerCount)} customers owe ${formatMoney(data.totals.balance)} · ${formatCount(data.totals.overLimitCount)} over their limit · as of ${formatDate(data.asOf)}`
          : 'What customers owe, by age of the oldest unpaid bill'
      }
      data-testid="customer-credit-widget"
      actions={<CsvButton report="credit-outstanding" label="customer credit" disabled={!data} />}
    >
      <WidgetState query={query} isEmpty={!!data && data.customers.length === 0} emptyMessage="No customer owes anything." skeleton={<SkeletonRows rows={5} />}>
        {() =>
          data && (
            <DataTable
              caption="Customer credit outstanding with ageing"
              columns={columns}
              rows={data.customers}
              rowKey={(c) => c.customerId}
              maxRows={10}
              footer={
                <FooterRow
                  label="Total"
                  cells={[formatMoney(data.totals.balance), '', ...AGEING_BUCKETS.map((b) => formatMoney(data.totals.ageing[b])), '', '']}
                />
              }
            />
          )
        }
      </WidgetState>
    </Widget>
  );
};

export const SupplierDuesWidget: React.FC = () => {
  const query = useQuery({ queryKey: ['reports', 'supplier-dues'], queryFn: reportsApi.supplierDues });
  const data = query.data;

  const columns: Column<SupplierDue>[] = [
    {
      key: 'name',
      header: 'Supplier',
      render: (s) => (
        <span className="font-medium text-slate-800 truncate block max-w-[14rem]" title={s.name}>
          {s.name}
        </span>
      )
    },
    { key: 'due', header: 'Outstanding', align: 'right', render: (s) => <span className="font-semibold">{formatMoney(s.outstandingBalance)}</span> },
    {
      key: 'overdue',
      header: 'Overdue',
      align: 'right',
      render: (s) => (
        <span className={Number(s.overdueAmount ?? 0) > 0 ? 'font-semibold text-red-700' : ''}>{formatMoney(s.overdueAmount)}</span>
      )
    },
    { key: 'due7', header: 'Due in 7 days', align: 'right', render: (s) => formatMoney(s.dueIn7DaysAmount) },
    ...ageingColumns<SupplierDue>(),
    { key: 'oldest', header: 'Oldest unpaid', align: 'right', render: (s) => daysText(s.daysOutstanding) },
    { key: 'lastPayment', header: 'Last paid', align: 'right', render: (s) => formatDate(s.lastPaymentDate) },
    { key: 'lastPurchase', header: 'Last purchase', align: 'right', render: (s) => formatDate(s.lastPurchaseDate) }
  ];

  return (
    <Widget
      title="Supplier dues"
      subtitle={
        data
          ? `${formatMoney(data.totals.outstandingBalance)} owed to ${formatCount(data.totals.supplierCount)} suppliers · as of ${formatDate(data.asOf)}`
          : 'What the pharmacy owes suppliers'
      }
      data-testid="supplier-dues-widget"
      actions={<CsvButton report="supplier-dues" label="supplier dues" disabled={!data} />}
    >
      <WidgetState query={query} isEmpty={!!data && data.suppliers.length === 0} emptyMessage="Nothing is owed to suppliers." skeleton={<SkeletonRows rows={5} />}>
        {() =>
          data && (
            <>
            <div className="grid grid-cols-2 gap-2 mb-3" data-testid="supplier-due-cards">
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                <div className="text-[11px] font-semibold text-red-700">Overdue</div>
                <div className="text-sm font-bold text-red-800" data-testid="supplier-overdue-total">
                  {formatMoney(data.totals.overdueAmount)}
                </div>
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
                <div className="text-[11px] font-semibold text-amber-700">Due in next 7 days</div>
                <div className="text-sm font-bold text-amber-800" data-testid="supplier-due7-total">
                  {formatMoney(data.totals.dueIn7DaysAmount)}
                </div>
              </div>
            </div>
            <DataTable
              caption="Supplier dues with ageing"
              columns={columns}
              rows={data.suppliers}
              rowKey={(s) => s.supplierId}
              maxRows={10}
              footer={
                <FooterRow
                  label="Total"
                  cells={[
                    formatMoney(data.totals.outstandingBalance),
                    formatMoney(data.totals.overdueAmount),
                    formatMoney(data.totals.dueIn7DaysAmount),
                    ...AGEING_BUCKETS.map((b) => formatMoney(data.totals.ageing[b])),
                    '',
                    '',
                    ''
                  ]}
                />
              }
            />
            </>
          )
        }
      </WidgetState>
    </Widget>
  );
};
