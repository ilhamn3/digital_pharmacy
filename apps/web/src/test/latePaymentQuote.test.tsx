import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PaymentDialog } from '../components/PaymentDialog.js';
import { PosProvider, usePos } from '../context/PosContext.js';
import * as AuthModule from '../context/AuthContext.js';
import { api } from '../utils/api.js';

const product = {
  id: 'p1', name: 'Metformin', category: 'x', unit: 'tablet', packSize: 1, isRxRequired: false, reorderLevel: 0, isActive: true,
  totalStock: 100, expiredQuantity: 0, activeBatchCount: 1, minMrp: 250, maxMrp: 250
};
const customer = { id: 'c1', name: 'Nimal', phone: '0771234567', creditLimit: 50000, creditBalance: 0, isActive: true };

/** Opens the dialog the way the till does: only once the cart is filled (2 x 250 = 500). */
const Till: React.FC = () => {
  const { addItem, setCustomer, items } = usePos();
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    setCustomer(customer as any);
    void addItem(product as any, 2);
  }, []);
  return (
    <>
      <button onClick={() => setOpen(true)} disabled={items.length === 0}>Pay</button>
      <PaymentDialog isOpen={open} onClose={() => setOpen(false)} onSuccess={vi.fn()} />
    </>
  );
};

describe('payment dialog: a server quote that arrives late', () => {
  let answerQuote: (totalAmount: string) => Promise<void>;
  let sent: any;

  beforeEach(async () => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    sent = null;
    vi.spyOn(AuthModule, 'useAuth').mockReturnValue({ user: { id: 'u1', username: 'c', fullName: 'c', role: 'cashier' }, isAuthenticated: true } as any);
    vi.spyOn(api, 'get').mockImplementation(async () => ({ product: { ...product, batches: [] } }) as any);
    vi.spyOn(api, 'post').mockImplementation((url: string, payload?: any) => {
      if (url === '/sales/quote') {
        return new Promise((resolve) => {
          answerQuote = (totalAmount) =>
            act(async () =>
              resolve({ quote: { totalAmount, taxAmount: '0.00', taxRate: '0', taxInclusive: false, subtotal: totalAmount, billDiscount: '0.00' } } as any)
            );
        });
      }
      sent = payload;
      return Promise.resolve({ sale: { id: 's1' } } as any);
    });

    render(<PosProvider><Till /></PosProvider>);
    await waitFor(() => expect(screen.getByText('Pay')).toBeEnabled());
    fireEvent.click(screen.getByText('Pay'));
    expect(screen.getByText('Total Bill: Rs. 500.00')).toBeInTheDocument();
  });

  const openSplit = () => fireEvent.click(screen.getByText('Split / Partial Payment'));
  const amount = (row: number) => screen.getByTestId(`split-amount-${row}`);
  const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
  const confirm = async () => {
    fireEvent.click(screen.getByText(/Confirm & Print Receipt/));
    await waitFor(() => expect(sent).not.toBeNull());
  };

  it.each(['500.00', '520.00', '480.00'])('split: keeps the cash the cashier typed (quote %s)', async (total) => {
    openSplit();
    type(amount(0), '200');
    await answerQuote(total);
    expect(screen.getByText(`Total Bill: Rs. ${total}`)).toBeInTheDocument();
    expect(amount(0)).toHaveValue(200);
  });

  it('split: an edited row is kept while an untouched one follows the quote', async () => {
    openSplit();
    fireEvent.click(screen.getByText('+ Add Another Payment Method'));
    type(amount(1), '100');
    expect(amount(0)).toHaveValue(500);
    await answerQuote('520.00');
    expect([amount(0), amount(1)].map((i) => (i as HTMLInputElement).value)).toEqual(['520', '100']);
  });

  it('standard: keeps typed cash, and follows the quote up or down when untouched', async () => {
    const cash = screen.getByRole('spinbutton');
    expect(cash).toHaveValue(500);
    await answerQuote('480.00');
    expect(cash).toHaveValue(480);
  });

  it('standard: typed cash and a quick button are kept; Exact goes back to following the bill', async () => {
    const cash = screen.getByRole('spinbutton');
    fireEvent.click(screen.getByText('5,000'));
    expect(cash).toHaveValue(5000);
    fireEvent.click(screen.getByText('Exact'));
    expect(cash).toHaveValue(500);
    type(cash, '510');
    await answerQuote('520.00');
    expect(cash).toHaveValue(510);
    fireEvent.click(screen.getByText('Exact'));
    expect(cash).toHaveValue(520);
  });

  it('a part payment in cash records no change: tendered is what was paid, not the bill total', async () => {
    openSplit();
    type(amount(0), '200');
    await answerQuote('500.00');
    await confirm();
    expect(sent.payments).toEqual([{ type: 'cash', amount: 200 }]);
    expect(sent.tenderedAmount).toBe(200);
  });
});
