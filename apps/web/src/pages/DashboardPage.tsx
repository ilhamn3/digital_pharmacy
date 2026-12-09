import React, { useMemo, useState } from 'react';
import { QueryClient, QueryClientProvider, useIsFetching, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { InventoryRiskWidget } from '../components/dashboard/InventoryRiskWidget.js';
import { MonthComparisonWidget } from '../components/dashboard/MonthComparisonWidget.js';
import { CustomerCreditWidget, SupplierDuesWidget } from '../components/dashboard/MoneyOwedWidget.js';
import { OverviewWidget } from '../components/dashboard/OverviewWidget.js';
import { SlowMoversWidget, TopProductsWidget } from '../components/dashboard/ProductWidgets.js';
import { TrendWidget } from '../components/dashboard/TrendWidget.js';
import {
  addDays,
  colomboToday,
  DateRange,
  formatDate,
  formatRange,
  monthStart,
  previousMonth,
  validateRange
} from '../utils/reportFormat.js';

type PresetId = '7d' | '30d' | '90d' | 'month' | 'last-month';

export function presetRange(id: PresetId, today: string): DateRange {
  switch (id) {
    case '7d':
      return { from: addDays(today, -6), to: today };
    case '30d':
      return { from: addDays(today, -29), to: today };
    case '90d':
      return { from: addDays(today, -89), to: today };
    case 'month':
      return { from: monthStart(today), to: today };
    case 'last-month': {
      const start = `${previousMonth(today.slice(0, 7))}-01`;
      return { from: start, to: addDays(monthStart(today), -1) };
    }
  }
}

const PRESETS: { id: PresetId; label: string }[] = [
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: '90d', label: 'Last 90 days' },
  { id: 'month', label: 'This month' },
  { id: 'last-month', label: 'Last month' }
];

interface FilterBarProps {
  today: string;
  range: DateRange;
  onChange: (range: DateRange) => void;
}

/** One row of controls above the dashboard; the range scopes the overview, trend and product widgets. */
const FilterBar: React.FC<FilterBarProps> = ({ today, range, onChange }) => {
  const [draft, setDraft] = useState<DateRange>(range);
  const error = validateRange(draft);
  const queryClient = useQueryClient();
  const fetching = useIsFetching({ queryKey: ['reports'] });

  const update = (next: DateRange) => {
    setDraft(next);
    if (!validateRange(next)) onChange(next);
  };

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Report date range">
      {PRESETS.map((p) => {
        const r = presetRange(p.id, today);
        const active = r.from === range.from && r.to === range.to;
        return (
          <button
            key={p.id}
            type="button"
            aria-pressed={active}
            onClick={() => update(r)}
            className={`px-2.5 py-1 rounded-md text-xs font-medium border ${
              active ? 'bg-slate-800 border-slate-800 text-white' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}
          >
            {p.label}
          </button>
        );
      })}
      <div className="flex items-center gap-1.5 ml-1 text-xs text-slate-600">
        <label htmlFor="range-from">From</label>
        <input
          id="range-from"
          type="date"
          value={draft.from}
          max={today}
          onChange={(e) => update({ ...draft, from: e.target.value })}
          aria-invalid={!!error}
          className="px-1.5 py-1 border border-slate-300 rounded-md text-xs"
        />
        <label htmlFor="range-to">to</label>
        <input
          id="range-to"
          type="date"
          value={draft.to}
          max={today}
          onChange={(e) => update({ ...draft, to: e.target.value })}
          aria-invalid={!!error}
          className="px-1.5 py-1 border border-slate-300 rounded-md text-xs"
        />
      </div>
      {error && (
        <span role="alert" className="text-xs text-red-600">
          {error}
        </span>
      )}
      <button
        type="button"
        onClick={() => queryClient.invalidateQueries({ queryKey: ['reports'] })}
        className="ml-auto inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${fetching ? 'animate-spin' : ''}`} aria-hidden="true" />
        Refresh
      </button>
    </div>
  );
};

export const DashboardContent: React.FC<{ today?: string }> = ({ today: todayProp }) => {
  const today = useMemo(() => todayProp ?? colomboToday(), [todayProp]);
  const [range, setRange] = useState<DateRange>(() => presetRange('30d', today));

  return (
    <div className="p-4 space-y-4 max-w-[1600px] mx-auto">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <p className="text-xs text-slate-500">
            Business date {formatDate(today)} (Colombo). Selected range: {formatRange(range)}.
          </p>
        </div>
      </div>
      <FilterBar today={today} range={range} onChange={setRange} />

      <OverviewWidget today={today} monthStart={monthStart(today)} customRange={range} />

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <TrendWidget range={range} className="xl:col-span-2" />
        <MonthComparisonWidget currentMonth={today.slice(0, 7)} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <TopProductsWidget range={range} by="quantity" />
        <TopProductsWidget range={range} by="profit" />
      </div>

      <InventoryRiskWidget />
      <SlowMoversWidget />
      <CustomerCreditWidget />
      <SupplierDuesWidget />
    </div>
  );
};

export function createDashboardQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        refetchOnWindowFocus: false,
        retry: (count, err: any) => count < 1 && !(err?.status >= 400 && err?.status < 500)
      }
    }
  });
}

/** Owner and pharmacist dashboard (route `/dashboard`). The API enforces the same roles. */
export const DashboardPage: React.FC = () => {
  const [client] = useState(createDashboardQueryClient);
  return (
    <QueryClientProvider client={client}>
      <DashboardContent />
    </QueryClientProvider>
  );
};
