import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ReturnModal } from '../components/ReturnModal.js';
import { CustomerRepaymentDialog } from '../components/CustomerRepaymentDialog.js';
import { DayEndCloseView } from '../components/DayEndCloseView.js';
import * as AuthModule from '../context/AuthContext.js';
import { api } from '../utils/api.js';

describe('Step 7 Frontend Component & Invariant Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================================
  // Suite 1: ReturnModal Tests
  // ============================================================================
  describe('ReturnModal Component', () => {
    const mockSale = {
      id: 'sale-uuid-1',
      billNo: 'INV-20261115-0001',
      totalAmount: 1000,
      paidAmount: 1000,
      balanceDue: 0,
      paymentStatus: 'paid',
      status: 'completed' as const,
      customerName: 'Sunil Shantha',
      customerId: 'cust-uuid-1',
      cashierName: 'Cashier User',
      itemCount: 2,
      createdAt: '2026-11-15T10:00:00Z'
    };

    const mockSaleDetails = {
      id: 'sale-uuid-1',
      billNo: 'INV-20261115-0001',
      subtotal: '1000.00',
      discountAmount: '0.00',
      totalAmount: '1000.00',
      customerId: 'cust-uuid-1',
      items: [
        {
          id: 'item-1',
          productName: 'Paracetamol 500mg',
          batchNo: 'B-001',
          quantity: 10,
          lineTotal: '500.00',
          isRxRequired: false
        },
        {
          id: 'item-2',
          productName: 'Amoxicillin 500mg',
          batchNo: 'B-002',
          quantity: 5,
          lineTotal: '500.00',
          isRxRequired: true
        }
      ]
    };

    it('loads sale items, calculates refund preview, and blocks cashier from returning Rx items', async () => {
      vi.spyOn(AuthModule, 'useAuth').mockReturnValue({
        user: { id: 'u1', username: 'cashier', fullName: 'Cashier User', role: 'cashier', isActive: true },
        token: 'token',
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn()
      });

      vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
        if (url.includes('/returns')) return { returns: [] };
        return { sale: mockSaleDetails };
      });

      render(
        <ReturnModal
          isOpen={true}
          onClose={vi.fn()}
          sale={mockSale}
          onReturnSuccess={vi.fn()}
        />
      );

      // Wait for items to load
      await waitFor(() => {
        expect(screen.getByText('Paracetamol 500mg')).toBeInTheDocument();
        expect(screen.getByText('Amoxicillin 500mg')).toBeInTheDocument();
      });

      // Enter return quantity of 2 for Amoxicillin (Rx item)
      const qtyInputs = screen.getAllByPlaceholderText('0');
      fireEvent.change(qtyInputs[1], { target: { value: '2' } });

      // Cashier attempting to return Rx item triggers Rx authorization warning
      expect(screen.getByText(/Prescription \(Rx\) item return requires Pharmacist or Owner/i)).toBeInTheDocument();

      // Confirm button must be disabled for cashier on Rx item
      const submitBtn = screen.getByRole('button', { name: /Confirm Refund/i });
      expect(submitBtn).toBeDisabled();
    });

    it('allows pharmacist to submit return with reason and chosen refund method', async () => {
      vi.spyOn(AuthModule, 'useAuth').mockReturnValue({
        user: { id: 'u2', username: 'pharmacist', fullName: 'Pharm User', role: 'pharmacist', isActive: true },
        token: 'token',
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn()
      });

      vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
        if (url.includes('/returns')) return { returns: [] };
        return { sale: mockSaleDetails };
      });

      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
        salesReturn: {
          id: 'ret-1',
          returnNo: 'RET-20261115-0001',
          originalSaleId: mockSale.id,
          refundAmount: 100,
          refundPaymentType: 'cash',
          items: []
        }
      });

      render(
        <ReturnModal
          isOpen={true}
          onClose={vi.fn()}
          sale={mockSale}
          onReturnSuccess={vi.fn()}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('Paracetamol 500mg')).toBeInTheDocument();
      });

      // Return 2 units of Paracetamol (2 * 50 = 100)
      const qtyInputs = screen.getAllByPlaceholderText('0');
      fireEvent.change(qtyInputs[0], { target: { value: '2' } });

      // Enter mandatory return reason
      const reasonBox = screen.getByPlaceholderText(/customer purchased wrong strength/i);
      fireEvent.change(reasonBox, { target: { value: 'Customer returned unneeded packs' } });

      // Select Card refund method
      fireEvent.click(screen.getByRole('button', { name: /Card/i }));

      // Submit return
      const submitBtn = screen.getByRole('button', { name: /Confirm Refund/i });
      expect(submitBtn).toBeEnabled();
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith(
          `/sales/${mockSale.id}/returns`,
          expect.objectContaining({
            refundMethod: 'card',
            reason: 'Customer returned unneeded packs',
            items: [{ saleItemId: 'item-1', quantity: 2, isDamaged: false }]
          })
        );
      });
    });
  });

  // ============================================================================
  // Suite 2: CustomerRepaymentDialog Tests
  // ============================================================================
  describe('CustomerRepaymentDialog Component', () => {
    const mockCustomer = {
      id: 'cust-uuid-9',
      name: 'Kamal Gunaratne',
      phone: '0779988776',
      creditBalance: 500, // Rs. 500 debt
      creditLimit: 5000,
      isActive: true
    };

    it('displays outstanding balance and blocks overpayment unless allowOverpayment is checked', async () => {
      vi.spyOn(AuthModule, 'useAuth').mockReturnValue({
        user: { id: 'u1', username: 'cashier', fullName: 'Cashier User', role: 'cashier', isActive: true },
        token: 'token',
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn()
      });

      const onRepaymentSuccess = vi.fn();

      render(
        <CustomerRepaymentDialog
          isOpen={true}
          onClose={vi.fn()}
          customer={mockCustomer}
          onRepaymentSuccess={onRepaymentSuccess}
        />
      );

      // Displays debt
      expect(screen.getByText(/Current Outstanding Debt:/i)).toBeInTheDocument();
      expect(screen.getByText(/500\.00/i)).toBeInTheDocument();

      // Enter 600 (overpayment without checking allowOverpayment)
      const amountInput = screen.getByPlaceholderText('0.00');
      fireEvent.change(amountInput, { target: { value: '600.00' } });

      const submitBtn = screen.getByRole('button', { name: /Confirm Repayment/i });
      // Button must be disabled until allowOverpayment is checked
      expect(submitBtn).toBeDisabled();

      // Check allowOverpayment
      const overpayCheckbox = screen.getByRole('checkbox', { name: /Allow Overpayment:/i });
      fireEvent.click(overpayCheckbox);
      expect(submitBtn).toBeEnabled();

      const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
        payment: { id: 'pay-1', paymentNo: 'REC-001', amount: 600 },
        customer: { id: mockCustomer.id, name: mockCustomer.name, creditBalance: -100 }
      });

      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith(
          `/customers/${mockCustomer.id}/payments`,
          expect.objectContaining({
            amount: 600,
            paymentMethod: 'cash',
            allowOverpayment: true
          })
        );
      });
    });
  });

  // ============================================================================
  // Suite 3: DayEndCloseView Tests
  // ============================================================================
  describe('DayEndCloseView Component', () => {
    const mockReport = {
      businessDate: '2026-11-15',
      isClosed: false,
      status: 'open' as const,
      openingFloat: 100,
      salesSummary: {
        cash: 500,
        card: 200,
        transfer: 0,
        credit: 100,
        total: 800
      },
      refundsSummary: {
        cash: 50,
        card: 0,
        credit: 0,
        total: 50
      },
      customerRepayments: {
        cash: 100,
        total: 100
      },
      supplierPayouts: 0,
      totalDiscounts: 25,
      voidsSummary: {
        count: 0,
        total: 0
      },
      expectedCash: 650
    };

    it('calculates live expected cash, variance preview, and restricts closing to Owner/Pharmacist', async () => {
      // 1. Cashier view
      vi.spyOn(AuthModule, 'useAuth').mockReturnValue({
        user: { id: 'u1', username: 'cashier', fullName: 'Cashier User', role: 'cashier', isActive: true },
        token: 'token',
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn()
      });

      vi.spyOn(api, 'get').mockResolvedValue({ report: mockReport });

      const { rerender } = render(<DayEndCloseView />);

      await waitFor(() => {
        expect(screen.getByText('Day-End Cash Reconciliation & Close')).toBeInTheDocument();
      });

      // Expected Cash in Drawer formula: 100 (float) + 500 (cash sales) - 50 (cash refunds) + 100 (repayments) = 650.00
      expect(screen.getAllByText(/650\.00/i).length).toBeGreaterThan(0);

      // Cashier should see cashier notice instead of finalize button
      expect(screen.getByText(/Cashier terminal mode: You may verify cash totals/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Finalize & Close Business Day/i })).not.toBeInTheDocument();

      // 2. Pharmacist view
      vi.spyOn(AuthModule, 'useAuth').mockReturnValue({
        user: { id: 'u2', username: 'pharmacist', fullName: 'Pharm User', role: 'pharmacist', isActive: true },
        token: 'token',
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn()
      });

      rerender(<DayEndCloseView />);

      // Pharmacist sees the Finalize button
      const finalizeBtn = screen.getByRole('button', { name: /Finalize & Close Business Day/i });
      expect(finalizeBtn).toBeInTheDocument();

      // Counted cash input
      const countedInput = screen.getByPlaceholderText(/Enter physical cash in drawer/i);
      fireEvent.change(countedInput, { target: { value: '655.00' } });

      // Variance should preview +5.00 (Surplus)
      expect(screen.getByText(/Cash Surplus/i)).toBeInTheDocument();
      expect(screen.getByText(/\+Rs\.\s*5\.00/i)).toBeInTheDocument();
    });
  });
});
