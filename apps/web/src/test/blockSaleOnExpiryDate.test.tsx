import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import * as AuthModule from '../context/AuthContext.js';
import { PosProvider, usePos } from '../context/PosContext.js';
import { CartTable } from '../components/CartTable.js';
import { PaymentDialog } from '../components/PaymentDialog.js';
import { ProductSearch } from '../components/ProductSearch.js';
import { getExpiryBadge } from '../pages/ProductsPage.js';
import { api } from '../utils/api.js';
import { daysToExpiry } from '../utils/expiry.js';
import { calculatePurchaseLine } from '../utils/purchaseMath.js';

const product = {
  id: 'p1', name: 'Amoxil', category: 'x', unit: 'tablet', packSize: 1, isRxRequired: false, reorderLevel: 0, isActive: true,
  totalStock: '5.00', expiredQuantity: '10.00', activeBatchCount: 1, minMrp: '20.00', maxMrp: '20.00'
};
const batch = (o: Record<string, unknown>) => ({ id: 'b', mrp: '20.00', packPrice: '20.00', loosePrice: null, initialQuantity: '10', currentQuantity: '5.00', ...o });
const NOTICE = "'Amoxil': not selling batch B-OLD (expires today, 2027-01-01). Using batch B-NEW (expires 2099-06-30) instead.";

const Till = () => {
  const { addItem } = usePos();
  return (
    <>
      <ProductSearch onSelectProduct={async (p) => void (await addItem(p))} />
      <CartTable />
      <PaymentDialog isOpen onClose={() => undefined} onSuccess={() => undefined} />
    </>
  );
};

describe('Block sale on the expiry date (web)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    vi.spyOn(AuthModule, 'useAuth').mockReturnValue({ user: { id: 'u', username: 'c', fullName: 'c', role: 'cashier' }, isAuthenticated: true } as any);
  });
  afterEach(cleanup);

  const mock = (summary: object, detail: object, quote?: object) => {
    vi.spyOn(api, 'get').mockImplementation(async (url: string) =>
      (url.startsWith('/products?') ? { products: [summary] } : url === '/products/p1' ? { product: detail } : {}) as any
    );
    vi.spyOn(api, 'post').mockImplementation(async () => (quote ? { quote } : {}) as any);
  };
  const scan = () => {
    const input = screen.getByPlaceholderText(/Scan barcode/);
    fireEvent.change(input, { target: { value: 'Amoxil' } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };

  it('counts days by the Colombo calendar; the expiry date itself is expired', () => {
    const before = new Date('2026-12-30T18:29:59Z'); // 23:59:59 on the 30th in Colombo
    const midnight = new Date('2026-12-30T18:30:00Z');
    expect([daysToExpiry('2026-12-31', before), daysToExpiry('2026-12-31', midnight)]).toEqual([1, 0]);
    expect(daysToExpiry('nonsense')).toBeNull();
    const line = { packsReceived: 1, packSize: 1, packCost: 1, expiryDate: '2026-12-31' };
    expect([calculatePurchaseLine(line, before).isExpired, calculatePurchaseLine(line, midnight).isExpired]).toEqual([false, true]);
    expect(getExpiryBadge('2020-01-31').label).toBe('Expired');
  });

  it('the cart and the payment dialog name the skipped batch and the one used, and price from the one used', async () => {
    mock(
      product,
      {
        stockNotice: NOTICE,
        batches: [
          batch({ id: 'b1', batchNo: 'B-OLD', expiryDate: '2027-01-01', mrp: '99.00', packPrice: '99.00', isExpired: true, isSellable: false }),
          batch({ id: 'b2', batchNo: 'B-NEW', expiryDate: '2099-06-30', isExpired: false, isSellable: true })
        ]
      },
      { totalAmount: '20.00', taxAmount: '0.00', taxRate: '0.00', taxInclusive: false, subtotal: '20.00', billDiscount: '0.00', stockNotices: [{ productId: 'p1', message: NOTICE }] }
    );
    render(<PosProvider><Till /></PosProvider>);
    scan();
    await waitFor(() => expect(screen.getAllByText(NOTICE)).toHaveLength(2));
    expect(screen.getByText('Exp: 2099-06-30')).toBeInTheDocument();
    expect(screen.queryByText(/99\.00/)).not.toBeInTheDocument();
  });

  it('when only expired stock is left, the till says which batch and adds nothing', async () => {
    const message = "'Amoxil' cannot be sold. The only stock left is batch B-OLD (expires today, 2027-01-01).";
    mock({ ...product, totalStock: '0.00' }, { stockNotice: message, batches: [] });
    render(<PosProvider><Till /></PosProvider>);
    fireEvent.change(screen.getByPlaceholderText(/Scan barcode/), { target: { value: 'Amoxil' } });
    expect(await screen.findByText('Only expired stock left')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('option'));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    expect(screen.queryByText(/Exp:/)).not.toBeInTheDocument();
  });

  it('a product with no stock at all keeps the plain message', async () => {
    mock({ ...product, totalStock: '0.00', expiredQuantity: '0.00' }, { stockNotice: null, batches: [] });
    render(<PosProvider><Till /></PosProvider>);
    scan();
    expect(await screen.findByText("'Amoxil' is out of stock!")).toBeInTheDocument();
  });
});
