import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { CartItem, Customer, CartPreviewTotals, ProductSearchResult, HoldBill, SellMode } from '../types/pos.js';
import { baseUnitsOf, calculateCartTotals, calculateItemLine } from '../utils/cartMath.js';
import Decimal from 'decimal.js';
import { loadCartState, saveCartState, clearCartState } from '../utils/storage.js';
import { api } from '../utils/api.js';

interface PosContextType {
  items: CartItem[];
  customer: Customer | null;
  billDiscount: number;
  doctorName: string;
  patientName: string;
  notes: string;
  idempotencyKey: string | null;
  totals: CartPreviewTotals;
  taxRate: number;
  pricesIncludeTax: boolean;
  hasRxItems: boolean;
  /** Step 8c: switch a line between whole packs and loose units (pack size > 1 only). */
  setItemSellMode: (productId: string, mode: SellMode) => Promise<{ success: boolean; message?: string }>;
  addItem: (product: ProductSearchResult, quantity?: number) => Promise<{ success: boolean; message?: string }>;
  updateItemQty: (productId: string, newQty: number) => { success: boolean; message?: string };
  updateItemDiscount: (productId: string, discountType: 'percent' | 'amount', discountValue: number) => void;
  removeItem: (productId: string) => void;
  setBillDiscount: (amount: number) => void;
  setCustomer: (customer: Customer | null) => void;
  setRxDetails: (doctor: string, patient: string) => void;
  setNotes: (notes: string) => void;
  clearCart: () => void;
  getOrCreateIdempotencyKey: () => string;
  resetIdempotencyKey: () => void;
  loadHeldBillIntoCart: (holdBill: HoldBill) => void;
  priceChangeWarning: string | null;
  setPriceChangeWarning: (w: string | null) => void;
}

const PosContext = createContext<PosContextType | undefined>(undefined);

/** The server decides; `isSellable` is missing only on an older server. */
const canSell = (b: any) => b.isSellable ?? (!b.isExpired && Number(b.currentQuantity) > 0);

export const PosProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initial = useMemo(() => loadCartState(), []);

  const [items, setItems] = useState<CartItem[]>(initial.items);
  const [customer, setCustomerState] = useState<Customer | null>(initial.customer);
  const [billDiscount, setBillDiscountState] = useState<number>(initial.billDiscount);
  const [doctorName, setDoctorNameState] = useState<string>(initial.doctorName || '');
  const [patientName, setPatientNameState] = useState<string>(initial.patientName || '');
  const [notes, setNotesState] = useState<string>(initial.notes || '');
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(initial.idempotencyKey);
  const [taxRate, setTaxRate] = useState<number>(0.0);
  const [pricesIncludeTax, setPricesIncludeTax] = useState<boolean>(false);

  // Till settings (VAT rate, inclusive/exclusive). Readable by every role; no cost data.
  useEffect(() => {
    let cancelled = false;
    api
      .get<{ taxRate?: string; pricesIncludeTax?: boolean }>('/settings/pos-config')
      .then((cfg) => {
        if (cancelled || !cfg) return;
        const rate = Number(cfg.taxRate);
        if (Number.isFinite(rate)) setTaxRate(rate);
        setPricesIncludeTax(cfg.pricesIncludeTax === true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const [priceChangeWarning, setPriceChangeWarning] = useState<string | null>(null);

  // Invalidate idempotency key whenever cart content changes
  const invalidateIdempotencyKey = useCallback(() => {
    setIdempotencyKey(null);
  }, []);

  // Save to sessionStorage whenever cart changes
  useEffect(() => {
    saveCartState({
      items,
      billDiscount,
      customer,
      idempotencyKey,
      doctorName,
      patientName,
      notes
    });
  }, [items, billDiscount, customer, idempotencyKey, doctorName, patientName, notes]);

  // Running totals preview strictly using Decimal.js
  const totals = useMemo(() => {
    // Inclusive VAT is already inside the prices: the preview adds nothing on top.
    return calculateCartTotals(items, billDiscount, pricesIncludeTax ? 0 : taxRate);
  }, [items, billDiscount, taxRate, pricesIncludeTax]);

  const hasRxItems = useMemo(() => {
    return items.some((i) => i.isRxRequired);
  }, [items]);

  const getOrCreateIdempotencyKey = useCallback((): string => {
    if (idempotencyKey) {
      return idempotencyKey;
    }
    const newKey = crypto.randomUUID();
    setIdempotencyKey(newKey);
    return newKey;
  }, [idempotencyKey]);

  const resetIdempotencyKey = useCallback(() => {
    setIdempotencyKey(crypto.randomUUID());
  }, []);

  const addItem = useCallback(
    async (product: ProductSearchResult, quantity: number = 1): Promise<{ success: boolean; message?: string }> => {
      const availableStock = Number(product.totalStock || 0);
      if (availableStock <= 0) {
        return { success: false, message: `Product '${product.name}' is out of stock.` };
      }

      // Check if already in cart
      const existingIndex = items.findIndex((i) => i.productId === product.id);
      if (existingIndex >= 0) {
        const current = items[existingIndex];
        const nextQty = current.quantity + quantity;
        if (baseUnitsOf(current, nextQty) > availableStock) {
          return {
            success: false,
            message: `Cannot add more. Only ${availableStock} units available in stock.`
          };
        }

        const calculated = calculateItemLine(nextQty, current.unitPrice, current.discountType, current.discountValue);
        const updated = [...items];
        updated[existingIndex] = {
          ...current,
          quantity: nextQty,
          discountAmount: calculated.discountAmount,
          lineTotal: calculated.lineTotal
        };

        setItems(updated);
        invalidateIdempotencyKey();
        return { success: true };
      }

      // Fetch fresh details with active batches from server
      let nearestExpiry: string | null = null;
      let unitPrice = '0.00';
      let batches: any[] = [];
      let allowFractionalQty = false;
      let packPrice: string | null = null;
      let loosePrice: string | null = null;
      let isTaxable = true;
      let stockNotice: string | null = null;
      const packSize = Math.max(1, Number(product.packSize || 1));

      try {
        const prodRes = await api.get<{ product: any }>(`/products/${product.id}`);
        const p = prodRes?.product;
        if (p) {
          allowFractionalQty = Boolean(p.allowFractionalQty || p.allow_fractional_qty);
          isTaxable = p.isTaxable !== false;
          batches = p.batches || [];
          stockNotice = p.stockNotice || null;

          // Nearest expiry among the batches that can be sold
          const validBatches = batches.filter(canSell);
          if (validBatches.length > 0) {
            nearestExpiry = validBatches[0].expiryDate;
            unitPrice = String(validBatches[0].mrp);
            packPrice = validBatches[0].packPrice != null ? String(validBatches[0].packPrice) : null;
            loosePrice = validBatches[0].loosePrice != null ? String(validBatches[0].loosePrice) : null;
          } else if (p.minMrp) {
            unitPrice = String(p.minMrp);
          }
        } else if (product.minMrp) {
          unitPrice = String(product.minMrp);
        }
      } catch (err) {
        console.warn('Failed to fetch full product details, falling back to search summary:', err);
        unitPrice = product.minMrp ? String(product.minMrp) : '0.00';
      }

      // Default: whole packs. The pack price comes from the server; older servers only send the
      // MRP per unit, so fall back to MRP x pack size.
      if (!packPrice) packPrice = new Decimal(unitPrice || 0).times(packSize).toFixed(2);
      let sellMode: SellMode = 'pack';
      let initialQty = quantity;
      if (packSize > 1 && quantity * packSize > availableStock) {
        if (!loosePrice) {
          return { success: false, message: `Only ${availableStock} ${product.unit}s in stock: less than one pack.` };
        }
        sellMode = 'loose'; // less than a pack left: offer loose units
        initialQty = Math.min(quantity, availableStock);
      } else if (packSize <= 1) {
        initialQty = Math.min(quantity, availableStock);
      }
      unitPrice = sellMode === 'loose' ? String(loosePrice) : packPrice;
      const calculated = calculateItemLine(initialQty, unitPrice, 'percent', 0);

      const newItem: CartItem = {
        productId: product.id,
        productName: product.name,
        genericName: product.genericName,
        barcode: product.barcode,
        unit: product.unit,
        packSize: product.packSize || 1,
        isRxRequired: product.isRxRequired,
        allowFractionalQty,
        sellMode,
        packPrice,
        loosePrice: packSize > 1 ? loosePrice : null,
        isTaxable,
        quantity: initialQty,
        unitPrice,
        discountType: 'percent',
        discountValue: 0,
        discountAmount: calculated.discountAmount,
        lineTotal: calculated.lineTotal,
        availableStock,
        nearestExpiryDate: nearestExpiry,
        stockNotice,
        batches
      };

      setItems((prev) => [...prev, newItem]);
      invalidateIdempotencyKey();
      return { success: true };
    },
    [items, invalidateIdempotencyKey]
  );

  const updateItemQty = useCallback(
    (productId: string, newQty: number): { success: boolean; message?: string } => {
      const idx = items.findIndex((i) => i.productId === productId);
      if (idx < 0) return { success: false, message: 'Item not in cart' };

      const item = items[idx];
      if (newQty <= 0) {
        // Remove item if quantity reduced to 0
        setItems((prev) => prev.filter((i) => i.productId !== productId));
        invalidateIdempotencyKey();
        return { success: true };
      }

      if (!item.allowFractionalQty && !Number.isInteger(newQty)) {
        return { success: false, message: `Product '${item.productName}' requires integer quantity.` };
      }

      if (item.sellMode !== 'loose' && Number(item.packSize || 1) > 1 && !Number.isInteger(newQty)) {
        return { success: false, message: `Sell whole packs of '${item.productName}', or switch the line to loose.` };
      }

      if (baseUnitsOf(item, newQty) > item.availableStock) {
        return {
          success: false,
          message: `Requested quantity (${newQty}${item.sellMode === 'pack' && Number(item.packSize) > 1 ? ' packs' : ''}) exceeds available stock (${item.availableStock} units).`
        };
      }

      const calculated = calculateItemLine(newQty, item.unitPrice, item.discountType, item.discountValue);
      const updated = [...items];
      updated[idx] = {
        ...item,
        quantity: newQty,
        discountAmount: calculated.discountAmount,
        lineTotal: calculated.lineTotal
      };

      setItems(updated);
      invalidateIdempotencyKey();
      return { success: true };
    },
    [items, invalidateIdempotencyKey]
  );

  const updateItemDiscount = useCallback(
    (productId: string, discountType: 'percent' | 'amount', discountValue: number) => {
      const idx = items.findIndex((i) => i.productId === productId);
      if (idx < 0) return;

      const item = items[idx];
      const safeVal = Math.max(0, discountValue);
      const calculated = calculateItemLine(item.quantity, item.unitPrice, discountType, safeVal);

      const updated = [...items];
      updated[idx] = {
        ...item,
        discountType,
        discountValue: safeVal,
        discountAmount: calculated.discountAmount,
        lineTotal: calculated.lineTotal
      };

      setItems(updated);
      invalidateIdempotencyKey();
    },
    [items, invalidateIdempotencyKey]
  );

  const setItemSellMode = useCallback(
    async (productId: string, mode: SellMode): Promise<{ success: boolean; message?: string }> => {
      const item = items.find((i) => i.productId === productId);
      if (!item) return { success: false, message: 'Item not in cart' };
      if (Number(item.packSize || 1) <= 1 && mode === 'loose') {
        return { success: false, message: `'${item.productName}' is not sold loose (pack size 1).` };
      }
      if ((item.sellMode ?? 'pack') === mode) return { success: true };

      let { packPrice, loosePrice } = item;
      if ((mode === 'pack' && !packPrice) || (mode === 'loose' && !loosePrice)) {
        try {
          const res = await api.get<{ product: any }>(`/products/${productId}`);
          const b = (res?.product?.batches || []).find(canSell);
          packPrice = b?.packPrice != null ? String(b.packPrice) : packPrice;
          loosePrice = b?.loosePrice != null ? String(b.loosePrice) : loosePrice;
        } catch {
          // handled below
        }
      }
      const price = mode === 'pack' ? packPrice : loosePrice;
      if (!price) return { success: false, message: 'Price not available. Try again.' };

      // Keep the same number of units on screen, capped by stock.
      let qty = Math.max(1, Math.floor(item.quantity));
      if (baseUnitsOf({ ...item, sellMode: mode }, qty) > item.availableStock) {
        qty = mode === 'pack' ? Math.floor(item.availableStock / Number(item.packSize)) : Math.floor(item.availableStock);
      }
      if (qty <= 0) return { success: false, message: 'Not enough stock for a full pack.' };

      const calculated = calculateItemLine(qty, price, item.discountType, item.discountValue);
      setItems((prev) =>
        prev.map((i) =>
          i.productId === productId
            ? {
                ...i,
                sellMode: mode,
                packPrice,
                loosePrice,
                quantity: qty,
                unitPrice: price,
                discountAmount: calculated.discountAmount,
                lineTotal: calculated.lineTotal
              }
            : i
        )
      );
      invalidateIdempotencyKey();
      return { success: true };
    },
    [items, invalidateIdempotencyKey]
  );

  const removeItem = useCallback(
    (productId: string) => {
      setItems((prev) => prev.filter((i) => i.productId !== productId));
      invalidateIdempotencyKey();
    },
    [invalidateIdempotencyKey]
  );

  const setBillDiscount = useCallback(
    (amount: number) => {
      setBillDiscountState(Math.max(0, amount));
      invalidateIdempotencyKey();
    },
    [invalidateIdempotencyKey]
  );

  const setCustomer = useCallback(
    (c: Customer | null) => {
      setCustomerState(c);
      invalidateIdempotencyKey();
    },
    [invalidateIdempotencyKey]
  );

  const setRxDetails = useCallback(
    (doctor: string, patient: string) => {
      setDoctorNameState(doctor);
      setPatientNameState(patient);
      invalidateIdempotencyKey();
    },
    [invalidateIdempotencyKey]
  );

  const setNotes = useCallback(
    (n: string) => {
      setNotesState(n);
      invalidateIdempotencyKey();
    },
    [invalidateIdempotencyKey]
  );

  const clearCart = useCallback(() => {
    setItems([]);
    setCustomerState(null);
    setBillDiscountState(0);
    setDoctorNameState('');
    setPatientNameState('');
    setNotesState('');
    setIdempotencyKey(null);
    clearCartState();
  }, []);

  const loadHeldBillIntoCart = useCallback(
    (holdBill: HoldBill) => {
      if (!holdBill.items || holdBill.items.length === 0) return;

      const newItems: CartItem[] = holdBill.items.map((hi) => {
        const qty = Number(hi.quantity);
        // Held lines are priced per entered unit (pack or loose) by the server.
        const price = String(hi.currentMrp);
        const calculated = calculateItemLine(qty, price, 'percent', 0);
        const sellMode: SellMode = hi.sellMode === 'loose' ? 'loose' : 'pack';

        return {
          productId: hi.productId,
          productName: hi.productName,
          genericName: hi.genericName,
          barcode: hi.barcode,
          unit: hi.unit,
          packSize: Number(hi.packSize || 1),
          isRxRequired: false,
          allowFractionalQty: false,
          sellMode,
          packPrice: sellMode === 'pack' ? price : null,
          loosePrice: sellMode === 'loose' ? price : null,
          quantity: qty,
          unitPrice: price,
          discountType: 'percent',
          discountValue: 0,
          discountAmount: calculated.discountAmount,
          lineTotal: calculated.lineTotal,
          availableStock: Number(hi.availableStock || 0),
          stockNotice: hi.stockNotice || null
        };
      });

      setItems(newItems);

      const changedItems = holdBill.items.filter((hi) => hi.priceChanged);
      if (changedItems.length > 0) {
        setPriceChangeWarning(
          `Price update warning: Retail prices have changed since this bill was held for: ${changedItems.map((i) => `${i.productName} (held: Rs. ${Number(i.heldPrice || 0).toFixed(2)}, current: Rs. ${Number(i.currentMrp).toFixed(2)})`).join(', ')}.`
        );
      } else {
        setPriceChangeWarning(null);
      }

      if (holdBill.customerName) {
        setCustomerState({
          id: '',
          name: holdBill.customerName,
          phone: holdBill.customerPhone || null,
          creditBalance: 0,
          creditLimit: 0,
          isActive: true
        });
      }
      setNotesState(holdBill.notes || '');
      invalidateIdempotencyKey();
    },
    [invalidateIdempotencyKey]
  );

  return (
    <PosContext.Provider
      value={{
        items,
        customer,
        billDiscount,
        doctorName,
        patientName,
        notes,
        idempotencyKey,
        totals,
        taxRate,
        pricesIncludeTax,
        hasRxItems,
        setItemSellMode,
        addItem,
        updateItemQty,
        updateItemDiscount,
        removeItem,
        setBillDiscount,
        setCustomer,
        setRxDetails,
        setNotes,
        clearCart,
        getOrCreateIdempotencyKey,
        resetIdempotencyKey,
        loadHeldBillIntoCart,
        priceChangeWarning,
        setPriceChangeWarning
      }}
    >
      {children}
    </PosContext.Provider>
  );
};

export function usePos() {
  const ctx = useContext(PosContext);
  if (!ctx) {
    throw new Error('usePos must be used within a PosProvider');
  }
  return ctx;
}
