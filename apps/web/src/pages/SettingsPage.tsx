import React, { useState, useEffect } from 'react';
import { api } from '../utils/api.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { Save, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface SettingItem {
  key: string;
  value: any;
  description: string | null;
  updated_at: string;
}

const SETTING_HELP: Record<string, string> = {
  shop_details: 'Pharmacy name, address, phone, email, and NMRA registration printed on receipts and day-end reports.',
  tax_rate: 'Default tax percentage applied during billing (0 for tax-exempt retail medicines).',
  role_discount_limits: 'Maximum discount percentage each staff role can apply at POS without higher authorization.',
  rx_settings: 'Controls whether prescription (Rx) items require Pharmacist/Owner verification at POS.',
  sales_settings: 'Controls same-day void enforcement, return window days, and whether cashiers can process returns up to a cap.',
  inventory_settings: 'Controls shelf-life threshold, stock adjustment approval thresholds, and daily adjustment limits.',
  receipt_settings: '80mm thermal receipt header, tagline, footer, and generic/batch display options.',
  currency_settings: 'Currency code, symbol, and decimal places (LKR / Rs.).'
};

export const SettingsPage: React.FC = () => {
  const [settings, setSettings] = useState<SettingItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const loadSettings = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await api.get<{ settings: SettingItem[] }>('/settings');
      const list = res.settings || [];
      setSettings(list);
      const initialDrafts: Record<string, string> = {};
      for (const s of list) {
        initialDrafts[s.key] = JSON.stringify(s.value, null, 2);
      }
      setDrafts(initialDrafts);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load settings'));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadSettings();
  }, []);

  const handleSaveSetting = async (key: string) => {
    setError(null);
    setStatusMessage(null);

    let parsedValue: any;
    try {
      parsedValue = JSON.parse(drafts[key]);
    } catch {
      setError(`Setting "${key}" contains invalid JSON. Please check syntax.`);
      return;
    }

    if (key === 'tax_rate' && (typeof parsedValue?.rate !== 'number' || parsedValue.rate < 0 || parsedValue.rate > 100)) {
      setError('tax_rate.rate must be a number between 0 and 100.');
      return;
    }
    if (key === 'sales_settings' && (typeof parsedValue?.return_window_days !== 'number' || parsedValue.return_window_days < 0)) {
      setError('sales_settings.return_window_days must be a non-negative number.');
      return;
    }

    setSavingKey(key);
    try {
      await api.put(`/settings/${key}`, { value: parsedValue });
      setStatusMessage(`Setting "${key}" saved and audited.`);
      await loadSettings();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, `Failed to save "${key}"`));
    } finally {
      setSavingKey(null);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm">
        <h2 className="text-sm font-bold text-slate-800">System & Pharmacy Settings</h2>
        <p className="text-xs text-slate-500">Owner-only configuration. Every change is audited with before/after state.</p>
      </div>

      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg flex items-center space-x-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          <span>{statusMessage}</span>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {isLoading ? (
        <div className="p-8 text-center text-xs text-slate-400">
          <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
          Loading settings...
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {settings.map((s) => (
            <div key={s.key} className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <h3 className="font-mono font-bold text-slate-900">{s.key}</h3>
                <button
                  type="button"
                  disabled={savingKey === s.key}
                  onClick={() => handleSaveSetting(s.key)}
                  className="inline-flex items-center space-x-1 px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-semibold disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{savingKey === s.key ? 'Saving...' : 'Save'}</span>
                </button>
              </div>
              <p className="text-[11px] text-slate-500">
                {SETTING_HELP[s.key] || s.description || 'System configuration object'}
              </p>
              <textarea
                rows={5}
                value={drafts[s.key] ?? ''}
                onChange={(e) => setDrafts((prev) => ({ ...prev, [s.key]: e.target.value }))}
                className="w-full p-2.5 border border-slate-300 rounded-lg font-mono text-[11px] bg-slate-50 focus:bg-white"
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
