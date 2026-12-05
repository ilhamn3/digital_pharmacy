import React from 'react';
import { ShieldAlert, FileQuestion, ArrowLeft } from 'lucide-react';

interface StatusPageProps {
  onBackToPos: () => void;
  path?: string;
}

export const ForbiddenPage: React.FC<StatusPageProps> = ({ onBackToPos, path }) => (
  <div className="min-h-[60vh] flex items-center justify-center p-6">
    <div className="bg-white border border-red-200 rounded-xl shadow-sm p-8 max-w-md w-full text-center space-y-4">
      <div className="w-12 h-12 rounded-full bg-red-50 text-red-600 flex items-center justify-center mx-auto">
        <ShieldAlert className="w-6 h-6" />
      </div>
      <div className="space-y-1">
        <h2 className="text-lg font-bold text-slate-900">403 — Access Denied</h2>
        <p className="text-xs text-slate-600">
          Your current role does not have permission to access{' '}
          <span className="font-mono font-semibold text-slate-800">{path || 'this page'}</span>.
        </p>
      </div>
      <button
        type="button"
        onClick={onBackToPos}
        className="inline-flex items-center space-x-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        <span>Return to POS Billing</span>
      </button>
    </div>
  </div>
);

export const NotFoundPage: React.FC<StatusPageProps> = ({ onBackToPos, path }) => (
  <div className="min-h-[60vh] flex items-center justify-center p-6">
    <div className="bg-white border border-slate-200 rounded-xl shadow-sm p-8 max-w-md w-full text-center space-y-4">
      <div className="w-12 h-12 rounded-full bg-slate-100 text-slate-600 flex items-center justify-center mx-auto">
        <FileQuestion className="w-6 h-6" />
      </div>
      <div className="space-y-1">
        <h2 className="text-lg font-bold text-slate-900">404 — Page Not Found</h2>
        <p className="text-xs text-slate-600">
          No screen is registered for{' '}
          <span className="font-mono font-semibold text-slate-800">{path || 'this route'}</span>.
        </p>
      </div>
      <button
        type="button"
        onClick={onBackToPos}
        className="inline-flex items-center space-x-1.5 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        <span>Return to POS Billing</span>
      </button>
    </div>
  </div>
);
