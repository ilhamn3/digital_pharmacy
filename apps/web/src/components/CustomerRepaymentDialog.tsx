import React, { useState, useEffect } from 'react';
import { Customer, CustomerPayment } from '../types/pos.js';
import { api } from '../utils/api.js';
import { formatMoney } from '../utils/cartMath.js';
import {
  CreditCard,
  DollarSign,
  Landmark,
  FileText,
  X,
  Loader2,
  AlertCircle,
  CheckCircle2
} from 'lucide-react';
import Decimal from 'decimal.js';

interface CustomerRepaymentDialogProps {
  isOpen: boolean;
  onClose: () => void;
  customer: Customer | null;
  onRepaymentSuccess: (updatedCustomer?: Customer) => void;
}

export const CustomerRepaymentDialog: React.FC<CustomerRepaymentDialogProps> = ({
  isOpen,
  onClose,
  customer,
  onRepaymentSuccess
}) => {
  const [amount, setAmount] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'card' | 'bank_transfer' | 'cheque'>('cash');
  const [referenceNo, setReferenceNo] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [allowOverpayment, setAllowOverpayment] = useState<boolean>(false);

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [successResult, setSuccessResult] = useState<{
    payment: CustomerPayment;
    newBalance: number;
  } | null>(null);

  useEffect(() => {
    if (isOpen && customer) {
      setError(null);
      setSuccessResult(null);
      const currentDebt = new Decimal(customer.creditBalance || 0);
      setAmount(currentDebt.gt(0) ? currentDebt.toFixed(2) : '');
      setPaymentMethod('cash');
      setReferenceNo('');
      setNotes('');
      setAllowOverpayment(false);
    }
  }, [isOpen, customer]);

  if (!isOpen || !customer) return null;

  const currentDebt = new Decimal(customer.creditBalance || 0);
  const enteredAmount = new Decimal(amount || 0);
  const isOverpaying = enteredAmount.gt(currentDebt);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (enteredAmount.lte(0)) {
      setError('Please enter a payment amount greater than zero.');
      return;
    }

    if (isOverpaying && !allowOverpayment) {
      setError(
        `Payment of ${formatMoney(enteredAmount.toNumber())} exceeds outstanding debt of ${formatMoney(
          currentDebt.toNumber()
        )}. Please check 'Allow Overpayment' to store surplus as customer credit balance.`
      );
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const payload = {
        idempotencyKey: crypto.randomUUID(),
        amount: enteredAmount.toNumber(),
        paymentMethod,
        referenceNo: referenceNo.trim() || undefined,
        notes: notes.trim() || undefined,
        allowOverpayment
      };

      const res = await api.post<{
        payment: CustomerPayment;
        customer: { id: string; name: string; creditBalance: number };
      }>(`/customers/${customer.id}/payments`, payload);

      setSuccessResult({
        payment: res.payment,
        newBalance: res.customer.creditBalance
      });

      setTimeout(() => {
        onRepaymentSuccess({
          ...customer,
          creditBalance: res.customer.creditBalance
        });
        onClose();
      }, 1500);
    } catch (err: any) {
      if (err.error === 'OVERPAYMENT_NOT_ALLOWED') {
        setError('Overpayment rejected. Please enable the overpayment flag to allow negative balance credit.');
      } else if (err.error === 'DAY_CLOSED' || err.message?.includes('closed')) {
        setError('This business date has been closed and finalized. Repayments cannot be backdated into a closed day.');
      } else {
        setError(err.message || 'Failed to record customer repayment');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fadeIn"
    >
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden flex flex-col">
        {/* Header */}
        <div className="bg-slate-900 text-white px-5 py-3.5 flex items-center justify-between">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-lg bg-emerald-500 flex items-center justify-center text-white">
              <DollarSign className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold tracking-wide">
                Customer Credit Repayment
              </h3>
              <p className="text-[11px] text-slate-400 font-mono">
                {customer.name} • {customer.phone || 'No phone'}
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
        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg flex items-start space-x-2">
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {successResult && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg flex items-center space-x-2">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
              <div>
                <div className="font-bold">Repayment Recorded Successfully!</div>
                <div className="text-[11px] text-emerald-700">
                  Receipt #{successResult.payment.paymentNo} • New Outstanding Balance: {formatMoney(successResult.newBalance)}
                </div>
              </div>
            </div>
          )}

          {/* Current Debt & Balance Card */}
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 flex items-center justify-between">
            <div>
              <span className="text-[11px] text-slate-500">Current Outstanding Debt:</span>
              <div className="text-base font-bold font-mono text-amber-800">
                {formatMoney(currentDebt.toNumber())}
              </div>
            </div>
            <div className="text-right">
              <span className="text-[11px] text-slate-500">Credit Limit:</span>
              <div className="text-xs font-semibold text-slate-700">
                {formatMoney(customer.creditLimit)}
              </div>
            </div>
          </div>

          {/* Payment Amount Input */}
          <div>
            <label className="block font-bold text-slate-700 mb-1">
              Payment Amount (Rs.) *
            </label>
            <input
              type="number"
              step="0.01"
              required
              min="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              className="w-full px-3 py-2 text-sm font-bold font-mono border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-500"
            />
          </div>

          {/* Payment Method Selector */}
          <div>
            <label className="block font-bold text-slate-700 mb-1.5">
              Payment Method *
            </label>
            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => setPaymentMethod('cash')}
                className={`p-2 rounded-lg border font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                  paymentMethod === 'cash'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <DollarSign className="w-4 h-4" />
                <span>Cash</span>
              </button>

              <button
                type="button"
                onClick={() => setPaymentMethod('card')}
                className={`p-2 rounded-lg border font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                  paymentMethod === 'card'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <CreditCard className="w-4 h-4" />
                <span>Card</span>
              </button>

              <button
                type="button"
                onClick={() => setPaymentMethod('bank_transfer')}
                className={`p-2 rounded-lg border font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                  paymentMethod === 'bank_transfer'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Landmark className="w-4 h-4" />
                <span>Transfer</span>
              </button>

              <button
                type="button"
                onClick={() => setPaymentMethod('cheque')}
                className={`p-2 rounded-lg border font-semibold flex flex-col items-center justify-center space-y-1 transition-colors ${
                  paymentMethod === 'cheque'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <FileText className="w-4 h-4" />
                <span>Cheque</span>
              </button>
            </div>
          </div>

          {/* Reference / Cheque No */}
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Reference / Cheque / Transaction No (Optional)
            </label>
            <input
              type="text"
              value={referenceNo}
              onChange={(e) => setReferenceNo(e.target.value)}
              placeholder="e.g. TXN-12345 or Cheque #88921"
              className="w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-500"
            />
          </div>

          {/* Notes */}
          <div>
            <label className="block font-semibold text-slate-700 mb-1">
              Notes (Optional)
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Monthly credit settlement"
              className="w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-500"
            />
          </div>

          {/* Overpayment toggle */}
          {isOverpaying && (
            <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg flex items-start space-x-2.5">
              <input
                type="checkbox"
                id="allowOverpayment"
                checked={allowOverpayment}
                onChange={(e) => setAllowOverpayment(e.target.checked)}
                className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 h-4 w-4"
              />
              <label htmlFor="allowOverpayment" className="text-[11px] text-blue-900 cursor-pointer">
                <strong>Allow Overpayment:</strong> Repaying {formatMoney(enteredAmount.toNumber())} on debt of{' '}
                {formatMoney(currentDebt.toNumber())} will leave a negative debt (store credit) of{' '}
                <strong className="text-emerald-700">
                  {formatMoney(enteredAmount.minus(currentDebt).toNumber())}
                </strong>{' '}
                available for future purchases.
              </label>
            </div>
          )}

          {/* Actions */}
          <div className="pt-3 border-t border-slate-200 flex items-center justify-end space-x-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg font-medium hover:bg-slate-50 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || enteredAmount.lte(0) || (isOverpaying && !allowOverpayment)}
              className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold shadow-sm transition-colors flex items-center space-x-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Processing...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Confirm Repayment</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
