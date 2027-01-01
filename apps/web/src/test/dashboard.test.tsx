import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { AppShell } from '../components/AppShell.js';
import { DashboardContent, createDashboardQueryClient, presetRange } from '../pages/DashboardPage.js';
import { defaultGranularity } from '../components/dashboard/TrendWidget.js';
import { niceTicks } from '../components/dashboard/TrendChart.js';
import * as AuthContextModule from '../context/AuthContext.js';
import { api, ApiError } from '../utils/api.js';
import { UserRole } from '../types/auth.js';
import {
  colomboToday,
  comparisonRange,
  computeDelta,
  formatCompactMoney,
  formatDate,
  formatRange,
  validateRange
} from '../utils/reportFormat.js';
import { buildQuery, downloadReportCsv } from '../utils/reportsApi.js';
import { formatMoney } from '../utils/cartMath.js';
import Decimal from 'decimal.js';

vi.mock('../utils/api.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/api.js')>('../utils/api.js');
  return {
    ...actual,
    api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
    getAccessToken: vi.fn(() => 'mock-token'),
    refreshAccessToken: vi.fn(async () => 'fresh-token')
  };
});

const TODAY = '2026-12-07';

const summary = (from: string, to: string, over: Partial<Record<string, unknown>> = {}) => ({
  period: { from, to },
  grossSales: '1100.00',
  returns: '100.00',
  netSales: '1000.00',
  cogs: '600.00',
  cogsBeforeReturns: '650.00',
  returnedCogs: '50.00',
  grossProfit: '400.00',
  marginPercent: '40.00',
  billCount: 10,
  averageBill: '100.00',
  taxCollected: '0.00',
  ...over
});

const emptyBucket = { batchCount: 0, quantity: '0', valueAtCost: '0.00' };
const ageing = { '0_30': '0.00', '31_60': '0.00', '61_90': '0.00', over_90: '0.00' };

function fixtures(overrides: Record<string, unknown> = {}) {
  return (endpoint: string) => {
    const url = new URL(endpoint, 'http://x');
    const name = url.pathname.replace('/reports/', '');
    const q = Object.fromEntries(url.searchParams);
    if (name in overrides) {
      const value = overrides[name];
      return typeof value === 'function' ? (value as (q: Record<string, string>) => unknown)(q) : value;
    }
    switch (name) {
      case 'summary':
        return q.from === q.to && q.from === TODAY
          ? summary(q.from, q.to, { netSales: '1234.50', grossProfit: '500.00', billCount: 12 })
          : summary(q.from, q.to);
      case 'sales-trend':
        return {
          period: { from: q.from, to: q.to },
          granularity: q.granularity,
          points: [
            { periodStart: '2026-12-05', periodEnd: '2026-12-05', grossSales: '500.00', returns: '0.00', netSales: '500.00', cogs: '300.00', grossProfit: '200.00', marginPercent: '40.00', billCount: 5, taxCollected: '0.00' },
            { periodStart: '2026-12-06', periodEnd: '2026-12-06', grossSales: '800.00', returns: '0.00', netSales: '800.00', cogs: '500.00', grossProfit: '300.00', marginPercent: '37.50', billCount: 8, taxCollected: '0.00' }
          ]
        };
      case 'top-products':
        return {
          period: { from: q.from, to: q.to },
          by: q.by,
          limit: 10,
          products: [
            {
              productId: `p-${q.by}`, name: q.by === 'quantity' ? 'Panadol 500mg' : 'Insulin Pen', genericName: 'Paracetamol', category: 'Analgesics',
              quantitySold: '120', quantityReturned: '0', netQuantity: '120', grossSales: '2400.00', returns: '0.00', netSales: '2400.00',
              cogs: '1200.00', grossProfit: '1200.00', marginPercent: '50.00', billCount: 40
            }
          ]
        };
      case 'slow-movers':
        return {
          asOf: TODAY, days: Number(q.days), slowCoverDays: 180, deadCount: 1, slowCount: 0, deadValueAtCost: '900.00', slowValueAtCost: '0.00',
          products: [
            { productId: 'dead-1', name: 'Old Syrup', genericName: null, category: 'Syrups', status: 'dead', stockOnHand: '30', stockValueAtCost: '900.00', quantitySoldInWindow: '0', stockCoverDays: null, lastSaleDate: null, daysSinceLastSale: null }
          ]
        };
      case 'inventory-risk':
        return {
          asOf: TODAY,
          expiring: { days0to30: { batchCount: 2, quantity: '40', valueAtCost: '1500.00' }, days31to60: emptyBucket, days61to90: emptyBucket },
          cumulative: { within30: { batchCount: 2, quantity: '40', valueAtCost: '1500.00' }, within60: { batchCount: 2, quantity: '40', valueAtCost: '1500.00' }, within90: { batchCount: 2, quantity: '40', valueAtCost: '1500.00' } },
          expired: { batchCount: 1, quantity: '5', valueAtCost: '250.00' },
          lowStock: { productCount: 1, outOfStockCount: 1, valueAtCost: '0.00', products: [{ productId: 'low-1', name: 'Amoxil 250', category: 'Antibiotics', stockOnHand: '0', reorderLevel: '20', valueAtCost: '0.00' }] },
          expiringBatches: [{ batchId: 'b1', batchNo: 'B-001', productId: 'x', productName: 'Cetirizine', category: 'Antihistamines', expiryDate: '2026-12-20', daysToExpiry: 13, quantity: '40', valueAtCost: '1500.00' }],
          expiredBatches: []
        };
      case 'credit-outstanding':
        return {
          asOf: TODAY,
          customers: [
            { customerId: 'c1', name: 'Kamal Perera', creditLimit: '5000.00', balance: '6000.00', overLimit: true, ageing: { ...ageing, over_90: '6000.00' }, unappliedCredit: '0.00', oldestUnpaidDate: '2026-08-01', daysOutstanding: 128, lastPaymentDate: '2026-09-01', lastPaymentAmount: '500.00' }
          ],
          totals: { customerCount: 1, overLimitCount: 1, balance: '6000.00', ageing: { ...ageing, over_90: '6000.00' }, unappliedCredit: '0.00' }
        };
      case 'supplier-dues':
        return { asOf: TODAY, suppliers: [], totals: { supplierCount: 0, outstandingBalance: '0.00', ageing, unappliedCredit: '0.00' } };
      case 'compare':
        return {
          month: q.month, previousMonth: '2026-11', period: { from: '2026-12-01', to: '2026-12-31' }, previousPeriod: { from: '2026-11-01', to: '2026-11-30' },
          isCurrentMonth: q.month === '2026-12',
          grossSales: { current: '1100.00', previous: '1000.00', change: '100.00', changePercent: '10.00' },
          returns: { current: '100.00', previous: '50.00', change: '50.00', changePercent: '100.00' },
          netSales: { current: '1000.00', previous: '950.00', change: '50.00', changePercent: '5.26' },
          cogs: { current: '600.00', previous: '600.00', change: '0.00', changePercent: '0.00' },
          grossProfit: { current: '400.00', previous: '350.00', change: '50.00', changePercent: '14.29' },
          taxCollected: { current: '0.00', previous: '0.00', change: '0.00', changePercent: null },
          billCount: { current: 10, previous: 9, change: 1, changePercent: '11.11' },
          averageBill: { current: '100.00', previous: '105.56', change: '-5.56', changePercent: '-5.27' },
          marginPercent: { current: '40.00', previous: '36.84', change: '3.16', changePercent: null },
          current: summary('2026-12-01', '2026-12-31'),
          previous: summary('2026-11-01', '2026-11-30')
        };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
}

function mockReports(overrides: Record<string, unknown> = {}) {
  const resolve = fixtures(overrides);
  vi.mocked(api.get).mockImplementation(async (endpoint: string) => {
    const result = resolve(endpoint);
    if (result instanceof Error) throw result;
    return result as any;
  });
}

function renderDashboard() {
  const client = createDashboardQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } });
  return render(
    <QueryClientProvider client={client}>
      <DashboardContent today={TODAY} />
    </QueryClientProvider>
  );
}

const mockUser = (role: UserRole) => {
  vi.spyOn(AuthContextModule, 'useAuth').mockReturnValue({
    user: { id: 'u-1', username: role, fullName: `${role} User`, role, isActive: true, mustChangePassword: false },
    isAuthenticated: true,
    isLoading: false,
    login: vi.fn(),
    logout: vi.fn(),
    checkAuth: vi.fn(),
    token: 'mock-token'
  } as any);
};

describe('report formatting helpers', () => {
  it('reads today as a Colombo business date', () => {
    // 20:00 UTC on 6 Dec is 01:30 on 7 Dec in Colombo (UTC+05:30).
    expect(colomboToday(new Date('2026-12-06T20:00:00Z'))).toBe('2026-12-07');
    expect(colomboToday(new Date('2026-12-06T18:00:00Z'))).toBe('2026-12-06');
  });

  it('picks the comparison period for a day, month to date and a custom range', () => {
    expect(comparisonRange({ from: '2026-12-07', to: '2026-12-07' })).toEqual({ from: '2026-12-06', to: '2026-12-06' });
    expect(comparisonRange({ from: '2026-12-01', to: '2026-12-07' })).toEqual({ from: '2026-11-01', to: '2026-11-07' });
    // 31 March to date is compared with February, clamped to its last day.
    expect(comparisonRange({ from: '2026-03-01', to: '2026-03-31' })).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(comparisonRange({ from: '2026-01-01', to: '2026-01-15' })).toEqual({ from: '2025-12-01', to: '2025-12-15' });
    expect(comparisonRange({ from: '2026-11-08', to: '2026-12-07' })).toEqual({ from: '2026-10-09', to: '2026-11-07' });
  });

  it('validates ranges the same way the API does', () => {
    expect(validateRange({ from: '2026-01-01', to: '2026-12-31' })).toBeNull();
    expect(validateRange({ from: '2026-12-08', to: '2026-12-07' })).toMatch(/on or before/);
    expect(validateRange({ from: '2024-01-15', to: '2026-01-14' })).toBeNull();
    expect(validateRange({ from: '2024-01-15', to: '2026-01-15' })).toMatch(/shorter than 24 months/);
    expect(validateRange({ from: '2026-02-30', to: '2026-03-01' })).toMatch(/Pick both/);
  });

  it('formats dates, ranges, axis money and changes', () => {
    expect(formatDate('2026-12-07')).toBe('7 Dec 2026');
    expect(formatDate(null)).toBe('—');
    expect(formatRange({ from: '2026-12-01', to: '2026-12-07' })).toBe('1 – 7 Dec 2026');
    expect(formatRange({ from: '2026-11-08', to: '2026-12-07' })).toBe('8 Nov – 7 Dec 2026');
    expect(formatCompactMoney(0)).toBe('Rs. 0');
    expect(formatCompactMoney(2500)).toBe('Rs. 2.5K');
    expect(formatCompactMoney(120000)).toBe('Rs. 120K');
    expect(formatCompactMoney(1250000)).toBe('Rs. 1.3M');

    const money = (v: Decimal) => formatMoney(v);
    expect(computeDelta('1234.50', '1000.00', 'money', money)).toEqual({ label: '+Rs. 234.50', percent: '+23.5%', trend: 'up' });
    expect(computeDelta('900', '1000', 'money', money)).toEqual({ label: '-Rs. 100.00', percent: '-10.0%', trend: 'down' });
    expect(computeDelta(5, 0, 'count', money)).toEqual({ label: '+5', percent: null, trend: 'up' });
    expect(computeDelta('40.00', '36.84', 'points', money)).toEqual({ label: '+3.2 pts', percent: null, trend: 'up' });
    expect(computeDelta(null, '10', 'money', money)).toBeNull();
  });

  it('builds presets, granularity and axis ticks', () => {
    expect(presetRange('30d', TODAY)).toEqual({ from: '2026-11-08', to: TODAY });
    expect(presetRange('last-month', TODAY)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(presetRange('last-month', '2026-01-10')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(defaultGranularity({ from: '2026-11-08', to: TODAY })).toBe('day');
    expect(defaultGranularity({ from: '2026-09-01', to: TODAY })).toBe('week');
    expect(defaultGranularity({ from: '2026-01-01', to: TODAY })).toBe('month');
    expect(niceTicks(0, 830)).toEqual([0, 250, 500, 750, 1000]);
    expect(niceTicks(-120, 400)[0]).toBeLessThanOrEqual(-120);
    expect(buildQuery({ from: '2026-12-01', to: undefined, limit: 10 })).toBe('?from=2026-12-01&limit=10');
  });
});

describe('DashboardPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders every widget with Rs. money, Colombo dates and changes', async () => {
    mockReports();
    renderDashboard();

    const today = await screen.findByRole('region', { name: 'Today overview' });
    await within(today).findByText('Rs. 1,234.50');
    expect(within(today).getByText('7 Dec 2026')).toBeInTheDocument();
    expect(within(today).getByText('+23.5%')).toBeInTheDocument();
    expect(within(today).getByText('vs previous day')).toBeInTheDocument();

    const month = screen.getByRole('region', { name: 'This month overview' });
    expect(within(month).getByText('1 – 7 Dec 2026')).toBeInTheDocument();
    expect(await within(month).findByText('vs 1 – 7 Nov 2026')).toBeInTheDocument();

    expect(await screen.findByRole('img', { name: /Net sales and gross profit by day/ })).toBeInTheDocument();
    expect(await screen.findByText('Panadol 500mg')).toBeInTheDocument();
    expect(await screen.findByText('Insulin Pen')).toBeInTheDocument();
    expect(await screen.findByText('Old Syrup')).toBeInTheDocument();
    expect(await screen.findByText('Cetirizine')).toBeInTheDocument();
    expect(screen.getByText('Out of stock')).toBeInTheDocument();
    expect(await screen.findByText('Kamal Perera')).toBeInTheDocument();
    expect(screen.getByText('Over limit')).toBeInTheDocument();
    expect(await screen.findByText('Nothing is owed to suppliers.')).toBeInTheDocument();

    const compare = screen.getByRole('region', { name: 'Month comparison' });
    expect(await within(compare).findByText(/is still in progress/)).toBeInTheDocument();
    expect(within(compare).getByText('+5.3%')).toBeInTheDocument();

    // Requests use the default 30-day range and never send personal data.
    const calls = vi.mocked(api.get).mock.calls.map((c) => c[0] as string);
    expect(calls).toContain('/reports/sales-trend?from=2026-11-08&to=2026-12-07&granularity=day');
    expect(calls).toContain('/reports/top-products?from=2026-11-08&to=2026-12-07&by=profit&limit=10');
    expect(calls).toContain('/reports/summary?from=2026-12-06&to=2026-12-06');
  });

  it('has a CSV export button on every table and the trend chart', async () => {
    mockReports();
    renderDashboard();
    await screen.findByText('Kamal Perera');
    // By label: a role query would work out the accessible name of every button on the dashboard.
    const buttons = screen.getAllByLabelText(/as CSV$/);
    for (const b of buttons) expect(b.tagName).toBe('BUTTON');
    const names = buttons.map((b) => b.getAttribute('aria-label'));
    for (const label of [
      'sales trend', 'top 10 by quantity', 'top 10 by profit', 'slow movers', 'inventory risk',
      'customer credit', 'supplier dues', 'month comparison', 'Today summary'
    ]) {
      expect(names).toContain(`Export ${label} as CSV`);
    }
  });

  it('shows empty states when there is no data', async () => {
    mockReports({
      summary: (q: Record<string, string>) => summary(q.from, q.to, { grossSales: '0.00', returns: '0.00', netSales: '0.00', cogs: '0.00', grossProfit: '0.00', marginPercent: null, billCount: 0, averageBill: null }),
      'sales-trend': (q: Record<string, string>) => ({ period: q, granularity: 'day', points: [{ periodStart: '2026-12-07', periodEnd: '2026-12-07', grossSales: '0.00', returns: '0.00', netSales: '0.00', cogs: '0.00', grossProfit: '0.00', marginPercent: null, billCount: 0, taxCollected: '0.00' }] }),
      'top-products': (q: Record<string, string>) => ({ period: q, by: q.by, limit: 10, products: [] }),
      'credit-outstanding': { asOf: TODAY, customers: [], totals: { customerCount: 0, overLimitCount: 0, balance: '0.00', ageing, unappliedCredit: '0.00' } }
    });
    renderDashboard();
    expect(await screen.findByText('No sales recorded for 7 Dec 2026.')).toBeInTheDocument();
    expect(await screen.findAllByText('No products sold in 8 Nov – 7 Dec 2026.')).toHaveLength(2);
    expect(await screen.findByText('No customer owes anything.')).toBeInTheDocument();
    const trend = screen.getByTestId('trend-widget');
    expect(within(trend).getByText('No sales recorded for 8 Nov – 7 Dec 2026.')).toBeInTheDocument();
  });

  it('shows an error with a retry on a failed widget, and the rest still loads', async () => {
    let fail = true;
    mockReports({
      'inventory-risk': () => {
        if (fail) return new ApiError(500, 'boom', 'INTERNAL_ERROR');
        return fixtures()('/reports/inventory-risk');
      }
    });
    renderDashboard();
    const widget = await screen.findByTestId('inventory-risk-widget');
    expect(await within(widget).findByRole('alert')).toHaveTextContent('An unexpected server error occurred');
    expect(await screen.findByText('Kamal Perera')).toBeInTheDocument();

    fail = false;
    fireEvent.click(within(widget).getByRole('button', { name: /Try again/ }));
    expect(await within(widget).findByText('Cetirizine')).toBeInTheDocument();
  });

  it('changes the range from presets and blocks invalid custom ranges', async () => {
    mockReports();
    renderDashboard();
    await screen.findByText('Panadol 500mg');

    fireEvent.click(screen.getByRole('button', { name: 'Last month' }));
    await waitFor(() =>
      expect(vi.mocked(api.get).mock.calls.map((c) => c[0])).toContain('/reports/top-products?from=2026-11-01&to=2026-11-30&by=quantity&limit=10')
    );

    const callsBefore = vi.mocked(api.get).mock.calls.length;
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The start date must be on or before the end date.');
    expect(vi.mocked(api.get).mock.calls.length).toBe(callsBefore);
  });

  it('shows the hover tooltip on the trend chart and a table view', async () => {
    mockReports();
    renderDashboard();
    const chart = await screen.findByRole('img', { name: /Net sales and gross profit/ });
    fireEvent.keyDown(chart, { key: 'End' });
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('6 Dec 2026');
    expect(tooltip).toHaveTextContent('Rs. 800.00');
    expect(tooltip).toHaveTextContent('37.5%');

    const trend = screen.getByTestId('trend-widget');
    fireEvent.click(within(trend).getByRole('button', { name: 'Table' }));
    expect(within(trend).getByRole('table')).toHaveTextContent('Rs. 300.00');
  });
});

describe('CSV download', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    (URL as any).createObjectURL = vi.fn(() => 'blob:mock');
    (URL as any).revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('keeps the file bytes, sends the token and uses the server file name', async () => {
    const blob = new Blob(['\uFEFFProduct\n'], { type: 'text/csv' });
    const fetchMock = vi.fn(async () =>
      new Response(blob, {
        status: 200,
        headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="report-summary-2026-12-01_to_2026-12-07.csv"' }
      })
    );
    globalThis.fetch = fetchMock as any;
    const clicked: string[] = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });

    await downloadReportCsv('summary', { from: '2026-12-01', to: '2026-12-07' });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/reports/summary/export.csv?from=2026-12-01&to=2026-12-07',
      expect.objectContaining({ headers: { Authorization: 'Bearer mock-token' } })
    );
    expect(clicked).toEqual(['report-summary-2026-12-01_to_2026-12-07.csv']);
    clickSpy.mockRestore();
  });

  it('refreshes the token once on 401 and reports server validation errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'VALIDATION_ERROR', message: 'range must be shorter than 24 months' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      );
    globalThis.fetch = fetchMock as any;
    await expect(downloadReportCsv('summary', { from: '2020-01-01', to: '2026-01-01' })).rejects.toMatchObject({
      status: 400,
      message: 'range must be shorter than 24 months'
    });
    expect(fetchMock.mock.calls[1][1].headers).toEqual({ Authorization: 'Bearer fresh-token' });
  });
});

describe('Dashboard route guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists Dashboard for owner and pharmacist', () => {
    mockUser('owner');
    window.history.pushState({}, '', '/pos');
    const { unmount } = render(<AppShell />);
    expect(screen.getByRole('button', { name: 'Dashboard' })).toBeInTheDocument();
    unmount();

    mockUser('pharmacist');
    render(<AppShell />);
    expect(screen.getByRole('button', { name: 'Dashboard' })).toBeInTheDocument();
  });

  it('hides Dashboard from cashiers and shows 403 on /dashboard', () => {
    mockUser('cashier');
    window.history.pushState({}, '', '/dashboard');
    render(<AppShell />);
    expect(screen.queryByRole('button', { name: 'Dashboard' })).not.toBeInTheDocument();
    expect(screen.getByText(/403 — Access Denied/i)).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });
});
