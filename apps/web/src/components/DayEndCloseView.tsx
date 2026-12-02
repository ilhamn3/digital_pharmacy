import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext.js';
import { api } from '../utils/api.js';
import { formatMoney } from '../utils/cartMath.js';
import { DayEndCloseReport } from '../types/pos.js';
import { DayEndSummaryModal } from './DayEndSummaryModal.js';
import {
  Calendar,
  Lock,
  DollarSign,
  CreditCard,
  RotateCcw,
  RefreshCw,
  Printer,
  AlertCircle,
  CheckCircle,
  AlertTriangle,
  Loader2
} from 'lucide-react';
import Decimal from 'decimal.js';

export const DayEndCloseView: React.FC = () => {
  const { user } = useAuth();
  const canFinalizeClose = user?.role === 'owner' || user?.role === 'pharmacist';

  // Colombo date string default (YYYY-MM-DD)
  const getTodayColombo = () => {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  };

  const [selectedDate, setSelectedDate] = useState<string>(getTodayColombo());
  const [report, setReport] = useState<DayEndCloseReport | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Form states
  const [openingFloat, setOpeningFloat] = useState<string>('0.00');
  const [countedCash, setCountedCash] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isPrintModalOpen, setIsPrintModalOpen] = useState<boolean>(false);

  useEffect(() => {
    loadReport(selectedDate);
  }, [selectedDate]);

  const loadReport = async (date: string) => {
    setIsLoading(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const res = await api.get<any>(`/day-end/report?date=${date}`);
      const raw = res.report || res;
      const formattedReport: DayEndCloseReport = {
        businessDate: raw.businessDate,
        isClosed: Boolean(raw.isClosed),
        status: raw.isClosed ? 'closed' : 'open',
        openingFloat: Number(raw.openingFloat || 0),
        salesSummary: {
          cash: Number(raw.salesSummary?.cash || 0),
          card: Number(raw.salesSummary?.card || 0),
          transfer: Number(raw.salesSummary?.bankTransfer ?? raw.salesSummary?.transfer ?? 0),
          credit: Number(raw.salesSummary?.storeCredit ?? raw.salesSummary?.credit ?? 0),
          total: Number(raw.salesSummary?.total || 0)
        },
        refundsSummary: {
          cash: Number(raw.refundsSummary?.cash || 0),
          card: Number(raw.refundsSummary?.card || 0),
          credit: Number(raw.refundsSummary?.storeCredit ?? raw.refundsSummary?.credit ?? 0),
          total: Number(raw.refundsSummary?.total || 0)
        },
        customerRepayments: {
          cash: Number(raw.customerRepayments?.cash || 0),
          total: Number(raw.customerRepayments?.total || 0)
        },
        supplierPayouts: typeof raw.supplierPayouts === 'object' ? Number(raw.supplierPayouts.cash || 0) : Number(raw.supplierPayouts || 0),
        totalDiscounts: Number(raw.discountsTotal ?? raw.totalDiscounts ?? 0),
        voidsSummary: {
          count: Number(raw.voidsSummary?.count || 0),
          total: Number(raw.voidsSummary?.total || 0)
        },
        expectedCash: Number(raw.expectedCash || 0),
        countedCash: raw.countedCash !== undefined ? Number(raw.countedCash) : undefined,
        cashVariance: raw.cashVariance !== undefined ? Number(raw.cashVariance) : undefined,
        notes: raw.notes,
        closedAt: raw.closedAt,
        closedBy: raw.closedBy ? (typeof raw.closedBy === 'string' ? { id: '', username: raw.closedBy, role: '' } : raw.closedBy) : undefined
      };

      setReport(formattedReport);
      setOpeningFloat(formattedReport.openingFloat ? formattedReport.openingFloat.toFixed(2) : '0.00');
      if (formattedReport.isClosed) {
        setCountedCash(formattedReport.countedCash !== undefined ? formattedReport.countedCash.toFixed(2) : '');
        setNotes(formattedReport.notes || '');
      } else {
        setCountedCash('');
        setNotes('');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load day-end reconciliation data');
    } finally {
      setIsLoading(false);
    }
  };

  // Live expected cash calculation based on user-editable opening float
  const calculatedExpectedCash = useMemo(() => {
    if (!report) return new Decimal(0);
    const floatDec = new Decimal(openingFloat || 0);
    const cashSales = new Decimal(report.salesSummary?.cash || 0);
    const cashRefunds = new Decimal(report.refundsSummary?.cash || 0);
    const repayments = new Decimal(report.customerRepayments?.cash || 0);
    const payouts = new Decimal(report.supplierPayouts || 0);

    return floatDec
      .plus(cashSales)
      .minus(cashRefunds)
      .plus(repayments)
      .minus(payouts)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }, [report, openingFloat]);

  // Live variance: Counted Cash - Expected Cash
  const liveVariance = useMemo(() => {
    if (!countedCash || isNaN(Number(countedCash))) return new Decimal(0);
    const countedDec = new Decimal(countedCash);
    return countedDec.minus(calculatedExpectedCash).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }, [countedCash, calculatedExpectedCash]);

  const handleFinalizeClose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canFinalizeClose) {
      setError('Only Pharmacists and Owners are authorized to finalize day-end close.');
      return;
    }

    if (!countedCash || isNaN(Number(countedCash)) || Number(countedCash) < 0) {
      setError('Please enter a valid non-negative physical cash count.');
      return;
    }

    const confirmed = window.confirm(
      `Finalizing the Day-End Close for ${selectedDate} will PERMANENTLY LOCK this business date.\n\n` +
      `Expected Cash: Rs. ${calculatedExpectedCash.toFixed(2)}\n` +
      `Counted Cash: Rs. ${Number(countedCash).toFixed(2)}\n` +
      `Variance: Rs. ${liveVariance.toFixed(2)}\n\n` +
      `After closing, this record becomes immutable and no new sales, returns, or payments can be recorded for this date. Proceed?`
    );

    if (!confirmed) return;

    setIsSubmitting(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const payload = {
        businessDate: selectedDate,
        openingFloat: Number(openingFloat || 0),
        countedCash: Number(countedCash),
        notes: notes.trim() || undefined
      };

      const res = await api.post<{ dayEndClose: any }>('/day-end/close', payload);

      setSuccessMsg(`Business date ${selectedDate} successfully closed and finalized! Cash variance: ${formatMoney(res.dayEndClose.cashVariance)}.`);
      await loadReport(selectedDate);
    } catch (err: any) {
      if (err.error === 'DAY_ALREADY_CLOSED') {
        setError('This business date has already been finalized and closed.');
      } else {
        setError(err.message || 'Failed to finalize day close');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      {/* Top Header Card */}
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center font-bold">
            <DollarSign className="w-5 h-5 text-emerald-400" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-800">
              Day-End Cash Reconciliation & Close
            </h2>
            <p className="text-xs text-slate-500">
              Reconcile physical cash drawer with sales, refunds, and repayments (Asia/Colombo).
            </p>
          </div>
        </div>

        {/* Date Selector & Action Buttons */}
        <div className="flex items-center space-x-2 text-xs">
          <div className="flex items-center space-x-1.5 bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1">
            <Calendar className="w-4 h-4 text-slate-500" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="bg-transparent font-mono font-medium text-slate-800 focus:outline-none text-xs"
            />
          </div>

          <button
            type="button"
            onClick={() => loadReport(selectedDate)}
            title="Refresh reconciliation numbers"
            className="p-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg border border-slate-300 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
          </button>

          {report && (
            <button
              type="button"
              onClick={() => setIsPrintModalOpen(true)}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-lg font-semibold flex items-center space-x-1.5 transition-colors shadow-sm"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Summary</span>
            </button>
          )}
        </div>
      </div>

      {/* Notifications */}
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg flex items-center space-x-2">
          <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="font-medium">{successMsg}</span>
        </div>
      )}

      {/* Closed Status Banner */}
      {report?.isClosed && (
        <div className="p-4 bg-slate-900 text-white rounded-xl shadow-sm flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400">
              <Lock className="w-4 h-4" />
            </div>
            <div>
              <div className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                Business Day Closed & Immutable
              </div>
              <p className="text-[11px] text-slate-400">
                Finalized on {report.closedAt ? new Date(report.closedAt).toLocaleString('en-GB') : 'N/A'}{' '}
                {report.closedBy && `by ${report.closedBy.username} (${report.closedBy.role})`}. Transactions on this date are locked.
              </p>
            </div>
          </div>
          <div className="text-right">
            <div className="text-[10px] text-slate-400">Final Variance</div>
            <div
              className={`text-sm font-bold font-mono ${
                (report.cashVariance ?? 0) < 0
                  ? 'text-red-400'
                  : (report.cashVariance ?? 0) > 0
                  ? 'text-blue-400'
                  : 'text-emerald-400'
              }`}
            >
              {(report.cashVariance ?? 0) > 0 ? '+' : ''}
              {formatMoney(report.cashVariance ?? 0)}
            </div>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="bg-white rounded-lg border border-slate-200 p-12 flex flex-col items-center justify-center text-slate-500 space-y-2">
          <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
          <span className="text-xs font-medium">Aggregating day transactions and cash drawer totals...</span>
        </div>
      ) : report ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Left 2 Cols: Financial Breakdown Cards */}
          <div className="lg:col-span-2 space-y-4">
            {/* Sales Breakdown */}
            <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm">
              <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-3 flex items-center space-x-1.5">
                <CreditCard className="w-4 h-4 text-emerald-600" />
                <span>Sales Revenue (Gross)</span>
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 bg-emerald-50/50 border border-emerald-100 rounded-lg">
                  <div className="text-[11px] text-emerald-800 font-semibold">Cash Sales</div>
                  <div className="text-base font-bold font-mono text-emerald-950 mt-1">
                    {formatMoney(report.salesSummary.cash)}
                  </div>
                </div>

                <div className="p-3 bg-blue-50/50 border border-blue-100 rounded-lg">
                  <div className="text-[11px] text-blue-800 font-semibold">Card Sales</div>
                  <div className="text-base font-bold font-mono text-blue-950 mt-1">
                    {formatMoney(report.salesSummary.card)}
                  </div>
                </div>

                <div className="p-3 bg-purple-50/50 border border-purple-100 rounded-lg">
                  <div className="text-[11px] text-purple-800 font-semibold">Bank Transfer</div>
                  <div className="text-base font-bold font-mono text-purple-950 mt-1">
                    {formatMoney(report.salesSummary.transfer)}
                  </div>
                </div>

                <div className="p-3 bg-amber-50/50 border border-amber-100 rounded-lg">
                  <div className="text-[11px] text-amber-800 font-semibold">Store Credit</div>
                  <div className="text-base font-bold font-mono text-amber-950 mt-1">
                    {formatMoney(report.salesSummary.credit)}
                  </div>
                </div>
              </div>
            </div>

            {/* Refunds, Repayments & Adjustments */}
            <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm">
              <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-3 flex items-center space-x-1.5">
                <RotateCcw className="w-4 h-4 text-amber-600" />
                <span>Refunds, Repayments & Cash Movements</span>
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 bg-red-50/50 border border-red-100 rounded-lg">
                  <div className="text-[11px] text-red-800 font-semibold">(-) Cash Refunds</div>
                  <div className="text-base font-bold font-mono text-red-950 mt-1">
                    {formatMoney(report.refundsSummary.cash)}
                  </div>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[11px] text-slate-600 font-semibold">(-) Card Refunds</div>
                  <div className="text-base font-bold font-mono text-slate-800 mt-1">
                    {formatMoney(report.refundsSummary.card)}
                  </div>
                </div>

                <div className="p-3 bg-emerald-50/50 border border-emerald-100 rounded-lg">
                  <div className="text-[11px] text-emerald-800 font-semibold">(+) Customer Cash Repay</div>
                  <div className="text-base font-bold font-mono text-emerald-950 mt-1">
                    {formatMoney(report.customerRepayments.cash)}
                  </div>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[11px] text-slate-600 font-semibold">(-) Supplier Cash Paid</div>
                  <div className="text-base font-bold font-mono text-slate-800 mt-1">
                    {formatMoney(report.supplierPayouts)}
                  </div>
                </div>
              </div>

              <div className="mt-3 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
                <span>Total Discounts Given: <strong>{formatMoney(report.totalDiscounts)}</strong></span>
                <span>Voided Sales: <strong>{report.voidsSummary.count} ({formatMoney(report.voidsSummary.total)})</strong></span>
              </div>
            </div>

            {/* Reconciliation Formula Breakdown */}
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs font-mono">
              <div className="text-slate-500 font-bold uppercase text-[10px] mb-2 font-sans">
                Cash Flow Formula Breakdown
              </div>
              <div className="space-y-1 text-slate-700">
                <div className="flex justify-between">
                  <span>(+) Opening Float:</span>
                  <span>{formatMoney(Number(openingFloat || 0))}</span>
                </div>
                <div className="flex justify-between">
                  <span>(+) Cash Sales:</span>
                  <span>{formatMoney(report.salesSummary.cash)}</span>
                </div>
                <div className="flex justify-between text-red-600">
                  <span>(-) Cash Refunds:</span>
                  <span>-{formatMoney(report.refundsSummary.cash)}</span>
                </div>
                <div className="flex justify-between text-emerald-700">
                  <span>(+) Customer Cash Repayments:</span>
                  <span>+{formatMoney(report.customerRepayments.cash)}</span>
                </div>
                <div className="flex justify-between text-red-600">
                  <span>(-) Supplier Cash Payouts:</span>
                  <span>-{formatMoney(report.supplierPayouts)}</span>
                </div>
                <div className="flex justify-between font-bold text-sm text-slate-900 border-t border-slate-300 pt-1.5 mt-1">
                  <span>= Expected Cash in Drawer:</span>
                  <span>{formatMoney(calculatedExpectedCash.toNumber())}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Right Col: Counted Cash & Day Close Action */}
          <div className="bg-white rounded-lg border border-slate-200 p-5 shadow-sm space-y-4 flex flex-col justify-between">
            <div>
              <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider mb-3">
                Cash Drawer Verification
              </h3>

              <form onSubmit={handleFinalizeClose} className="space-y-4 text-xs">
                {/* Opening Float Input (Editable if day is open) */}
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    Opening Float (Rs.)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    disabled={report.isClosed}
                    value={openingFloat}
                    onChange={(e) => setOpeningFloat(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold text-slate-800 focus:outline-none focus:border-emerald-500 disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>

                {/* Expected Cash Display */}
                <div className="p-3 bg-slate-900 text-white rounded-lg">
                  <span className="text-[10px] text-slate-400 font-bold uppercase">Expected Cash</span>
                  <div className="text-xl font-bold font-mono text-emerald-400 mt-0.5">
                    {formatMoney(calculatedExpectedCash.toNumber())}
                  </div>
                </div>

                {/* Physical Counted Cash Input */}
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    Physical Counted Cash (Rs.) *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    disabled={report.isClosed}
                    placeholder="Enter physical cash in drawer"
                    value={countedCash}
                    onChange={(e) => setCountedCash(e.target.value)}
                    className="w-full px-3 py-2 text-base font-bold font-mono border-2 border-slate-300 rounded-lg focus:outline-none focus:border-emerald-500 disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>

                {/* Live Variance Preview Card */}
                {countedCash !== '' && !isNaN(Number(countedCash)) && (
                  <div
                    className={`p-3 rounded-lg border flex items-center justify-between ${
                      liveVariance.lt(0)
                        ? 'bg-red-50 border-red-200 text-red-900'
                        : liveVariance.gt(0)
                        ? 'bg-blue-50 border-blue-200 text-blue-900'
                        : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    }`}
                  >
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider">
                        {liveVariance.lt(0) ? 'Cash Shortage' : liveVariance.gt(0) ? 'Cash Surplus' : 'Balanced'}
                      </span>
                      <div className="text-base font-bold font-mono">
                        {liveVariance.gt(0) ? '+' : ''}
                        {formatMoney(liveVariance.toNumber())}
                      </div>
                    </div>
                    <div>
                      {liveVariance.eq(0) ? (
                        <CheckCircle className="w-6 h-6 text-emerald-600" />
                      ) : (
                        <AlertTriangle className="w-6 h-6 text-amber-600" />
                      )}
                    </div>
                  </div>
                )}

                {/* Notes Input */}
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Closing Notes
                  </label>
                  <textarea
                    rows={3}
                    disabled={report.isClosed}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Any cash discrepancies, shift notes or float handovers..."
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-emerald-500 disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>

                {/* Finalize Button / Cashier notice */}
                {!report.isClosed && (
                  <div>
                    {canFinalizeClose ? (
                      <button
                        type="submit"
                        disabled={isSubmitting || countedCash === ''}
                        className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold text-xs shadow-md transition-colors flex items-center justify-center space-x-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {isSubmitting ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            <span>Finalizing & Locking Day...</span>
                          </>
                        ) : (
                          <>
                            <Lock className="w-4 h-4" />
                            <span>Finalize & Close Business Day</span>
                          </>
                        )}
                      </button>
                    ) : (
                      <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg text-[11px] flex items-start space-x-2">
                        <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        <span>
                          Cashier terminal mode: You may verify cash totals. Final day-end close must be performed by a Pharmacist or Owner.
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </form>
            </div>

            {/* Print Modal Button */}
            <div className="pt-3 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setIsPrintModalOpen(true)}
                className="w-full py-2 border border-slate-300 text-slate-700 hover:bg-slate-50 rounded-lg font-semibold text-xs flex items-center justify-center space-x-1.5 transition-colors"
              >
                <Printer className="w-3.5 h-3.5 text-slate-500" />
                <span>View & Print Day Summary (80mm / A4)</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Printable Modal */}
      {isPrintModalOpen && report && (
        <DayEndSummaryModal
          isOpen={isPrintModalOpen}
          onClose={() => setIsPrintModalOpen(false)}
          report={{
            ...report,
            openingFloat: Number(openingFloat || 0),
            countedCash: countedCash ? Number(countedCash) : report.countedCash,
            cashVariance: liveVariance.toNumber(),
            notes: notes || report.notes
          }}
        />
      )}
    </div>
  );
};
