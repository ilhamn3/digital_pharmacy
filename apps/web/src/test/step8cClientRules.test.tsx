import { expiryInYears } from './dates.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import * as AuthModule from '../context/AuthContext.js';
import * as PosModule from '../context/PosContext.js';
import { api } from '../utils/api.js';
import { baseUnitsOf, quantityLabel } from '../utils/cartMath.js';
import { CartTable } from '../components/CartTable.js';
import { ReceiptModal } from '../components/ReceiptModal.js';
import { PaymentDialog } from '../components/PaymentDialog.js';
import { ReturnModal } from '../components/ReturnModal.js';
import { SupplierReturnsPage, groupShipments, validateCreditAmount } from '../pages/SupplierReturnsPage.js';
import { calculatePurchaseLine } from '../utils/purchaseMath.js';
import { OpeningBalancesPage } from '../pages/OpeningBalancesPage.js';
import { SettingsPage, validateBusinessForm } from '../pages/SettingsPage.js';

type Role = 'owner' | 'pharmacist' | 'cashier';

function asRole(role: Role) {
  vi.spyOn(AuthModule, 'useAuth').mockReturnValue({
    user: { id: `u-${role}`, username: role, fullName: role, role, isActive: true },
    token: 'token',
    isAuthenticated: true,
    isLoading: false,
    login: vi.fn(),
    logout: vi.fn(),
    checkAuth: vi.fn()
  } as any);
}

describe('Step 8c client business rules (web)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // B. Loose tablets: unit maths and labels
  // ---------------------------------------------------------------------------
  describe('loose / pack quantities', () => {
    it('converts pack lines to base units and leaves loose and legacy lines alone', () => {
      expect(baseUnitsOf({ quantity: 2, sellMode: 'pack', packSize: 10 })).toBe(20);
      expect(baseUnitsOf({ quantity: 3, sellMode: 'loose', packSize: 10 })).toBe(3);
      expect(baseUnitsOf({ quantity: 7, sellMode: undefined, packSize: 10 })).toBe(7);
      expect(baseUnitsOf({ quantity: 4, sellMode: 'pack', packSize: 1 })).toBe(4);
    });

    it('GRN line with pack MRP: per-unit MRP derived like the server, warning when the pack MRP is below pack cost', () => {
      const ok = calculatePurchaseLine({ packsReceived: 2, packSize: 12, packCost: 20, packMrp: 25, expiryDate: expiryInYears(3) });
      expect(ok).toMatchObject({ quantity: '24.00', unitCostPrice: '1.6667', lineTotal: '40.00', mrpPerUnit: '2.08', warnings: [] });
      const low = calculatePurchaseLine({ packsReceived: 1, packSize: 12, packCost: 30, packMrp: 25, expiryDate: expiryInYears(3) });
      expect(low.warnings).toEqual(['Pack MRP (Rs. 25.00) is below pack cost (Rs. 30.00).']);
      // Older per-unit form unchanged.
      expect(calculatePurchaseLine({ packsReceived: 1, packSize: 10, packCost: 100, mrp: 5, expiryDate: expiryInYears(3) }).mrpPerUnit).toBeNull();
    });

    it('labels receipt quantities as loose units or packs', () => {
      expect(quantityLabel('loose', 10, 3)).toBe('3 loose');
      expect(quantityLabel('pack', 10, 10)).toBe('1 pack');
      expect(quantityLabel('pack', 10, 20)).toBe('2 packs');
      expect(quantityLabel('pack', 1, 5)).toBe('5');
    });

    it('shows a Pack/Loose toggle only when the pack size is above 1 and switches mode', async () => {
      asRole('cashier');
      const setItemSellMode = vi.fn().mockResolvedValue({ success: true });
      const base = {
        unit: 'tablet',
        isRxRequired: false,
        discountType: 'percent' as const,
        discountValue: 0,
        discountAmount: '0.00',
        availableStock: 100
      };
      vi.spyOn(PosModule, 'usePos').mockReturnValue({
        items: [
          { ...base, productId: 'p1', productName: 'Paracetamol 500mg', packSize: 10, sellMode: 'pack', quantity: 1, unitPrice: '25.00', lineTotal: '25.00' },
          { ...base, productId: 'p2', productName: 'Syrup 100ml', packSize: 1, sellMode: 'pack', quantity: 1, unitPrice: '300.00', lineTotal: '300.00' }
        ],
        updateItemQty: vi.fn(),
        updateItemDiscount: vi.fn(),
        removeItem: vi.fn(),
        setItemSellMode
      } as any);

      render(<CartTable />);

      const group = screen.getByRole('group', { name: /Sell Paracetamol 500mg by pack or loose/i });
      expect(within(group).getByRole('button', { name: 'Pack' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('group', { name: /Sell Syrup 100ml/i })).not.toBeInTheDocument();

      fireEvent.click(within(group).getByRole('button', { name: 'Loose' }));
      await waitFor(() => expect(setItemSellMode).toHaveBeenCalledWith('p1', 'loose'));
    });
  });

  // ---------------------------------------------------------------------------
  // B + C. Receipt: "x 3 loose" / "x 1 pack", VAT lines, shop VAT number
  // ---------------------------------------------------------------------------
  describe('receipt', () => {
    const receipt = (taxInclusive: boolean) => ({
      receiptData: {
        header: { pharmacyName: 'Test Pharmacy', address: '1 Main St', phone: '011', vatReg: 'VAT-123' },
        footer: 'Thank you',
        sale: {
          id: 's1',
          billNo: 'INV-1',
          createdAt: '2026-12-10T04:00:00Z',
          subtotal: '275.00',
          discountAmount: '0.00',
          taxAmount: taxInclusive ? '22.92' : '27.50',
          taxRate: '10.00',
          taxInclusive,
          totalAmount: taxInclusive ? '275.00' : '302.50',
          items: [
            { id: 'i1', productName: 'Paracetamol 500mg', sellMode: 'loose', packSize: 10, quantity: 3, unitSellingPrice: '2.50', unitPrice: '2.50', lineTotal: '7.50' },
            { id: 'i2', productName: 'Amoxicillin 250mg', sellMode: 'pack', packSize: 10, quantity: 10, unitSellingPrice: '26.75', lineTotal: '267.50' }
          ],
          payments: []
        }
      }
    });

    it('prints loose and pack labels, VAT and the shop VAT number from settings', () => {
      render(<ReceiptModal isOpen receipt={receipt(false)} onClose={vi.fn()} />);
      expect(screen.getByText('3 loose')).toBeInTheDocument();
      expect(screen.getByText('1 pack')).toBeInTheDocument();
      expect(screen.getByText(/VAT Reg No: VAT-123/)).toBeInTheDocument();
      expect(screen.getByText(/VAT 10%/)).toBeInTheDocument();
      expect(screen.getByText('Rs. 27.50')).toBeInTheDocument();
      // Pack line shows the pack price (26.75 x 10), computed with Decimal.
      expect(screen.getAllByText('Rs. 267.50').length).toBeGreaterThan(0);
      expect(screen.queryByText(/Total before VAT/)).not.toBeInTheDocument();
    });

    it('prints the exact pack price the server charged (25.00 for 12 tablets, not 12 x 2.0833)', () => {
      const r = receipt(false);
      r.receiptData.sale.items = [
        { id: 'i3', productName: 'Pack12', sellMode: 'pack', packSize: 12, quantity: 12, unitSellingPrice: '2.0833', enteredUnitPrice: 25, lineTotal: '25.00' } as any
      ];
      render(<ReceiptModal isOpen receipt={r} onClose={vi.fn()} />);
      expect(screen.getByText('1 pack')).toBeInTheDocument();
      expect(screen.getAllByText('Rs. 25.00').length).toBe(2); // price column and line total
      expect(screen.queryByText('Rs. 24.99')).not.toBeInTheDocument();
    });

    it('shows VAT included and the pre-VAT total when prices include VAT', () => {
      render(<ReceiptModal isOpen receipt={receipt(true)} onClose={vi.fn()} />);
      expect(screen.getByText(/Total before VAT/)).toBeInTheDocument();
      // 275.00 - 22.92 = 252.08 exactly
      expect(screen.getByText('Rs. 252.08')).toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // B + C. Payment uses the server quote (loose price + VAT), sends sellMode
  // ---------------------------------------------------------------------------
  describe('payment quote', () => {
    it('charges the server-quoted total with VAT and sends each line with its sell mode', async () => {
      asRole('cashier');
      vi.spyOn(PosModule, 'usePos').mockReturnValue({
        items: [
          { productId: 'p1', productName: 'Paracetamol', unit: 'tablet', packSize: 10, isRxRequired: false, sellMode: 'loose', quantity: 3, unitPrice: '2.50', discountType: 'amount', discountValue: 0, discountAmount: '0.00', lineTotal: '7.50', availableStock: 100 }
        ],
        customer: null,
        billDiscount: 0,
        totals: { subtotal: '7.50', totalDiscount: '0.00', grandTotal: '7.50', itemCount: 1, totalUnits: 3 },
        doctorName: '',
        patientName: '',
        notes: '',
        getOrCreateIdempotencyKey: () => 'k1',
        resetIdempotencyKey: vi.fn(),
        clearCart: vi.fn()
      } as any);
      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
        quote: { totalAmount: '8.85', taxAmount: '1.35', taxRate: '18.00', taxInclusive: false, subtotal: '7.50', billDiscount: '0.00' }
      });

      render(<PaymentDialog isOpen onClose={vi.fn()} onSuccess={vi.fn()} />);

      expect(await screen.findByTestId('quote-vat')).toHaveTextContent('VAT 18%: Rs. 1.35');
      expect(screen.getByText('Total Bill: Rs. 8.85')).toBeInTheDocument();
      expect(postSpy).toHaveBeenCalledWith(
        '/sales/quote',
        expect.objectContaining({ items: [{ productId: 'p1', quantity: 3, discountAmount: 0, sellMode: 'loose' }] })
      );
    });
  });

  // ---------------------------------------------------------------------------
  // A. Late return warning
  // ---------------------------------------------------------------------------
  describe('late customer return', () => {
    const sale = {
      id: 'sale-1',
      billNo: 'INV-1',
      totalAmount: 500,
      paidAmount: 500,
      balanceDue: 0,
      paymentStatus: 'paid',
      status: 'completed' as const,
      customerName: null,
      customerId: null,
      cashierName: 'c',
      itemCount: 1,
      createdAt: '2026-11-30T04:00:00Z'
    };
    const saleDetails = {
      id: 'sale-1',
      billNo: 'INV-1',
      subtotal: '500.00',
      discountAmount: '0.00',
      totalAmount: '500.00',
      items: [{ id: 'item-1', productName: 'Paracetamol 500mg', batchNo: 'B1', quantity: 10, lineTotal: '500.00', isRxRequired: false }]
    };

    function mockSaleApi(eligibility: Record<string, unknown>) {
      vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
        if (url.endsWith('/return-eligibility')) return eligibility;
        if (url.endsWith('/returns')) return { returns: [] };
        return { sale: saleDetails };
      });
    }

    it('warns a pharmacist with the days since the bill and requires a reason', async () => {
      asRole('pharmacist');
      mockSaleApi({ saleBusinessDate: '2026-11-30', todayBusinessDate: '2026-12-10', daysSinceSale: 10, windowDays: 7, isLateReturn: true, lateReturnAllowedForRole: true });
      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({ salesReturn: { id: 'r1', returnNo: 'RET-1', items: [] } });

      render(<ReturnModal isOpen onClose={vi.fn()} sale={sale as any} onReturnSuccess={vi.fn()} />);

      const warning = await screen.findByTestId('late-return-warning');
      expect(warning).toHaveTextContent('10 days since the bill');
      expect(warning).toHaveTextContent('not put back on the shelf');

      fireEvent.change(screen.getAllByPlaceholderText('0')[0], { target: { value: '2' } });
      fireEvent.change(screen.getByPlaceholderText(/customer purchased wrong strength/i), { target: { value: 'Unopened' } });
      fireEvent.click(screen.getByRole('button', { name: /Confirm Refund/i }));
      expect(postSpy).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText(/Reason for accepting a late return/i), { target: { value: 'Customer was travelling' } });
      fireEvent.click(screen.getByRole('button', { name: /Confirm Refund/i }));
      await waitFor(() =>
        expect(postSpy).toHaveBeenCalledWith('/sales/sale-1/returns', expect.objectContaining({ lateReturnReason: 'Customer was travelling' }))
      );
    });

    it('blocks a cashier from a late return', async () => {
      asRole('cashier');
      mockSaleApi({ saleBusinessDate: '2026-11-30', todayBusinessDate: '2026-12-10', daysSinceSale: 10, windowDays: 7, isLateReturn: true, lateReturnAllowedForRole: false });

      render(<ReturnModal isOpen onClose={vi.fn()} sale={sale as any} onReturnSuccess={vi.fn()} />);

      const warning = await screen.findByTestId('late-return-warning');
      expect(warning).toHaveTextContent(/Only a pharmacist or the owner/);
      await screen.findByText('Paracetamol 500mg');
      fireEvent.change(screen.getAllByPlaceholderText('0')[0], { target: { value: '1' } });
      expect(screen.getByRole('button', { name: /Confirm Refund/i })).toBeDisabled();
    });

    it('shows no warning on day 7 (inside the window)', async () => {
      asRole('cashier');
      mockSaleApi({ saleBusinessDate: '2026-12-03', todayBusinessDate: '2026-12-10', daysSinceSale: 7, windowDays: 7, isLateReturn: false, lateReturnAllowedForRole: true });
      render(<ReturnModal isOpen onClose={vi.fn()} sale={sale as any} onReturnSuccess={vi.fn()} />);
      expect(await screen.findByTestId('return-days')).toHaveTextContent('7 days ago');
      expect(screen.queryByTestId('late-return-warning')).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // A. Return to supplier page
  // ---------------------------------------------------------------------------
  describe('Return to supplier page', () => {
    const pending = {
      pendingCount: 1,
      awaitingCreditCount: 0,
      totalValueAtCost: '30.00',
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          productId: 'p1',
          productName: 'Paracetamol 500mg',
          batchId: 'b1',
          batchNo: 'B1',
          expiryDate: '2027-06-30',
          supplierId: 'sup-1',
          supplierName: 'MediSupply',
          quantity: '10.00',
          unitCost: '3.0000',
          valueAtCost: '30.00',
          status: 'pending',
          salesReturnNo: 'RET-1',
          returnDate: '2026-12-09',
          daysWaiting: 1,
          supplierReturnId: null,
          supplierReturnNo: null,
          sentAt: null,
          supplierCreditId: null,
          creditedAmount: null,
          creditReference: null,
          resolutionReason: null
        }
      ]
    };
    const sentItem = (id: string, valueAtCost: string) => ({
      ...pending.items[0],
      id,
      valueAtCost,
      status: 'sent_to_supplier',
      supplierReturnId: 'sr-1',
      supplierReturnNo: 'SR-1',
      sentAt: '2026-12-10T05:00:00Z'
    });
    const sent = {
      pendingCount: 0,
      awaitingCreditCount: 2,
      totalValueAtCost: '45.00',
      items: [sentItem('22222222-2222-4222-8222-222222222222', '30.00'), sentItem('33333333-3333-4333-8333-333333333333', '15.00')]
    };

    function mockPendingApi(sentView = false) {
      vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
        if (url.startsWith('/supplier-returns/pending?status=sent_to_supplier')) return sent;
        if (url.startsWith('/supplier-returns/pending')) return sentView ? sent : pending;
        if (url.startsWith('/suppliers')) return { suppliers: [{ id: 'sup-1', name: 'MediSupply', isActive: true }] };
        return {};
      });
    }

    it('sends selected items to their supplier with a reason and idempotency key', async () => {
      asRole('pharmacist');
      mockPendingApi();
      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({ supplierReturn: { returnNo: 'SR-1' } });

      render(<SupplierReturnsPage />);
      expect(await screen.findByText('Paracetamol 500mg')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Write off/i })).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText(/Select Paracetamol 500mg B1/));
      await waitFor(() => expect(screen.getByLabelText('Supplier')).toHaveValue('sup-1'));
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Late customer return' } });
      fireEvent.click(screen.getByRole('button', { name: 'Sent to supplier' }));

      await waitFor(() =>
        expect(postSpy).toHaveBeenCalledWith(
          '/supplier-returns/pending/send',
          expect.objectContaining({
            pendingIds: [pending.items[0].id],
            supplierId: 'sup-1',
            reason: 'Late customer return',
            idempotencyKey: expect.any(String)
          })
        )
      );
      expect(await screen.findByText(/SR-1/)).toBeInTheDocument();
      // Sending does not touch the supplier balance.
      expect(screen.getByRole('status')).toHaveTextContent(/balance is not changed yet/);
    });

    it('records the supplier credit per shipment: amount (shows the difference to cost), reference, idempotency key', async () => {
      asRole('pharmacist');
      mockPendingApi();
      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({ supplierReturn: { id: 'sr-1' } });
      render(<SupplierReturnsPage />);
      await screen.findByText('Paracetamol 500mg');
      fireEvent.change(screen.getByLabelText('Status filter'), { target: { value: 'sent_to_supplier' } });

      const panel = await screen.findByTestId('awaiting-credit');
      expect(within(panel).getByText(/SR-1 · MediSupply · 2 item\(s\) · Rs\. 45\.00 at cost/)).toBeInTheDocument();
      expect(screen.getByTestId('awaiting-credit-count')).toHaveTextContent('2');
      // Pharmacist: no write-off even for sent items.
      expect(screen.queryByRole('button', { name: /Write off/i })).not.toBeInTheDocument();

      fireEvent.click(within(panel).getByRole('button', { name: /Record supplier credit/i }));
      const amount = screen.getByLabelText('Credit amount');
      expect(amount).toHaveValue('45.00');
      expect(screen.queryByTestId('credit-difference')).not.toBeInTheDocument();

      fireEvent.change(amount, { target: { value: '0' } });
      fireEvent.click(screen.getByRole('button', { name: 'Record credit' }));
      expect(await screen.findByText(/write the items off instead/)).toBeInTheDocument();

      fireEvent.change(amount, { target: { value: '42.5' } });
      expect(screen.getByTestId('credit-difference')).toHaveTextContent('Below cost by Rs. 2.50');
      fireEvent.click(screen.getByRole('button', { name: 'Record credit' }));
      expect(await screen.findByText(/credit note number/)).toBeInTheDocument();
      expect(postSpy).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText('Credit reference'), { target: { value: 'CN-77' } });
      fireEvent.click(screen.getByRole('button', { name: 'Record credit' }));
      await waitFor(() =>
        expect(postSpy).toHaveBeenCalledWith('/supplier-returns/pending/credit', {
          supplierReturnId: 'sr-1',
          amount: '42.50',
          reference: 'CN-77',
          notes: undefined,
          idempotencyKey: expect.any(String)
        })
      );
    });

    it('lets the owner write off a sent item the supplier refused', async () => {
      asRole('owner');
      mockPendingApi(true);
      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({});
      render(<SupplierReturnsPage />);
      const buttons = await screen.findAllByRole('button', { name: /Write off/i });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[0]);
      expect(screen.getByLabelText('Write-off reason')).toHaveValue('Supplier refused');
      fireEvent.click(screen.getByRole('button', { name: /Confirm write-off/i }));
      await waitFor(() =>
        expect(postSpy).toHaveBeenCalledWith(`/supplier-returns/pending/${sent.items[0].id}/write-off`, { reason: 'Supplier refused' })
      );
    });

    it('groups sent items by shipment and validates credit amounts', () => {
      const groups = groupShipments([...sent.items, pending.items[0]] as any);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ supplierReturnId: 'sr-1', valueAtCost: '45.00' });
      expect(groups[0].items).toHaveLength(2);
      expect(validateCreditAmount('12.50')).toBeNull();
      expect(validateCreditAmount('12.505')).not.toBeNull();
      expect(validateCreditAmount('0.00')).toMatch(/write the items off/);
      expect(validateCreditAmount('-1')).not.toBeNull();
      expect(validateCreditAmount('abc')).not.toBeNull();
    });

    it('lets only the owner write off, and requires a reason', async () => {
      asRole('owner');
      mockPendingApi();
      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({});

      render(<SupplierReturnsPage />);
      fireEvent.click(await screen.findByRole('button', { name: /Write off/i }));
      fireEvent.click(screen.getByRole('button', { name: /Confirm write-off/i }));
      expect(await screen.findByText(/at least 3 characters/)).toBeInTheDocument();
      expect(postSpy).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText('Write-off reason'), { target: { value: 'Supplier refused' } });
      fireEvent.click(screen.getByRole('button', { name: /Confirm write-off/i }));
      await waitFor(() =>
        expect(postSpy).toHaveBeenCalledWith(`/supplier-returns/pending/${pending.items[0].id}/write-off`, { reason: 'Supplier refused' })
      );
    });
  });

  // ---------------------------------------------------------------------------
  // E. Customer opening balance import
  // ---------------------------------------------------------------------------
  describe('opening balance import', () => {
    it('runs a dry run, shows errors by line, and commits with the dry-run file hash', async () => {
      asRole('owner');
      vi.spyOn(api, 'get').mockResolvedValue({ imports: [] });
      const dryRun = {
        fileHash: 'abc123',
        alreadyImported: false,
        totalRows: 2,
        validCount: 2,
        errorCount: 0,
        warningCount: 0,
        customersToCreate: 1,
        totalAmount: '3350.50',
        canCommit: true,
        todayClosed: false,
        rows: [
          { lineNumber: 2, customerName: 'Nimal', phone: '0771234567', openingBalance: '2500.00', asOfDate: '2026-01-31', creditLimit: null, action: 'create_customer' },
          { lineNumber: 3, customerName: 'Kamala', phone: '0719876543', openingBalance: '850.50', asOfDate: '2026-01-31', creditLimit: null, action: 'existing_customer' }
        ],
        errors: [],
        warnings: []
      };
      const postSpy = vi
        .spyOn(api, 'post')
        .mockResolvedValueOnce(dryRun)
        .mockResolvedValueOnce({ message: 'Imported 2 opening balance(s); 1 new customer(s).' });

      render(<OpeningBalancesPage />);
      const csv = 'customer_name,phone,opening_balance,as_of_date\nNimal,0771234567,2500.00,2026-01-31\n';
      const file = new File([csv], 'balances.csv', { type: 'text/csv' });
      Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) });
      fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });

      const checkBtn = screen.getByRole('button', { name: /Check file/i });
      await waitFor(() => expect(checkBtn).toBeEnabled());
      fireEvent.click(checkBtn);

      expect(await screen.findByTestId('import-preview')).toHaveTextContent('New customers: 1');
      expect(postSpy).toHaveBeenNthCalledWith(1, '/customers/import-opening-balances', { csvContent: csv, filename: 'balances.csv', dryRun: true });

      fireEvent.click(screen.getByRole('button', { name: /Import 2 balance/i }));
      await waitFor(() =>
        expect(postSpy).toHaveBeenNthCalledWith(2, '/customers/import-opening-balances', {
          csvContent: csv,
          filename: 'balances.csv',
          dryRun: false,
          fileHash: 'abc123'
        })
      );
      expect(await screen.findByText(/Imported 2 opening balance/)).toBeInTheDocument();
    });

    it('disables commit when the dry run has errors', async () => {
      asRole('owner');
      vi.spyOn(api, 'get').mockResolvedValue({ imports: [] });
      vi.spyOn(api, 'post').mockResolvedValueOnce({
        fileHash: 'h',
        alreadyImported: false,
        totalRows: 1,
        validCount: 0,
        errorCount: 1,
        warningCount: 0,
        customersToCreate: 0,
        totalAmount: '0.00',
        canCommit: false,
        todayClosed: false,
        rows: [],
        errors: [{ lineNumber: 2, field: 'opening_balance', message: 'Opening balance must be a positive amount' }],
        warnings: []
      });
      render(<OpeningBalancesPage />);
      const file = new File(['x'], 'bad.csv', { type: 'text/csv' });
      Object.defineProperty(file, 'text', { value: () => Promise.resolve('x') });
      fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
      const checkBtn = screen.getByRole('button', { name: /Check file/i });
      await waitFor(() => expect(checkBtn).toBeEnabled());
      fireEvent.click(checkBtn);
      expect(await screen.findByTestId('import-errors')).toHaveTextContent('Line 2 (opening_balance)');
      expect(screen.getByRole('button', { name: /Import 0 balance/i })).toBeDisabled();
    });
  });

  // ---------------------------------------------------------------------------
  // C. Owner settings form
  // ---------------------------------------------------------------------------
  describe('business settings form', () => {
    const form = {
      taxRate: '18',
      pricesIncludeTax: false,
      looseStep: '0.50',
      returnWindowDays: '7',
      blockOverSupplierLimit: false,
      shopName: 'A',
      shopAddress: '',
      shopPhone: '',
      vatRegistrationNo: '',
      receiptFooter: ''
    };

    it('validates VAT rate, rounding step and return window', () => {
      expect(validateBusinessForm(form)).toBeNull();
      expect(validateBusinessForm({ ...form, taxRate: '101' })).toMatch(/VAT rate/);
      expect(validateBusinessForm({ ...form, taxRate: '18.123' })).toMatch(/VAT rate/);
      expect(validateBusinessForm({ ...form, looseStep: '0' })).toMatch(/Loose price rounding/);
      expect(validateBusinessForm({ ...form, returnWindowDays: '7.5' })).toMatch(/Return window/);
    });

    it('saves only the changed settings, each through the audited PUT', async () => {
      asRole('owner');
      vi.spyOn(api, 'get').mockResolvedValue({
        settings: [
          { key: 'tax_rate', value: { rate: 0 }, description: null, updated_at: '' },
          { key: 'prices_include_tax', value: { enabled: false }, description: null, updated_at: '' },
          { key: 'loose_price_rounding', value: { step: 0.5 }, description: null, updated_at: '' },
          { key: 'customer_return_window_days', value: { days: 7 }, description: null, updated_at: '' },
          { key: 'block_over_supplier_limit', value: { enabled: false }, description: null, updated_at: '' },
          { key: 'shop_details', value: { name: 'Shop', address: '', phone: '', vat_registration_no: '' }, description: null, updated_at: '' },
          { key: 'receipt_settings', value: { footer: '' }, description: null, updated_at: '' }
        ]
      });
      const putSpy = vi.spyOn(api, 'put').mockResolvedValue({});

      render(<SettingsPage />);
      fireEvent.change(await screen.findByLabelText('VAT rate (%)'), { target: { value: '18' } });
      fireEvent.click(screen.getByLabelText('Prices include VAT'));
      fireEvent.change(screen.getByLabelText('VAT registration no.'), { target: { value: 'VAT-9' } });
      fireEvent.click(screen.getByRole('button', { name: /Save business settings/i }));

      await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(3));
      expect(putSpy).toHaveBeenCalledWith('/settings/tax_rate', { value: { rate: 18 } });
      expect(putSpy).toHaveBeenCalledWith('/settings/prices_include_tax', { value: { enabled: true } });
      expect(putSpy).toHaveBeenCalledWith('/settings/shop_details', {
        value: { name: 'Shop', address: '', phone: '', vat_registration_no: 'VAT-9' }
      });
    });
  });
});
