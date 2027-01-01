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
  sales_settings: 'Controls same-day void enforcement and whether cashiers can process returns up to a cap. The return window now lives in customer_return_window_days.',
  inventory_settings: 'Controls shelf-life threshold, stock adjustment approval thresholds, and daily adjustment limits.',
  receipt_settings: '80mm thermal receipt header, tagline, footer, and generic/batch display options.',
  currency_settings: 'Currency code, symbol, and decimal places (LKR / Rs.).'
};

/** Keys edited through the structured "Billing, VAT & returns" form instead of raw JSON. */
export const STRUCTURED_KEYS = [
  'tax_rate',
  'prices_include_tax',
  'loose_price_rounding',
  'customer_return_window_days',
  'block_over_supplier_limit',
  'shop_details',
  'receipt_settings',
  'supplier_return_window_start_days',
  'supplier_return_urgent_days',
  'supplier_return_deadline_days'
] as const;

export interface ReturnWindowForm {
  start: string;
  urgent: string;
  deadline: string;
}

/** start > urgent >= deadline >= 1, whole days. */
export function validateReturnWindowForm(f: ReturnWindowForm): string | null {
  const values = [f.start, f.urgent, f.deadline].map((v) => v.trim());
  if (values.some((v) => !/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 730)) {
    return 'Supplier return days must be whole numbers from 1 to 730.';
  }
  const [start, urgent, deadline] = values.map(Number);
  if (urgent < deadline) return 'Urgent days cannot be less than the supplier return deadline.';
  if (start <= urgent) return 'The supplier return window must start earlier (more days) than urgent days.';
  return null;
}

/**
 * The server checks the rule on every single save, so the three keys are sent in an order that is
 * valid at each step: widen the window first, then move urgent, then narrow it.
 */
export function orderReturnWindowUpdates(from: ReturnWindowForm, to: ReturnWindowForm): Array<[string, { days: number }]> {
  const start: [string, { days: number }] = ['supplier_return_window_start_days', { days: Number(to.start) }];
  const urgent: [string, { days: number }] = ['supplier_return_urgent_days', { days: Number(to.urgent) }];
  const deadline: [string, { days: number }] = ['supplier_return_deadline_days', { days: Number(to.deadline) }];
  const widenStart = Number(to.start) >= Number(from.start);
  const widenDeadline = Number(to.deadline) <= Number(from.deadline);
  return [
    ...(widenStart ? [start] : []),
    ...(widenDeadline ? [deadline] : []),
    urgent,
    ...(widenStart ? [] : [start]),
    ...(widenDeadline ? [] : [deadline])
  ];
}

interface BusinessForm {
  taxRate: string;
  pricesIncludeTax: boolean;
  looseStep: string;
  returnWindowDays: string;
  blockOverSupplierLimit: boolean;
  shopName: string;
  shopAddress: string;
  shopPhone: string;
  vatRegistrationNo: string;
  receiptFooter: string;
}

const TWO_DP = /^\d+(\.\d{1,2})?$/;

export function validateBusinessForm(f: BusinessForm): string | null {
  if (!TWO_DP.test(f.taxRate.trim()) || Number(f.taxRate) > 100) return 'VAT rate must be a number from 0 to 100 (at most 2 decimals).';
  if (!TWO_DP.test(f.looseStep.trim()) || Number(f.looseStep) <= 0) return 'Loose price rounding must be greater than 0 (at most 2 decimals).';
  if (!/^\d+$/.test(f.returnWindowDays.trim()) || Number(f.returnWindowDays) > 365) return 'Return window must be a whole number of days from 0 to 365.';
  return null;
}

function formFromSettings(list: SettingItem[]): BusinessForm {
  const get = (k: string) => list.find((s) => s.key === k)?.value ?? {};
  const shop = get('shop_details');
  return {
    taxRate: String(get('tax_rate').rate ?? 0),
    pricesIncludeTax: Boolean(get('prices_include_tax').enabled),
    looseStep: String(get('loose_price_rounding').step ?? '0.50'),
    returnWindowDays: String(get('customer_return_window_days').days ?? 7),
    blockOverSupplierLimit: Boolean(get('block_over_supplier_limit').enabled),
    shopName: shop.name ?? '',
    shopAddress: shop.address ?? '',
    shopPhone: shop.phone ?? '',
    vatRegistrationNo: shop.vat_registration_no ?? '',
    receiptFooter: get('receipt_settings').footer ?? ''
  };
}

function returnWindowFromSettings(list: SettingItem[]): ReturnWindowForm {
  const days = (k: string, fallback: number) => String(list.find((s) => s.key === k)?.value?.days ?? fallback);
  return {
    start: days('supplier_return_window_start_days', 90),
    urgent: days('supplier_return_urgent_days', 70),
    deadline: days('supplier_return_deadline_days', 60)
  };
}

export const SettingsPage: React.FC = () => {
  const [returnWindow, setReturnWindow] = useState<ReturnWindowForm>({ start: '90', urgent: '70', deadline: '60' });
  const [form, setForm] = useState<BusinessForm | null>(null);
  const [isSavingForm, setIsSavingForm] = useState(false);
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
      setForm(formFromSettings(list));
      setReturnWindow(returnWindowFromSettings(list));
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
    if (
      key === 'sales_settings' &&
      parsedValue?.return_window_days !== undefined &&
      (typeof parsedValue.return_window_days !== 'number' || parsedValue.return_window_days < 0)
    ) {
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

  const saveBusinessForm = async () => {
    if (!form) return;
    setError(null);
    setStatusMessage(null);
    const invalid = validateBusinessForm(form) ?? validateReturnWindowForm(returnWindow);
    if (invalid) {
      setError(invalid);
      return;
    }
    const current = (k: string) => settings.find((s) => s.key === k)?.value ?? {};
    const updates: Array<[string, any]> = [
      ['tax_rate', { ...current('tax_rate'), rate: Number(form.taxRate) }],
      ['prices_include_tax', { enabled: form.pricesIncludeTax }],
      ['loose_price_rounding', { step: Number(form.looseStep) }],
      ['customer_return_window_days', { days: Number(form.returnWindowDays) }],
      ['block_over_supplier_limit', { enabled: form.blockOverSupplierLimit }],
      [
        'shop_details',
        {
          ...current('shop_details'),
          name: form.shopName,
          address: form.shopAddress,
          phone: form.shopPhone,
          vat_registration_no: form.vatRegistrationNo
        }
      ],
      ['receipt_settings', { ...current('receipt_settings'), footer: form.receiptFooter }],
      ...orderReturnWindowUpdates(returnWindowFromSettings(settings), returnWindow)
    ];
    // Only send keys that exist and actually changed (each PUT is its own audited change).
    const changed = updates.filter(
      ([k, v]) => settings.some((s) => s.key === k) && JSON.stringify(current(k)) !== JSON.stringify(v)
    );
    if (changed.length === 0) {
      setStatusMessage('No changes to save.');
      return;
    }
    setIsSavingForm(true);
    try {
      for (const [k, v] of changed) {
        await api.put(`/settings/${k}`, { value: v });
      }
      setStatusMessage(`Saved ${changed.map(([k]) => k).join(', ')} (audited).`);
      await loadSettings();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to save settings'));
      await loadSettings();
    } finally {
      setIsSavingForm(false);
    }
  };

  const field = (label: string, key: keyof BusinessForm, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="block text-[11px] font-semibold text-slate-600">
      {label}
      <input
        aria-label={label}
        value={String(form?.[key] ?? '')}
        onChange={(e) => setForm((f) => (f ? { ...f, [key]: e.target.value } : f))}
        className="mt-1 w-full px-2 py-1.5 border border-slate-300 rounded text-xs font-normal text-slate-900"
        {...props}
      />
    </label>
  );

  const toggle = (label: string, key: 'pricesIncludeTax' | 'blockOverSupplierLimit', help: string) => (
    <label className="flex items-start gap-2 text-[11px] text-slate-700">
      <input
        type="checkbox"
        aria-label={label}
        checked={Boolean(form?.[key])}
        onChange={(e) => setForm((f) => (f ? { ...f, [key]: e.target.checked } : f))}
        className="mt-0.5"
      />
      <span>
        <span className="font-semibold">{label}</span>
        <span className="block text-slate-500">{help}</span>
      </span>
    </label>
  );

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
        <>
        {form && (
          <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm space-y-3" data-testid="business-settings-form">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-900">Billing, VAT & returns</h3>
              <button
                type="button"
                disabled={isSavingForm}
                onClick={saveBusinessForm}
                className="inline-flex items-center space-x-1 px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-xs font-semibold disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{isSavingForm ? 'Saving...' : 'Save business settings'}</span>
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {field('VAT rate (%)', 'taxRate', { inputMode: 'decimal' })}
              {field('Loose price rounding (Rs.)', 'looseStep', { inputMode: 'decimal' })}
              {field('Customer return window (days)', 'returnWindowDays', { inputMode: 'numeric' })}
            </div>
            <fieldset className="border border-slate-200 rounded p-3 space-y-2">
              <legend className="px-1 text-[11px] font-bold text-slate-700">Near-expiry returns to suppliers (days before expiry)</legend>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {(
                  [
                    ['Start listing at', 'start'],
                    ['Urgent from', 'urgent'],
                    ['Supplier deadline', 'deadline']
                  ] as const
                ).map(([label, key]) => (
                  <label key={key} className="block text-[11px] font-semibold text-slate-600">
                    {label}
                    <input
                      aria-label={label}
                      inputMode="numeric"
                      value={returnWindow[key]}
                      onChange={(e) => setReturnWindow((w) => ({ ...w, [key]: e.target.value }))}
                      className="mt-1 w-full px-2 py-1.5 border border-slate-300 rounded text-xs font-normal text-slate-900"
                    />
                  </label>
                ))}
              </div>
              <p className="text-[11px] text-slate-500">
                Start must be more than urgent, and urgent at least the deadline. A supplier can have its own window on the Suppliers page.
                This only lists stock; it never blocks selling.
              </p>
            </fieldset>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {toggle('Prices include VAT', 'pricesIncludeTax', 'On: shelf prices already contain VAT (VAT is shown inside the total). Off: VAT is added on top.')}
              {toggle('Block purchases over supplier credit limit', 'blockOverSupplierLimit', 'Off: a GRN over the limit is saved with a warning. On: it is refused.')}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {field('Shop name', 'shopName')}
              {field('Shop phone', 'shopPhone')}
              {field('Shop address', 'shopAddress')}
              {field('VAT registration no.', 'vatRegistrationNo')}
            </div>
            {field('Receipt footer', 'receiptFooter')}
          </div>
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {settings.filter((s) => !(STRUCTURED_KEYS as readonly string[]).includes(s.key)).map((s) => (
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
        </>
      )}
    </div>
  );
};
