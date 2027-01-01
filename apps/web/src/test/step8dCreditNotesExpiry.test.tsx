import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { AppShell } from '../components/AppShell.js';
import { sumAllocations } from '../components/supplier-returns/CreditNotesTab.js';
import { validateReturnQuantity } from '../components/supplier-returns/ExpiringSoonTab.js';
import { differenceLabel } from '../components/supplier-returns/StockReturnsTab.js';
import * as authContext from '../context/AuthContext.js';
import { SettingsPage, orderReturnWindowUpdates, validateReturnWindowForm, ReturnWindowForm } from '../pages/SettingsPage.js';
import { SupplierReturnsPage } from '../pages/SupplierReturnsPage.js';
import { SuppliersPage } from '../pages/SuppliersPage.js';
import { UserRole } from '../types/auth.js';
import { api } from '../utils/api.js';

function asRole(role: UserRole) {
  vi.spyOn(authContext, 'useAuth').mockReturnValue({
    user: { id: 'u1', username: role, fullName: role, role },
    isAuthenticated: true,
    isLoading: false,
    logout: vi.fn()
  } as any);
}

const suppliers = { suppliers: [{ id: 'sup-1', name: 'MediSupply', isActive: true, outstandingBalance: '100.00' }] };
const creditable = {
  returns: [
    { supplierReturnId: 'r1', returnNo: 'SRET-1', source: 'pending_queue', sentDate: '2026-12-01', reason: 'x', valueAtCost: '15.00', items: [] },
    { supplierReturnId: 'r2', returnNo: 'SRET-2', source: 'stock', sentDate: '2026-12-05', reason: 'x', valueAtCost: '4.25', items: [] }
  ]
};
const batch = (o: Record<string, unknown>) => ({
  batchId: 'b1', batchNo: 'B-1', productName: 'Amoxil', expiryDate: '2027-03-05', daysToExpiry: 65, group: 'urgent', daysToReturnDeadline: 5,
  quantity: '10.00', unitCost: '2.5000', valueAtCost: '25.00', supplierId: 'sup-1', supplierName: 'MediSupply', supplierMissing: false,
  usesSupplierOverride: false, supplierReturnOpen: false, quantityAlreadyReturned: '0.00', ...o
});
const total = (batchCount: number) => ({ batchCount, quantity: '1.00', valueAtCost: '25.00' });
const expiring = {
  asOf: '2026-12-30',
  settings: { startDays: 90, urgentDays: 70, deadlineDays: 60 },
  groups: { return_window: total(1), urgent: total(1), past_deadline: total(1), expired: total(1) },
  total: 4,
  items: [
    batch({}),
    batch({ batchId: 'b2', batchNo: 'B-2', productName: 'Brufen', group: 'return_window', daysToExpiry: 85, daysToReturnDeadline: 25, supplierId: null, supplierName: null, supplierMissing: true }),
    batch({ batchId: 'b3', batchNo: 'B-3', productName: 'Cetirizine', group: 'past_deadline', daysToExpiry: 55, daysToReturnDeadline: -5 }),
    batch({ batchId: 'b4', batchNo: 'B-4', productName: 'Dettol', group: 'expired', daysToExpiry: -1, daysToReturnDeadline: -61 })
  ]
};

function mockGet(overrides: Record<string, unknown> = {}) {
  return vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    for (const [prefix, value] of Object.entries(overrides)) if (url.startsWith(prefix)) return value as any;
    if (url.startsWith('/supplier-returns/creditable')) return creditable;
    if (url.startsWith('/supplier-returns/expiring/summary')) return { badgeCount: 2, urgentCount: 1 };
    if (url.startsWith('/supplier-returns/expiring')) return expiring;
    if (url.startsWith('/supplier-returns/pending')) return { pendingCount: 0, awaitingCreditCount: 0, totalValueAtCost: '0.00', items: [] };
    if (url.startsWith('/supplier-credit-notes')) return { total: 0, creditNotes: [] };
    if (url.startsWith('/suppliers')) return suppliers;
    return {} as any;
  });
}
const setPath = (path: string) => window.history.pushState({}, '', path);

describe('Step 8d UI', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => {
    cleanup();
    setPath('/');
  });

  describe('credit note form', () => {
    async function openForm() {
      asRole('pharmacist');
      render(<SupplierReturnsPage />);
      fireEvent.click(screen.getByRole('tab', { name: 'Credit notes' }));
      await screen.findByRole('option', { name: 'MediSupply', selected: false }).catch(() => undefined);
      await waitFor(() => expect(within(screen.getByLabelText('Credit note supplier')).getByText('MediSupply')).toBeInTheDocument());
      fireEvent.change(screen.getByLabelText('Credit note supplier'), { target: { value: 'sup-1' } });
      const table = await screen.findByTestId('creditable-returns');
      expect(within(table).getByText('Late customer return')).toBeInTheDocument();
      expect(within(table).getByText('From stock')).toBeInTheDocument();
    }
    const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

    it('defaults amounts to cost, warns about a difference, and saves only when the sum matches', async () => {
      mockGet();
      const post = vi.spyOn(api, 'post').mockResolvedValue({});
      await openForm();
      type('Credit note number', 'CN-5');
      type('Credit note date', '2026-12-10');
      type('Credit note total', '18.25');
      fireEvent.click(screen.getByLabelText('Cover SRET-1'));
      fireEvent.click(screen.getByLabelText('Cover SRET-2'));
      expect(screen.getByLabelText('Amount for SRET-1')).toHaveValue('15.00');
      expect(screen.getByTestId('allocation-sum')).toHaveTextContent('Rs. 19.25');
      expect(screen.getByTestId('allocation-difference')).toHaveTextContent('Rs. 1.00 more than the note total');

      fireEvent.click(screen.getByRole('button', { name: 'Save credit note' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/must add up/);
      expect(post).not.toHaveBeenCalled();

      type('Amount for SRET-1', '14');
      expect(screen.queryByTestId('allocation-difference')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Save credit note' }));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith('/supplier-credit-notes', {
          supplierId: 'sup-1',
          creditNoteNumber: 'CN-5',
          creditNoteDate: '2026-12-10',
          totalAmount: '18.25',
          notes: undefined,
          allocations: [{ supplierReturnId: 'r1', amount: '14.00' }, { supplierReturnId: 'r2', amount: '4.25' }],
          idempotencyKey: expect.any(String)
        })
      );
      expect(await screen.findByRole('status')).toHaveTextContent(/CN-5/);
    });

    it('a retry after a failed save reuses the idempotency key', async () => {
      mockGet();
      const post = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
      await openForm();
      type('Credit note number', 'CN-6');
      type('Credit note date', '2026-12-10');
      type('Credit note total', '4.25');
      fireEvent.click(screen.getByLabelText('Cover SRET-2'));
      fireEvent.click(screen.getByRole('button', { name: 'Save credit note' }));
      await screen.findByText('offline');
      fireEvent.click(screen.getByRole('button', { name: 'Save credit note' }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      expect((post.mock.calls[0][1] as any).idempotencyKey).toBe((post.mock.calls[1][1] as any).idempotencyKey);
    });

    it('lists recorded notes with the returns they cover', async () => {
      mockGet({
        '/supplier-credit-notes': {
          total: 1,
          creditNotes: [
            {
              id: 'n1', supplierName: 'MediSupply', creditNoteNumber: 'CN-9', creditNoteDate: '2026-12-01', totalAmount: '18.00', valueAtCost: '19.25', difference: '-1.25',
              allocations: [{ supplierReturnId: 'r1', returnNo: 'SRET-1', allocatedAmount: '15.00', valueAtCost: '15.00' }, { supplierReturnId: 'r2', returnNo: 'SRET-2', allocatedAmount: '4.25', valueAtCost: '4.25' }]
            }
          ]
        }
      });
      asRole('owner');
      render(<SupplierReturnsPage />);
      fireEvent.click(screen.getByRole('tab', { name: 'Credit notes' }));
      const table = await screen.findByTestId('credit-note-history');
      for (const text of ['CN-9', '2026-12-01', 'MediSupply', 'SRET-1', 'SRET-2', 'Rs. 1.25 below cost']) expect(within(table).getByText(text)).toBeInTheDocument();
    });

    it('adds amounts exactly, and not at all while one is invalid', () => {
      expect(sumAllocations(['0.10', '0.20'])?.toFixed(2)).toBe('0.30');
      for (const bad of ['', '0', '1.005', '-1', 'abc']) expect(sumAllocations(['1.00', bad])).toBeNull();
    });
  });

  describe('expiring soon', () => {
    it('shows the groups with text labels; only returnable stock can be returned; pre-fills batch and quantity', async () => {
      mockGet();
      const post = vi.spyOn(api, 'post').mockResolvedValue({ supplierReturn: { returnNo: 'SRET-7' } });
      asRole('pharmacist');
      setPath('/supplier-returns?tab=expiring');
      render(<SupplierReturnsPage />);
      const table = await screen.findByTestId('expiring-table');
      for (const label of ['Urgent: return now', 'Return window', 'Past return deadline', 'Expired']) {
        expect(within(table).getByText(label)).toBeInTheDocument();
      }
      expect(within(table).getAllByRole('button', { name: 'Create supplier return' })).toHaveLength(2);
      expect(within(table).getByText(/No supplier recorded/)).toBeInTheDocument();

      fireEvent.click(within(table).getAllByRole('button', { name: 'Create supplier return' })[0]);
      const dialog = screen.getByRole('dialog', { name: 'Create supplier return' });
      expect(within(dialog).getByLabelText('Return quantity')).toHaveValue('10.00');
      expect(dialog).toHaveTextContent('Rs. 25.00 at cost');
      expect(dialog).toHaveTextContent('Supplier balance will reduce when the credit note is recorded');
      fireEvent.change(within(dialog).getByLabelText('Return quantity'), { target: { value: '11' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create return' }));
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Only 10.00 in stock');
      expect(post).not.toHaveBeenCalled();

      fireEvent.change(within(dialog).getByLabelText('Return quantity'), { target: { value: '4' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create return' }));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith('/supplier-returns', {
          supplierId: 'sup-1',
          reason: 'Near expiry (2027-03-05)',
          items: [{ batchId: 'b1', quantity: 4 }],
          idempotencyKey: expect.any(String)
        })
      );
    });

    it('a batch without a supplier needs one to be chosen; group buttons filter on the server', async () => {
      const get = mockGet();
      const post = vi.spyOn(api, 'post').mockResolvedValue({});
      asRole('owner');
      setPath('/supplier-returns?tab=expiring');
      render(<SupplierReturnsPage />);
      const table = await screen.findByTestId('expiring-table');
      fireEvent.click(within(table).getAllByRole('button', { name: 'Create supplier return' })[1]);
      fireEvent.click(screen.getByRole('button', { name: 'Create return' }));
      expect(screen.getByRole('alert')).toHaveTextContent(/Choose the supplier/);
      expect(post).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByTestId('expiry-group-urgent'));
      await waitFor(() => expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/supplier-returns\/expiring\?.*group=urgent/)));
    });

    it('validates the return quantity', () => {
      expect(validateReturnQuantity('10', '10.00')).toBeNull();
      for (const bad of ['0', '10.01', '1.234', '', '-1']) expect(validateReturnQuantity(bad, '10.00')).not.toBeNull();
    });
  });

  describe('returns from stock', () => {
    const ret = (o: Record<string, unknown>) => ({
      id: 's1', returnNo: 'SRET-10', supplierName: 'MediSupply', totalAmount: '50.00', reason: 'x', businessDate: '2026-12-30T18:30:00.000Z',
      creditStatus: 'awaiting_credit', credit: null, writeOff: null, items: [{ productName: 'Amoxil', batchNo: 'B-1', quantity: '4.00' }], ...o
    });
    const list = {
      total: 4,
      supplierReturns: [
        ret({}),
        ret({ id: 's2', returnNo: 'SRET-11', creditStatus: 'credited', credit: { amount: '44.25', difference: '-5.75', reference: 'CN-3' } }),
        ret({ id: 's3', returnNo: 'SRET-12', creditStatus: 'written_off', writeOff: { reason: 'Refused' } }),
        ret({ id: 's4', returnNo: 'SRET-13', creditStatus: 'credited_at_return' })
      ]
    };

    it('shows each status and the difference; the owner can write off an awaiting return, with a reason', async () => {
      const get = mockGet({ '/supplier-returns?': list });
      const post = vi.spyOn(api, 'post').mockResolvedValue({});
      asRole('owner');
      setPath('/supplier-returns?tab=stock');
      render(<SupplierReturnsPage />);
      const table = await screen.findByTestId('stock-returns-table');
      expect(get).toHaveBeenCalledWith('/supplier-returns?source=stock&limit=50&offset=0&creditStatus=awaiting_credit');
      for (const text of ['Awaiting credit', 'Credited', 'Written off', 'Credited when returned', 'Refused']) expect(within(table).getByText(text)).toBeInTheDocument();
      expect(table).toHaveTextContent('Rs. 44.25 on CN-3 (Rs. 5.75 below cost)');
      expect(table).toHaveTextContent('2026-12-31'); // Colombo date of 18:30 UTC

      const buttons = within(table).getAllByRole('button', { name: 'Write off' });
      expect(buttons).toHaveLength(1);
      fireEvent.click(buttons[0]);
      const dialog = screen.getByRole('dialog', { name: 'Write off return' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm write-off' }));
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/reason/);
      expect(post).not.toHaveBeenCalled();
      fireEvent.change(within(dialog).getByLabelText('Write-off reason'), { target: { value: 'Supplier refused' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm write-off' }));
      await waitFor(() => expect(post).toHaveBeenCalledWith('/supplier-returns/s1/write-off', { reason: 'Supplier refused' }));
      expect(await screen.findByRole('status')).toHaveTextContent('The supplier balance is unchanged');
    });

    it('a pharmacist sees the list but no write-off', async () => {
      mockGet({ '/supplier-returns?': list });
      asRole('pharmacist');
      setPath('/supplier-returns?tab=stock');
      render(<SupplierReturnsPage />);
      await screen.findByTestId('stock-returns-table');
      expect(screen.queryByRole('button', { name: 'Write off' })).not.toBeInTheDocument();
    });

    it('labels the difference to cost', () => {
      expect(differenceLabel('0.00')).toBeNull();
      expect(differenceLabel('-5.75')).toBe('Rs. 5.75 below cost');
      expect(differenceLabel('0.50')).toBe('Rs. 0.50 above cost');
    });

    it('the badge counts returns from stock that wait for a credit', async () => {
      mockGet({ '/supplier-returns/pending/count': { pendingCount: 1, awaitingCreditCount: 2, stockReturnsAwaitingCredit: 3 } });
      asRole('owner');
      setPath('/dashboard');
      render(<AppShell />);
      await waitFor(() => expect(screen.getByTestId('pending-returns-badge')).toHaveTextContent('6'));
    });
  });

  describe('nav badge and banner', () => {
    it('owner and pharmacist see the badge, and a dismissible banner on the landing page', async () => {
      mockGet();
      for (const role of ['owner', 'pharmacist'] as const) {
        asRole(role);
        setPath('/dashboard');
        render(<AppShell />);
        expect(await screen.findByTestId('expiring-returns-badge')).toHaveTextContent('2');
        expect(screen.getByTestId('expiry-banner')).toHaveTextContent('1 near-expiry batch(es)');
        fireEvent.click(screen.getByLabelText('Dismiss expiry warning'));
        expect(screen.queryByTestId('expiry-banner')).not.toBeInTheDocument();
        expect(screen.getByTestId('expiring-returns-badge')).toBeInTheDocument();
        cleanup();
      }
    });

    it('the banner opens the Expiring soon tab, and is absent when nothing is urgent', async () => {
      mockGet();
      asRole('owner');
      setPath('/dashboard');
      render(<AppShell />);
      fireEvent.click(await screen.findByRole('button', { name: 'View expiring stock' }));
      expect(await screen.findByRole('tab', { name: 'Expiring soon', selected: true }, { timeout: 15000 })).toBeInTheDocument();
      cleanup();

      mockGet({ '/supplier-returns/expiring/summary': { badgeCount: 3, urgentCount: 0 } });
      setPath('/dashboard');
      render(<AppShell />);
      expect(await screen.findByTestId('expiring-returns-badge')).toHaveTextContent('3');
      expect(screen.queryByTestId('expiry-banner')).not.toBeInTheDocument();
    }, 20000);

    it('a cashier gets no badge, no banner, no page, and the API is never called', async () => {
      const get = mockGet();
      asRole('cashier');
      setPath('/supplier-returns?tab=expiring');
      render(<AppShell />);
      expect(await screen.findByText('Access Denied')).toBeInTheDocument();
      expect(screen.queryByTestId('expiring-returns-badge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('expiry-banner')).not.toBeInTheDocument();
      expect(get.mock.calls.filter(([u]) => /supplier/.test(u))).toEqual([]);
    });
  });

  describe('settings', () => {
    const w = (start: number, urgent: number, deadline: number): ReturnWindowForm => ({ start: `${start}`, urgent: `${urgent}`, deadline: `${deadline}` });

    it('validates start > urgent >= deadline >= 1', () => {
      expect(validateReturnWindowForm(w(90, 70, 60))).toBeNull();
      expect(validateReturnWindowForm(w(90, 60, 60))).toBeNull();
      for (const bad of [w(70, 70, 60), w(90, 59, 60), w(90, 70, 0), { start: '90.5', urgent: '70', deadline: '60' }]) {
        expect(validateReturnWindowForm(bad)).not.toBeNull();
      }
    });

    it('orders the saves so that every intermediate state is valid', () => {
      const windows = [w(90, 70, 60), w(200, 150, 120), w(30, 20, 10), w(95, 61, 61), w(62, 61, 5), w(300, 80, 75)];
      const field = { supplier_return_window_start_days: 'start', supplier_return_urgent_days: 'urgent', supplier_return_deadline_days: 'deadline' } as const;
      for (const from of windows) {
        for (const to of windows) {
          const state = { ...from };
          for (const [key, value] of orderReturnWindowUpdates(from, to)) {
            state[field[key as keyof typeof field]] = String(value.days);
            expect(validateReturnWindowForm(state), JSON.stringify({ from, to, state })).toBeNull();
          }
          expect(state).toEqual(to);
        }
      }
    });

    it('saves the changed return-window keys only', async () => {
      asRole('owner');
      const row = (key: string, days: number) => ({ key, value: { days }, description: null, updated_at: '' });
      vi.spyOn(api, 'get').mockResolvedValue({
        settings: [row('supplier_return_window_start_days', 90), row('supplier_return_urgent_days', 70), row('supplier_return_deadline_days', 60)]
      });
      const put = vi.spyOn(api, 'put').mockResolvedValue({});
      render(<SettingsPage />);
      fireEvent.change(await screen.findByLabelText('Urgent from'), { target: { value: '95' } });
      fireEvent.click(screen.getByRole('button', { name: /Save business settings/i }));
      expect(await screen.findByText(/must start earlier/)).toBeInTheDocument();
      expect(put).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText('Start listing at'), { target: { value: '120' } });
      fireEvent.click(screen.getByRole('button', { name: /Save business settings/i }));
      await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
      expect(put.mock.calls).toEqual([
        ['/settings/supplier_return_window_start_days', { value: { days: 120 } }],
        ['/settings/supplier_return_urgent_days', { value: { days: 95 } }]
      ]);
    });
  });

  it('suppliers page: awaiting credit is shown apart from the balance, and the ledger names the credit note', async () => {
    asRole('owner');
    const awaitingCredit = { returnCount: 2, valueAtCost: '75.00' };
    mockGet({
      '/suppliers/sup-1/ledger': {
        total: 1,
        awaitingCredit,
        ledger: [{ id: 'l1', entryType: 'return_debit', amount: '-19.25', balanceAfter: '80.75', refType: 'supplier_credit_note', creditReference: 'CN-9', creditNoteDate: '2026-12-01', createdAt: '2026-12-02T05:00:00Z' }]
      },
      '/suppliers': { suppliers: [{ ...suppliers.suppliers[0], awaitingCredit }] }
    });
    render(<SuppliersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ledger' }));
    expect(await screen.findByText('Credit note CN-9 (2026-12-01)')).toBeInTheDocument();
    expect(screen.getByTestId('awaiting-credit-cell')).toHaveTextContent('Rs. 75.00');
    expect(screen.getByTestId('ledger-awaiting-credit')).toHaveTextContent('Rs. 75.00 at cost for 2 return(s)');
  });
});
