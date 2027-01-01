export interface BatchDetail {
  id: string;
  batchNo: string;
  expiryDate: string;
  mrp: string | number;
  initialQuantity: string | number;
  currentQuantity: string | number;
  isExpired?: boolean;
  /** The server's selling rule: in stock, not expired (the expiry date counts as expired), minimum shelf life met. */
  isSellable?: boolean;
  /** Step 8c: price of one pack from the server: the batch pack price as entered (else MRP per unit x pack size). */
  packPrice?: string | null;
  /** Step 8c: server-computed price of one loose unit (null when pack size is 1). */
  loosePrice?: string | null;
  costPrice?: string | number; // Only for owner / pharmacist
  supplierName?: string;       // Only for owner / pharmacist
}

export interface ProductSearchResult {
  id: string;
  name: string;
  genericName?: string | null;
  barcode?: string | null;
  category: string;
  unit: string;
  packSize: number;
  isRxRequired: boolean;
  reorderLevel: number;
  isActive: boolean;
  totalStock: number | string;
  expiredQuantity: number | string;
  activeBatchCount: number;
  minMrp: number | string | null;
  maxMrp: number | string | null;
}

export type SellMode = 'pack' | 'loose';

export interface CartItem {
  productId: string;
  productName: string;
  genericName?: string | null;
  barcode?: string | null;
  unit: string;
  packSize: number;
  isRxRequired: boolean;
  allowFractionalQty?: boolean;
  /** Step 8c: 'pack' (quantity = packs) or 'loose' (quantity = single units). Pack size 1 is always 'pack'. */
  sellMode?: SellMode;
  /** Price of one pack and of one loose unit, from the server. */
  packPrice?: string | null;
  loosePrice?: string | null;
  isTaxable?: boolean;
  /** In the entered unit (packs or loose units). */
  quantity: number;
  unitPrice: string; // Price per entered unit (pack price or loose price)
  discountType: 'percent' | 'amount';
  discountValue: number; // e.g. 5% or Rs. 10.00
  discountAmount: string; // Calculated discount amount in Rs.
  lineTotal: string; // Gross minus discount
  availableStock: number;
  nearestExpiryDate?: string | null;
  /** From the server: names stock that was passed over (expired) and the batch used instead. */
  stockNotice?: string | null;
  batches?: BatchDetail[];
}

export interface Customer {
  id: string;
  name: string;
  phone?: string | null;
  creditBalance: number | string;
  creditLimit: number | string;
  isActive: boolean;
}

export interface PaymentEntry {
  type: 'cash' | 'card' | 'bank_transfer' | 'credit';
  amount: number;
  referenceNo?: string;
}

export interface CartPreviewTotals {
  grossSubtotal: string;
  lineDiscountsSum: string;
  billDiscount: string;
  billDiscountPercent: string;
  totalDiscount: string;
  totalDiscountPercent: string;
  netSubtotal: string;
  taxRate: number;
  taxAmount: string;
  grandTotal: string;
  itemCount: number;
  totalUnits: string;
}

export interface HoldBillItem {
  id?: string;
  productId: string;
  productName: string;
  genericName?: string | null;
  barcode?: string | null;
  unit: string;
  quantity: number;
  sellMode?: SellMode;
  packSize?: number;
  currentMrp: number | string;
  heldPrice?: number | string;
  availableStock: number | string;
  isStockAvailable: boolean;
  stockNotice?: string | null;
  priceChanged?: boolean;
}

export interface HoldBill {
  id: string;
  holdNo: string;
  customerName?: string | null;
  customerPhone?: string | null;
  notes?: string | null;
  status: 'held' | 'resumed' | 'discarded';
  itemCount: number;
  estimatedTotal: number | string;
  allStockAvailable?: boolean;
  items?: HoldBillItem[];
  createdAt: string;
}

export interface ReceiptItem {
  id: string;
  productName: string;
  genericName?: string | null;
  batchNo: string;
  expiryDate: string;
  quantity: string | number;
  unitPrice: string | number;
  discountAmount: string | number;
  lineTotal: string | number;
}

export interface ReceiptPayment {
  type: string;
  amount: string | number;
  referenceNo?: string | null;
}

export interface ReceiptData {
  saleId: string;
  billNo: string;
  createdAt: string;
  cashierName: string;
  customerName?: string | null;
  customerPhone?: string | null;
  patientName?: string | null;
  doctorName?: string | null;
  notes?: string | null;
  subtotal: string | number;
  discountAmount: string | number;
  taxAmount: string | number;
  totalAmount: string | number;
  paidAmount: string | number;
  tenderedAmount: string | number;
  changeAmount: string | number;
  balanceDue: string | number;
  paymentStatus: string;
  status: string;
  isDuplicate: boolean;
  reprintCount: number;
  items: ReceiptItem[];
  payments: ReceiptPayment[];
  shopDetails: {
    name: string;
    email?: string;
    phone?: string;
    address?: string;
    registrationNo?: string;
  };
  receiptSettings: {
    header?: string;
    tagline?: string;
    footer?: string;
    showBatchNo?: boolean;
    showGenericName?: boolean;
  };
}

export interface SaleSummary {
  id: string;
  billNo: string;
  totalAmount: string | number;
  paidAmount: string | number;
  balanceDue: string | number;
  paymentStatus: string;
  status: 'completed' | 'voided';
  customerName?: string | null;
  customerId?: string | null;
  cashierName: string;
  itemCount: number;
  createdAt: string;
  voidReason?: string | null;
  voidedAt?: string | null;
  hasReturns?: boolean;
}

export interface SalesReturnItemInput {
  saleItemId: string;
  quantity: number;
  isDamaged?: boolean;
  reason?: string;
}

export interface SalesReturnItem {
  id: string;
  saleItemId: string;
  productId: string;
  productName: string;
  batchId: string;
  batchNo: string;
  quantity: number;
  refundUnitPrice: number;
  lineTotal: number;
  isDamaged: boolean;
  isRestocked: boolean;
  unitCostPrice?: number;
}

export interface SalesReturn {
  id: string;
  returnNo: string;
  originalSaleId: string;
  refundAmount: number;
  refundPaymentType: 'cash' | 'card' | 'credit';
  reason: string;
  processedBy: string;
  businessDate: string;
  createdAt: string;
  items: SalesReturnItem[];
}

export interface CustomerPayment {
  id: string;
  customerId: string;
  paymentNo: string;
  amount: number | string;
  paymentMethod: 'cash' | 'card' | 'bank_transfer' | 'cheque';
  referenceNo?: string | null;
  notes?: string | null;
  allowOverpayment: boolean;
  businessDate: string;
  createdAt: string;
  customer?: {
    id: string;
    name: string;
    phone?: string;
  };
}

export interface DayEndCloseReport {
  businessDate: string;
  isClosed: boolean;
  status: 'open' | 'closed';
  openingFloat: number;
  salesSummary: {
    cash: number;
    card: number;
    transfer: number;
    credit: number;
    total: number;
  };
  refundsSummary: {
    cash: number;
    card: number;
    credit: number;
    total: number;
  };
  customerRepayments: {
    cash: number;
    total: number;
  };
  supplierPayouts: number;
  totalDiscounts: number;
  voidsSummary: {
    count: number;
    total: number;
  };
  expectedCash: number;
  countedCash?: number;
  cashVariance?: number;
  notes?: string;
  closedAt?: string;
  closedBy?: {
    id: string;
    username: string;
    role: string;
  };
}
