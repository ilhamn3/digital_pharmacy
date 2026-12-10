import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext.js';
import { api } from '../utils/api.js';
import { formatMoney } from '../utils/cartMath.js';
import { SaleSummary, SalesReturn } from '../types/pos.js';
import {
  RotateCcw,
  X,
  AlertCircle,
  AlertTriangle,
  Loader2,
  CheckCircle,
  DollarSign,
  CreditCard,
  UserCheck
} from 'lucide-react';
import Decimal from 'decimal.js';

interface ReturnModalProps {
  isOpen: boolean;
  onClose: () => void;
  sale: SaleSummary | null;
  onReturnSuccess: () => void;
}

interface ReturnEligibility {
  saleBusinessDate: string;
  todayBusinessDate: string;
  daysSinceSale: number;
  windowDays: number;
  isLateReturn: boolean;
  lateReturnAllowedForRole: boolean;
}

interface ItemReturnState {
  saleItemId: string;
  quantity: number;
  isDamaged: boolean;
}

export const ReturnModal: React.FC<ReturnModalProps> = ({
  isOpen,
  onClose,
  sale,
  onReturnSuccess
}) => {
  const { user } = useAuth();
  const isCashier = user?.role === 'cashier';

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [saleDetails, setSaleDetails] = useState<any | null>(null);
  const [existingReturns, setExistingReturns] = useState<SalesReturn[]>([]);
  const [returnItems, setReturnItems] = useState<Record<string, ItemReturnState>>({});
  const [refundMethod, setRefundMethod] = useState<'cash' | 'card' | 'credit'>('cash');
  const [reason, setReason] = useState<string>('');
  const [lateReturnReason, setLateReturnReason] = useState<string>('');
  const [eligibility, setEligibility] = useState<ReturnEligibility | null>(null);

  useEffect(() => {
    if (isOpen && sale) {
      loadSaleData();
    } else {
      resetState();
    }
  }, [isOpen, sale]);

  const resetState = () => {
    setIsLoading(true);
    setIsSubmitting(false);
    setError(null);
    setSuccessMsg(null);
    setSaleDetails(null);
    setExistingReturns([]);
    setReturnItems({});
    setRefundMethod('cash');
    setReason('');
    setLateReturnReason('');
    setEligibility(null);
  };

  const loadSaleData = async () => {
    if (!sale) return;
    setIsLoading(true);
    setError(null);

    // Step 8c: days since the bill (Colombo business dates) and whether this is a late return.
    api
      .get<ReturnEligibility>(`/sales/${sale.id}/return-eligibility`)
      .then((r) => {
        if (r && typeof r.daysSinceSale === 'number' && typeof r.isLateReturn === 'boolean') setEligibility(r);
      })
      .catch(() => undefined);

    try {
      const [saleRes, returnsRes] = await Promise.all([
        api.get<{ sale: any }>(`/sales/${sale.id}`),
        api.get<{ returns: SalesReturn[] }>(`/sales/${sale.id}/returns`)
      ]);

      const detailedSale = saleRes.sale;
      setSaleDetails(detailedSale);
      setExistingReturns(returnsRes.returns || []);

      // Calculate previously returned quantities per saleItemId
      const returnedMap: Record<string, number> = {};
      (returnsRes.returns || []).forEach((ret) => {
        (ret.items || []).forEach((item) => {
          returnedMap[item.saleItemId] = (returnedMap[item.saleItemId] || 0) + Number(item.quantity);
        });
      });

      // Initialize returnItems state
      const initialMap: Record<string, ItemReturnState> = {};
      (detailedSale.items || []).forEach((item: any) => {
        initialMap[item.id] = {
          saleItemId: item.id,
          quantity: 0,
          isDamaged: false
        };
      });
      setReturnItems(initialMap);

      // If customer is attached, default refund method can be cash or credit
      if (!detailedSale.customerId) {
        setRefundMethod('cash');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load sale details');
    } finally {
      setIsLoading(false);
    }
  };

  // Quantity already returned per item across prior return transactions
  const previouslyReturnedMap = useMemo(() => {
    const map: Record<string, number> = {};
    existingReturns.forEach((ret) => {
      (ret.items || []).forEach((item) => {
        map[item.saleItemId] = (map[item.saleItemId] || 0) + Number(item.quantity);
      });
    });
    return map;
  }, [existingReturns]);

  // Handle return qty change for an item
  const handleQtyChange = (saleItemId: string, val: number, maxQty: number) => {
    const safeQty = Math.max(0, Math.min(val, maxQty));
    setReturnItems((prev) => ({
      ...prev,
      [saleItemId]: {
        ...prev[saleItemId],
        quantity: safeQty
      }
    }));
  };

  // Handle toggle damaged
  const handleToggleDamaged = (saleItemId: string) => {
    setReturnItems((prev) => ({
      ...prev,
      [saleItemId]: {
        ...prev[saleItemId],
        isDamaged: !prev[saleItemId]?.isDamaged
      }
    }));
  };

  // Calculate live refund amount preview using exact formula
  const calculatedRefundPreview = useMemo(() => {
    if (!saleDetails) return new Decimal(0);

    const grossSubtotal = new Decimal(saleDetails.subtotal || 0);
    const billDiscount = new Decimal(saleDetails.discountAmount || 0);

    let total = new Decimal(0);

    (saleDetails.items || []).forEach((item: any) => {
      const returnState = returnItems[item.id];
      const returnQty = new Decimal(returnState?.quantity || 0);
      if (returnQty.lte(0)) return;

      const itemLineTotal = new Decimal(item.lineTotal || 0);
      const originalQty = new Decimal(item.quantity || 1);

      // Bill discount share
      const discountShare = grossSubtotal.gt(0)
        ? itemLineTotal.dividedBy(grossSubtotal).times(billDiscount)
        : new Decimal(0);

      // VAT: exclusive bills refund the line's VAT on top; inclusive prices already contain it.
      const lineTax = saleDetails.taxInclusive ? new Decimal(0) : new Decimal(item.taxAmount || 0);
      const netLineTotal = itemLineTotal.minus(discountShare).plus(lineTax);
      const refundUnitPrice = netLineTotal.dividedBy(originalQty);
      const itemRefund = refundUnitPrice.times(returnQty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      total = total.plus(itemRefund);
    });

    return total;
  }, [saleDetails, returnItems]);

  const hasAnyItemsSelected = useMemo(() => {
    return Object.values(returnItems).some((item) => item.quantity > 0);
  }, [returnItems]);

  // Check if any returned item requires Rx authorization
  const hasRxItemSelected = useMemo(() => {
    if (!saleDetails) return false;
    return (saleDetails.items || []).some((item: any) => {
      const ret = returnItems[item.id];
      return ret && ret.quantity > 0 && item.isRxRequired;
    });
  }, [saleDetails, returnItems]);

  const isRxBlockedForCashier = isCashier && hasRxItemSelected;
  const isLate = eligibility?.isLateReturn === true;
  const isLateBlocked = isLate && !eligibility?.lateReturnAllowedForRole;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sale || !hasAnyItemsSelected) {
      setError('Please select at least one item quantity to return.');
      return;
    }

    if (!reason.trim()) {
      setError('A reason for the return is required.');
      return;
    }

    if (isRxBlockedForCashier) {
      setError('Prescription (Rx) item returns must be authorized and processed by a Pharmacist or Owner.');
      return;
    }

    if (isLateBlocked) {
      setError('Late returns can only be accepted by a pharmacist or the owner.');
      return;
    }

    if (isLate && !lateReturnReason.trim()) {
      setError('A reason is required to accept a late return.');
      return;
    }

    setIsSubmitting(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const itemsPayload = Object.values(returnItems)
        .filter((i) => i.quantity > 0)
        .map((i) => ({
          saleItemId: i.saleItemId,
          quantity: i.quantity,
          isDamaged: i.isDamaged
        }));

      const payload = {
        idempotencyKey: crypto.randomUUID(),
        refundMethod,
        reason: reason.trim(),
        ...(isLate ? { lateReturnReason: lateReturnReason.trim() } : {}),
        items: itemsPayload
      };

      const res = await api.post<{ salesReturn: SalesReturn }>(`/sales/${sale.id}/returns`, payload);

      setSuccessMsg(`Return #${res.salesReturn.returnNo} processed successfully! Refund of ${formatMoney(res.salesReturn.refundAmount)} issued via ${refundMethod.toUpperCase()}.`);

      setTimeout(() => {
        onReturnSuccess();
        onClose();
      }, 1500);
    } catch (err: any) {
      if (err.error === 'OVER_RETURN') {
        setError('Return quantity exceeds remaining sold quantity.');
      } else if (err.error === 'RX_RETURN_REQUIRES_PHARMACIST') {
        setError('Prescription item returns must be authorized by a Pharmacist or Owner.');
      } else if (err.error === 'LATE_RETURN_REQUIRES_PHARMACIST') {
        setError('Late returns can only be accepted by a pharmacist or the owner.');
      } else if (err.error === 'LATE_RETURN_REASON_REQUIRED' || err.error === 'RETURN_WINDOW_EXPIRED') {
        setError('This is a late return: enter the reason it is being accepted.');
      } else if (err.error === 'SALE_DATE_DAY_CLOSED' || err.message?.includes('closed')) {
        setError('This business date has already been closed. Returns cannot be processed against a closed date.');
      } else {
        setError(err.message || 'Failed to process return');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen || !sale) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fadeIn"
    >
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="bg-slate-900 text-white px-5 py-3.5 flex items-center justify-between">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500 flex items-center justify-center text-white">
              <RotateCcw className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold tracking-wide">
                Process Sales Return
              </h3>
              <p className="text-[11px] text-slate-400 font-mono">
                Bill #{sale.billNo} • {sale.customerName ? `Customer: ${sale.customerName}` : 'Walk-in Customer'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-md transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center py-12 text-slate-500 space-y-2">
              <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
              <span className="text-xs font-medium">Loading sale items and return history...</span>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {error && (
                <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-start space-x-2">
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {successMsg && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg flex items-center space-x-2">
                  <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span className="font-medium">{successMsg}</span>
                </div>
              )}

              {/* Items selection table */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-2">
                  Select Items & Quantities to Return
                </label>
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-100 text-slate-600 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Item / Batch</th>
                        <th className="py-2 px-2 text-center">Sold</th>
                        <th className="py-2 px-2 text-center">Prev. Ret</th>
                        <th className="py-2 px-3 text-center">Return Qty</th>
                        <th className="py-2 px-2 text-center">Damaged</th>
                        <th className="py-2 px-3 text-right">Unit Refund</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-medium">
                      {(saleDetails?.items || []).map((item: any) => {
                        const previouslyReturned = previouslyReturnedMap[item.id] || 0;
                        const available = Number(item.quantity) - previouslyReturned;
                        const returnState = returnItems[item.id] || { quantity: 0, isDamaged: false };
                        const isFullyReturned = available <= 0;

                        // Calculate unit refund preview
                        const grossSub = new Decimal(saleDetails.subtotal || 1);
                        const billDisc = new Decimal(saleDetails.discountAmount || 0);
                        const itemLt = new Decimal(item.lineTotal || 0);
                        const discShare = grossSub.gt(0)
                          ? itemLt.dividedBy(grossSub).times(billDisc)
                          : new Decimal(0);
                        const netLt = itemLt.minus(discShare);
                        const unitRefund = netLt.dividedBy(item.quantity || 1).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

                        return (
                          <tr
                            key={item.id}
                            className={`hover:bg-slate-50 transition-colors ${
                              isFullyReturned ? 'bg-slate-50 opacity-60' : ''
                            }`}
                          >
                            <td className="py-2.5 px-3">
                              <div className="font-bold text-slate-800">{item.productName}</div>
                              <div className="text-[10px] text-slate-500 font-mono">
                                Batch: {item.batchNo} {item.isRxRequired && <span className="text-amber-600 font-bold ml-1">[Rx]</span>}
                              </div>
                            </td>
                            <td className="py-2.5 px-2 text-center font-mono">{item.quantity}</td>
                            <td className="py-2.5 px-2 text-center font-mono text-slate-500">{previouslyReturned}</td>
                            <td className="py-2.5 px-3 text-center">
                              {isFullyReturned ? (
                                <span className="text-[10px] text-slate-400 italic">Fully Returned</span>
                              ) : (
                                <input
                                  type="number"
                                  min="0"
                                  max={available}
                                  step="any"
                                  value={returnState.quantity || ''}
                                  placeholder="0"
                                  onChange={(e) =>
                                    handleQtyChange(item.id, parseFloat(e.target.value) || 0, available)
                                  }
                                  className="w-16 px-2 py-1 border border-slate-300 rounded font-mono text-center text-xs font-bold focus:border-amber-500 focus:outline-none"
                                />
                              )}
                            </td>
                            <td className="py-2.5 px-2 text-center">
                              {!isFullyReturned && (
                                <input
                                  type="checkbox"
                                  checked={returnState.isDamaged}
                                  onChange={() => handleToggleDamaged(item.id)}
                                  disabled={returnState.quantity <= 0}
                                  title="Mark as damaged (will NOT return to sellable inventory)"
                                  className="rounded border-slate-300 text-amber-600 focus:ring-amber-500 h-4 w-4"
                                />
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                              {formatMoney(unitRefund.toNumber())}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Damaged items notice */}
              <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800 flex items-start space-x-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <span>
                  Items marked as <strong>Damaged</strong> will issue a financial refund but will <strong>not</strong> be restocked into inventory.
                </span>
              </div>

              {/* Refund Method & Reason */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Refund Method */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Refund Tender Method *
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => setRefundMethod('cash')}
                      className={`p-2 rounded-lg border text-xs font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                        refundMethod === 'cash'
                          ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <DollarSign className="w-4 h-4" />
                      <span>Cash</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setRefundMethod('card')}
                      className={`p-2 rounded-lg border text-xs font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                        refundMethod === 'card'
                          ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <CreditCard className="w-4 h-4" />
                      <span>Card</span>
                    </button>

                    <button
                      type="button"
                      disabled={!saleDetails?.customerId}
                      onClick={() => setRefundMethod('credit')}
                      title={!saleDetails?.customerId ? 'Store credit refund requires a registered customer on the sale' : ''}
                      className={`p-2 rounded-lg border text-xs font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                        refundMethod === 'credit'
                          ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                          : !saleDetails?.customerId
                          ? 'border-slate-100 bg-slate-50 text-slate-300 cursor-not-allowed'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <UserCheck className="w-4 h-4" />
                      <span>Credit</span>
                    </button>
                  </div>
                  {!saleDetails?.customerId && (
                    <p className="text-[10px] text-slate-400 mt-1 italic">
                      * Store credit refund is only available for registered customers.
                    </p>
                  )}
                </div>

                {/* Reason */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Reason for Return *
                  </label>
                  <textarea
                    rows={2}
                    required
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="e.g. Incorrect dosage prescribed, customer purchased wrong strength..."
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-amber-500"
                  />
                </div>
              </div>

              {/* Step 8c: late return warning (days since the bill vs the return window) */}
              {eligibility && (
                <p className="text-[11px] text-slate-500" data-testid="return-days">
                  Bill date {eligibility.saleBusinessDate}: {eligibility.daysSinceSale} day
                  {eligibility.daysSinceSale === 1 ? '' : 's'} ago (return window {eligibility.windowDays} days).
                </p>
              )}
              {isLate && (
                <div
                  role="alert"
                  data-testid="late-return-warning"
                  className={`p-3 border text-xs rounded-lg space-y-2 ${
                    isLateBlocked ? 'bg-red-50 border-red-200 text-red-700' : 'bg-amber-50 border-amber-300 text-amber-900'
                  }`}
                >
                  <div className="flex items-start space-x-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>
                      <strong>Late return: {eligibility!.daysSinceSale} days since the bill</strong> (window{' '}
                      {eligibility!.windowDays} days). The customer gets a full refund, but the items are{' '}
                      <strong>not put back on the shelf</strong>: they are held as &quot;pending supplier return&quot;.
                      {isLateBlocked && ' Only a pharmacist or the owner can accept a late return.'}
                    </span>
                  </div>
                  {!isLateBlocked && (
                    <div>
                      <label htmlFor="late-return-reason" className="block text-xs font-semibold mb-1">
                        Reason for accepting a late return (required)
                      </label>
                      <input
                        id="late-return-reason"
                        type="text"
                        value={lateReturnReason}
                        onChange={(e) => setLateReturnReason(e.target.value)}
                        placeholder="e.g. Unopened, customer was travelling"
                        className="w-full px-3 py-1.5 border border-amber-300 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-white"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Rx Warning */}
              {isRxBlockedForCashier && (
                <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>
                    Prescription (Rx) item return requires Pharmacist or Owner credentials.
                  </span>
                </div>
              )}

              {/* Bottom Summary & Actions */}
              <div className="pt-3 border-t border-slate-200 flex items-center justify-between">
                <div>
                  <div className="text-[11px] text-slate-500">Total Refund Due:</div>
                  <div className="text-lg font-bold font-mono text-slate-900">
                    {formatMoney(calculatedRefundPreview.toNumber())}
                  </div>
                </div>

                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg font-medium text-xs hover:bg-slate-50 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={
                      isSubmitting ||
                      !hasAnyItemsSelected ||
                      calculatedRefundPreview.lte(0) ||
                      isRxBlockedForCashier ||
                      isLateBlocked
                    }
                    className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-bold text-xs shadow-sm transition-colors flex items-center space-x-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Processing Return...</span>
                      </>
                    ) : (
                      <>
                        <RotateCcw className="w-4 h-4" />
                        <span>Confirm Refund ({formatMoney(calculatedRefundPreview.toNumber())})</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
