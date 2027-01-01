import { expiryInYears } from './dates.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  calculatePurchaseLine,
  calculatePurchaseGrandTotal,
  monthInputToExpiryDate
} from '../utils/purchaseMath.js';
import { AppShell } from '../components/AppShell.js';
import { ProductsPage } from '../pages/ProductsPage.js';
import { StockPage } from '../pages/StockPage.js';
import * as AuthContextModule from '../context/AuthContext.js';
import { api, ApiError } from '../utils/api.js';
import { UserRole } from '../types/auth.js';

vi.mock('../utils/api.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/api.js')>('../utils/api.js');
  return {
    ...actual,
    api: {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn()
    },
    getAccessToken: vi.fn(() => 'mock-token')
  };
});

describe('Step 8 Back-Office UI & Math Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.pushState({}, '', '/pos');
  });

  describe('Purchase Form Math (Decimal.js)', () => {
    it('rounds unit cost to 4 dp and computes exact line total and grand total', () => {
      const refDate = new Date('2026-12-02T00:00:00Z');
      const line1 = calculatePurchaseLine(
        {
          packsReceived: '1',
          packSize: '30',
          packCost: '1000',
          mrp: '40.00',
          expiryDate: '2028-12-31',
          batchNo: 'B1'
        },
        refDate
      );
      expect(line1.quantity).toBe('30.00');
      expect(line1.unitCostPrice).toBe('33.3333');
      expect(line1.lineTotal).toBe('1000.00');
      expect(line1.warnings).toEqual([]);

      const grandTotal = calculatePurchaseGrandTotal([
        { packsReceived: 1, packSize: 30, packCost: 1000, mrp: 40, expiryDate: expiryInYears(2) },
        { packsReceived: 2, packSize: 10, packCost: 250.5, mrp: 30, expiryDate: expiryInYears(2) }
      ]);
      expect(grandTotal).toBe('1501.00');
    });

    it('emits warnings for MRP below unit cost, expiry < 90 days, and expired batches', () => {
      const refDate = new Date('2026-12-02T00:00:00Z');
      const nearExpiry = calculatePurchaseLine(
        {
          packsReceived: 1,
          packSize: 10,
          packCost: 500,
          mrp: 45,
          expiryDate: '2027-01-15',
          batchNo: 'NEAR-1'
        },
        refDate
      );
      expect(nearExpiry.warnings.some((w) => w.includes('below computed unit cost'))).toBe(true);
      expect(nearExpiry.warnings.some((w) => w.includes('expires within'))).toBe(true);
      expect(nearExpiry.isExpired).toBe(false);

      const expired = calculatePurchaseLine(
        {
          packsReceived: 1,
          packSize: 10,
          packCost: 100,
          mrp: 20,
          expiryDate: '2026-11-30',
          batchNo: 'EXP-1'
        },
        refDate
      );
      expect(expired.isExpired).toBe(true);
      expect(expired.warnings.some((w) => w.includes('already expired'))).toBe(true);
      expect(monthInputToExpiryDate('2027-02')).toBe('2027-02-28');
    });
  });

  describe('Role-Based Navigation & Route Guard (AppShell)', () => {
    const mockUser = (role: UserRole) => {
      vi.spyOn(AuthContextModule, 'useAuth').mockReturnValue({
        user: {
          id: 'u-1',
          username: role,
          fullName: `${role} User`,
          role,
          isActive: true,
          mustChangePassword: false
        },
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn(),
        token: 'mock-token'
      });
    };

    it('shows all routes to Owner and blocks Pharmacist from /users (403)', () => {
      mockUser('owner');
      const { unmount } = render(<AppShell />);
      expect(screen.getByText('Products')).toBeInTheDocument();
      expect(screen.getByText('Users')).toBeInTheDocument();
      expect(screen.getByText('Settings')).toBeInTheDocument();
      expect(screen.getByText('Audit Logs')).toBeInTheDocument();
      unmount();

      mockUser('pharmacist');
      window.history.pushState({}, '', '/users');
      render(<AppShell />);
      expect(screen.queryByText('Users')).not.toBeInTheDocument();
      expect(screen.getByText('Products')).toBeInTheDocument();
      expect(screen.getByText(/403 — Access Denied/i)).toBeInTheDocument();
    });

    it('restricts Cashier to POS/Sales only and renders 403 on back-office routes & 404 on unknown routes', () => {
      mockUser('cashier');
      window.history.pushState({}, '', '/products');
      const { unmount } = render(<AppShell />);
      expect(screen.queryByText('Products')).not.toBeInTheDocument();
      expect(screen.queryByText('Suppliers')).not.toBeInTheDocument();
      expect(screen.getByText(/403 — Access Denied/i)).toBeInTheDocument();
      unmount();

      window.history.pushState({}, '', '/unknown-page-xyz');
      render(<AppShell />);
      expect(screen.getByText(/404 — Page Not Found/i)).toBeInTheDocument();
    });
  });

  describe('Product Form Validation & Error Mapping', () => {
    it('validates required product name and maps BARCODE_EXISTS cleanly', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ total: 0, products: [] });
      render(<ProductsPage />);
      await waitFor(() => expect(api.get).toHaveBeenCalled());

      fireEvent.click(screen.getByRole('button', { name: /New Product/i }));
      fireEvent.click(screen.getByRole('button', { name: /Save Product/i }));
      expect(screen.getByText('Product name is required.')).toBeInTheDocument();
      expect(api.post).not.toHaveBeenCalled();

      fireEvent.change(screen.getByPlaceholderText(/e.g. Panadol 500mg/i), {
        target: { value: 'Duplicate Item' }
      });
      vi.mocked(api.post).mockRejectedValueOnce(
        new ApiError(409, "Product with barcode '12345' already exists", 'BARCODE_EXISTS', { raw: 'details' })
      );
      fireEvent.click(screen.getByRole('button', { name: /Save Product/i }));

      await waitFor(() =>
        expect(screen.getByText("Product with barcode '12345' already exists")).toBeInTheDocument()
      );
    });
  });

  describe('Stock Adjustment Reason & Owner-Approval Rules', () => {
    it('enforces minimum 3-char reason and displays OWNER_APPROVAL_REQUIRED message', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ products: [] });
      render(<StockPage />);
      await waitFor(() => expect(api.get).toHaveBeenCalled());

      fireEvent.click(screen.getByRole('button', { name: /New Adjustment/i }));
      fireEvent.change(screen.getByPlaceholderText('Batch UUID'), {
        target: { value: '11111111-1111-1111-1111-111111111111' }
      });
      const dialog = screen.getByRole('dialog');
      const qtyInput = dialog.querySelector('input[type="number"]') as HTMLInputElement;
      fireEvent.change(qtyInput, { target: { value: '-5' } });
      const reasonInput = dialog.querySelector('textarea') as HTMLTextAreaElement;
      fireEvent.change(reasonInput, { target: { value: 'ab' } });

      fireEvent.click(screen.getByRole('button', { name: /Submit Adjustment/i }));
      expect(screen.getByText(/Reason is mandatory and must be at least 3 characters/i)).toBeInTheDocument();
      expect(api.post).not.toHaveBeenCalled();

      fireEvent.change(reasonInput, { target: { value: 'Damaged bottle in storage' } });
      vi.mocked(api.post).mockRejectedValueOnce(
        new ApiError(
          403,
          'Adjustment value of Rs. 9000.00 exceeds the threshold of Rs. 5000.00. Owner approval is required.',
          'OWNER_APPROVAL_REQUIRED'
        )
      );
      fireEvent.click(screen.getByRole('button', { name: /Submit Adjustment/i }));
      await waitFor(() =>
        expect(screen.getByText(/exceeds the threshold.*Owner approval is required/i)).toBeInTheDocument()
      );
    });

    it('shows Opening Stock Import tab to Owner only and runs dry-run preview', async () => {
      vi.spyOn(AuthContextModule, 'useAuth').mockReturnValue({
        user: {
          id: 'u-owner',
          username: 'admin',
          fullName: 'Owner',
          role: 'owner',
          isActive: true,
          mustChangePassword: false
        },
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn(),
        token: 'mock-token'
      });
      vi.mocked(api.get).mockResolvedValueOnce({ products: [] });
      render(<StockPage />);
      await waitFor(() => expect(api.get).toHaveBeenCalled());

      fireEvent.click(screen.getByRole('button', { name: /Opening Stock Import/i }));
      fireEvent.change(screen.getByPlaceholderText(/barcode,batch_no,expiry_date/i), {
        target: { value: 'barcode,batch_no,expiry_date,quantity,cost_price,mrp\n123,B1,2028-12-31,10,5,10' }
      });
      vi.mocked(api.post).mockResolvedValueOnce({
        dryRun: true,
        totalRows: 1,
        validCount: 1,
        errorCount: 0,
        warningCount: 0,
        previewRows: [{ rowNumber: 2, productName: 'Panadol', batchNo: 'B1', expiryDate: '2028-12-31', quantity: '10.00', costPrice: '5.0000', mrp: '10.00' }],
        errors: []
      });
      fireEvent.click(screen.getByRole('button', { name: /Dry-Run Preview/i }));
      await waitFor(() => expect(screen.getByText('Panadol')).toBeInTheDocument());
    });
  });
});
