import React, { useState } from 'react';
import { DayEndCloseReport } from '../types/pos.js';
import { formatMoney } from '../utils/cartMath.js';
import { Printer, X, Lock } from 'lucide-react';

interface DayEndSummaryModalProps {
  isOpen: boolean;
  onClose: () => void;
  report: DayEndCloseReport | null;
}

export const DayEndSummaryModal: React.FC<DayEndSummaryModalProps> = ({
  isOpen,
  onClose,
  report
}) => {
  const [layoutMode, setLayoutMode] = useState<'thermal' | 'a4'>('thermal');

  if (!isOpen || !report) return null;

  const handlePrint = () => {
    window.print();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fadeIn"
    >
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-3xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header Controls (Hidden during print) */}
        <div className="bg-slate-900 text-white px-5 py-3.5 flex items-center justify-between print:hidden">
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-lg bg-emerald-500 flex items-center justify-center text-white font-bold text-sm">
              Rx
            </div>
            <div>
              <h3 className="text-sm font-bold tracking-wide">
                Day-End Reconciliation Report
              </h3>
              <p className="text-[11px] text-slate-400 font-mono">
                Date: {report.businessDate} • Status: {report.isClosed ? 'CLOSED (IMMUTABLE)' : 'OPEN / PREVIEW'}
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            {/* Layout mode switcher */}
            <div className="bg-slate-800 p-0.5 rounded-lg border border-slate-700 flex text-xs">
              <button
                type="button"
                onClick={() => setLayoutMode('thermal')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  layoutMode === 'thermal'
                    ? 'bg-slate-700 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                80mm Slip
              </button>
              <button
                type="button"
                onClick={() => setLayoutMode('a4')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  layoutMode === 'a4'
                    ? 'bg-slate-700 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                A4 Summary
              </button>
            </div>

            <button
              type="button"
              onClick={handlePrint}
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold flex items-center space-x-1.5 transition-colors shadow-sm"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="text-slate-400 hover:text-white p-1 rounded-md transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Report Content Body */}
        <div className="p-6 overflow-y-auto flex-1 bg-slate-50 flex justify-center print:p-0 print:bg-white">
          {layoutMode === 'thermal' ? (
            /* ============================================================== */
            /* 80mm Thermal Slip Layout                                       */
            /* ============================================================== */
            <div className="w-[320px] bg-white p-4 rounded border border-slate-200 font-mono text-[11px] leading-tight text-slate-900 shadow-sm print:shadow-none print:border-none print:w-[80mm] print:p-0">
              {/* Header */}
              <div className="text-center space-y-1 pb-3 border-b border-dashed border-slate-400">
                <div className="font-bold text-sm tracking-wider uppercase">LANKA HEALTH PHARMACY</div>
                <div className="text-[10px] text-slate-600">Colombo, Sri Lanka</div>
                <div className="font-bold text-xs uppercase mt-2">DAY-END CASH RECONCILIATION</div>
                <div className="text-[10px] text-slate-700 font-bold">
                  Date: {report.businessDate} (Colombo)
                </div>
                {report.isClosed && (
                  <div className="inline-block mt-1 px-2 py-0.5 bg-slate-900 text-white text-[9px] font-bold rounded">
                    CLOSED & FINALIZED
                  </div>
                )}
              </div>

              {/* Float & Sales Breakdown */}
              <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1">
                <div className="flex justify-between font-bold">
                  <span>Opening Cash Float:</span>
                  <span>{formatMoney(report.openingFloat)}</span>
                </div>
                <div className="text-[10px] text-slate-500 font-bold uppercase mt-1">Sales Breakdown</div>
                <div className="flex justify-between pl-2">
                  <span>(+) Cash Sales:</span>
                  <span>{formatMoney(report.salesSummary.cash)}</span>
                </div>
                <div className="flex justify-between pl-2">
                  <span>(+) Card Sales:</span>
                  <span>{formatMoney(report.salesSummary.card)}</span>
                </div>
                <div className="flex justify-between pl-2">
                  <span>(+) Bank Transfer:</span>
                  <span>{formatMoney(report.salesSummary.transfer)}</span>
                </div>
                <div className="flex justify-between pl-2">
                  <span>(+) Credit Sales:</span>
                  <span>{formatMoney(report.salesSummary.credit)}</span>
                </div>
                <div className="flex justify-between font-bold border-t border-dotted border-slate-300 pt-1">
                  <span>Gross Sales Total:</span>
                  <span>{formatMoney(report.salesSummary.total)}</span>
                </div>
              </div>

              {/* Refunds & Adjustments */}
              <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1">
                <div className="text-[10px] text-slate-500 font-bold uppercase">Refunds Breakdown</div>
                <div className="flex justify-between pl-2">
                  <span>(-) Cash Refunds:</span>
                  <span>{formatMoney(report.refundsSummary.cash)}</span>
                </div>
                <div className="flex justify-between pl-2">
                  <span>(-) Card Refunds:</span>
                  <span>{formatMoney(report.refundsSummary.card)}</span>
                </div>
                <div className="flex justify-between pl-2">
                  <span>(-) Store Credit:</span>
                  <span>{formatMoney(report.refundsSummary.credit)}</span>
                </div>
                <div className="flex justify-between font-bold border-t border-dotted border-slate-300 pt-1">
                  <span>Total Refunds:</span>
                  <span>{formatMoney(report.refundsSummary.total)}</span>
                </div>
              </div>

              {/* Repayments & Supplier Payouts */}
              <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1">
                <div className="flex justify-between font-semibold">
                  <span>(+) Cust Cash Repay:</span>
                  <span>{formatMoney(report.customerRepayments.cash)}</span>
                </div>
                <div className="flex justify-between font-semibold">
                  <span>(-) Supplier Payouts:</span>
                  <span>{formatMoney(report.supplierPayouts)}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Discounts Allowed:</span>
                  <span>{formatMoney(report.totalDiscounts)}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Voids ({report.voidsSummary.count}):</span>
                  <span>{formatMoney(report.voidsSummary.total)}</span>
                </div>
              </div>

              {/* Cash Reconciliation Summary */}
              <div className="py-3 border-b-2 border-slate-800 space-y-1.5 font-bold">
                <div className="flex justify-between text-xs">
                  <span>EXPECTED CASH:</span>
                  <span>{formatMoney(report.expectedCash)}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span>COUNTED CASH:</span>
                  <span>{formatMoney(report.countedCash ?? 0)}</span>
                </div>
                <div className="flex justify-between text-xs border-t border-slate-400 pt-1">
                  <span>VARIANCE:</span>
                  <span
                    className={
                      (report.cashVariance ?? 0) < 0
                        ? 'text-red-700'
                        : (report.cashVariance ?? 0) > 0
                        ? 'text-blue-700'
                        : 'text-emerald-700'
                    }
                  >
                    {(report.cashVariance ?? 0) > 0 ? '+' : ''}
                    {formatMoney(report.cashVariance ?? 0)}
                  </span>
                </div>
              </div>

              {/* Notes & Footer Sign-offs */}
              <div className="pt-3 space-y-4 text-[10px]">
                {report.notes && (
                  <div>
                    <span className="font-bold">Notes:</span>
                    <p className="italic text-slate-700 mt-0.5">{report.notes}</p>
                  </div>
                )}

                <div className="pt-4 flex justify-between text-center">
                  <div className="w-28 border-t border-slate-400 pt-1">
                    Cashier Sign
                  </div>
                  <div className="w-28 border-t border-slate-400 pt-1">
                    Pharmacist/Owner
                  </div>
                </div>

                <div className="text-center text-[9px] text-slate-500 pt-2">
                  {report.closedAt
                    ? `Finalized on ${new Date(report.closedAt).toLocaleString('en-GB')}`
                    : 'Draft Preview • Not Yet Finalized'}
                </div>
              </div>
            </div>
          ) : (
            /* ============================================================== */
            /* A4 Full Corporate Summary Layout                               */
            /* ============================================================== */
            <div className="w-full max-w-2xl bg-white p-8 rounded-lg border border-slate-200 shadow-sm print:shadow-none print:border-none print:p-0 font-sans text-xs">
              {/* Header */}
              <div className="flex items-center justify-between pb-6 border-b border-slate-300">
                <div>
                  <h2 className="text-lg font-bold text-slate-900 tracking-wide">
                    LANKA HEALTH PHARMACY
                  </h2>
                  <p className="text-slate-500 text-xs">Day-End Financial & Cash Reconciliation Report</p>
                  <p className="text-slate-600 font-mono font-semibold mt-1">
                    Business Date: {report.businessDate} (Asia/Colombo)
                  </p>
                </div>
                <div className="text-right">
                  <div
                    className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider ${
                      report.isClosed
                        ? 'bg-slate-900 text-white'
                        : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {report.isClosed ? (
                      <>
                        <Lock className="w-3.5 h-3.5 mr-1 text-emerald-400" />
                        <span>Closed & Finalized</span>
                      </>
                    ) : (
                      <span>Draft / Open Day</span>
                    )}
                  </div>
                  {report.closedBy && (
                    <div className="text-[11px] text-slate-500 mt-1">
                      Closed by: <span className="font-semibold text-slate-800">{report.closedBy.username}</span> ({report.closedBy.role})
                    </div>
                  )}
                </div>
              </div>

              {/* 3-Column Top Figures */}
              <div className="grid grid-cols-3 gap-4 my-6">
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-slate-500 font-semibold text-[11px]">Opening Cash Float</div>
                  <div className="text-lg font-bold font-mono text-slate-900 mt-0.5">
                    {formatMoney(report.openingFloat)}
                  </div>
                </div>

                <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-slate-500 font-semibold text-[11px]">Gross Sales (All Tenders)</div>
                  <div className="text-lg font-bold font-mono text-emerald-700 mt-0.5">
                    {formatMoney(report.salesSummary.total)}
                  </div>
                </div>

                <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-slate-500 font-semibold text-[11px]">Total Refunds Issued</div>
                  <div className="text-lg font-bold font-mono text-amber-700 mt-0.5">
                    {formatMoney(report.refundsSummary.total)}
                  </div>
                </div>
              </div>

              {/* Tables: Sales & Refunds Breakdown */}
              <div className="grid grid-cols-2 gap-6 mb-6">
                {/* Sales Breakdown */}
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <div className="bg-slate-100 px-3 py-2 font-bold text-slate-700 border-b border-slate-200">
                    Sales Breakdown
                  </div>
                  <div className="p-3 space-y-2">
                    <div className="flex justify-between">
                      <span className="text-slate-600">Cash Sales:</span>
                      <span className="font-mono font-bold">{formatMoney(report.salesSummary.cash)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Card Sales:</span>
                      <span className="font-mono">{formatMoney(report.salesSummary.card)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Bank Transfer:</span>
                      <span className="font-mono">{formatMoney(report.salesSummary.transfer)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Store Credit:</span>
                      <span className="font-mono">{formatMoney(report.salesSummary.credit)}</span>
                    </div>
                  </div>
                </div>

                {/* Refunds Breakdown */}
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <div className="bg-slate-100 px-3 py-2 font-bold text-slate-700 border-b border-slate-200">
                    Refunds & Movements
                  </div>
                  <div className="p-3 space-y-2">
                    <div className="flex justify-between">
                      <span className="text-slate-600">Cash Refunds:</span>
                      <span className="font-mono font-bold text-amber-800">{formatMoney(report.refundsSummary.cash)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Card Refunds:</span>
                      <span className="font-mono">{formatMoney(report.refundsSummary.card)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Customer Cash Repayments:</span>
                      <span className="font-mono font-bold text-emerald-800">{formatMoney(report.customerRepayments.cash)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Supplier Cash Payouts:</span>
                      <span className="font-mono">{formatMoney(report.supplierPayouts)}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Cash Reconciliation Formula Box */}
              <div className="p-5 bg-slate-900 text-white rounded-xl mb-6 shadow-sm">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-3">
                  Cash Drawer Reconciliation
                </h4>
                <div className="space-y-1.5 font-mono text-xs">
                  <div className="flex justify-between text-slate-300">
                    <span>Formula: Opening Float + Cash Sales - Cash Refunds + Repayments - Supplier Payouts</span>
                  </div>
                  <div className="flex justify-between text-sm font-bold border-t border-slate-700 pt-2">
                    <span>Expected Cash in Drawer:</span>
                    <span>{formatMoney(report.expectedCash)}</span>
                  </div>
                  <div className="flex justify-between text-sm font-bold">
                    <span>Physical Counted Cash:</span>
                    <span>{formatMoney(report.countedCash ?? 0)}</span>
                  </div>
                  <div className="flex justify-between text-base font-bold border-t border-slate-700 pt-2">
                    <span>Cash Variance:</span>
                    <span
                      className={
                        (report.cashVariance ?? 0) < 0
                          ? 'text-red-400'
                          : (report.cashVariance ?? 0) > 0
                          ? 'text-blue-400'
                          : 'text-emerald-400'
                      }
                    >
                      {(report.cashVariance ?? 0) > 0 ? '+' : ''}
                      {formatMoney(report.cashVariance ?? 0)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Notes */}
              {report.notes && (
                <div className="mb-6 p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                  <span className="font-bold text-slate-700">Closing Notes:</span>
                  <p className="text-slate-600 mt-1 italic">{report.notes}</p>
                </div>
              )}

              {/* Signatures */}
              <div className="pt-8 flex justify-around text-center text-xs">
                <div>
                  <div className="w-48 border-t border-slate-400 pt-1 font-semibold text-slate-700">
                    Cashier Verification
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">Physical Cash Handover</div>
                </div>
                <div>
                  <div className="w-48 border-t border-slate-400 pt-1 font-semibold text-slate-700">
                    Pharmacist / Owner Approval
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">Final Audit Sign-off</div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
