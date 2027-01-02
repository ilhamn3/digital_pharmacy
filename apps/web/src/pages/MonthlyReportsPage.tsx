import React, { useEffect, useMemo, useState } from 'react';
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient
} from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  Mail,
  Plus,
  RefreshCw,
  Send,
  Trash2
} from 'lucide-react';
import { api, ApiError, getAccessToken, refreshAccessToken } from '../utils/api.js';
import { colomboToday, previousMonth } from '../utils/reportFormat.js';

export interface ReportLogItem {
  id: string;
  periodMonth: string;
  status: 'pending' | 'generated' | 'sent' | 'failed';
  recipients: string[];
  llmModel: string | null;
  validationPassed: boolean | null;
  fallbackUsed: boolean;
  hasPdf: boolean;
  error: string | null;
  tokenUsage: Record<string, unknown> | null;
  forced: boolean;
  isTest: boolean;
  createdAt: string;
  sentAt: string | null;
}

export interface FailedMonthSummary {
  id: string;
  periodMonth: string;
  error: string | null;
  createdAt: string;
}

export interface ReportLogsResponse {
  logs: ReportLogItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  latestFailed: FailedMonthSummary | null;
  failedMonths?: FailedMonthSummary[];
  sentMonths?: string[];
}

export interface ExpiryAlertsJobRunResponse {
  status: string;
  week_key: string;
  as_of?: string | null;
  total_items?: number;
  is_test?: boolean;
  forced?: boolean;
  recipient_count?: number;
  error?: string | null;
}

export interface ReportJobRunResponse {
  status: string;
  period_month: string;
  report_log_id?: string | null;
  is_test?: boolean;
  forced?: boolean;
  fallback_used?: boolean;
  recipient_count?: number;
  error?: string | null;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function createMonthlyReportsQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false
      }
    }
  });
}

function formatColomboTimestamp(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(d);
}

export async function downloadReportPdf(id: string, periodMonth: string): Promise<void> {
  const url = `/api/v1/report-jobs/report-logs/${encodeURIComponent(id)}/pdf`;
  const runFetch = (token: string | null) =>
    fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });

  let res = await runFetch(getAccessToken());
  if (res.status === 401) {
    const fresh = await refreshAccessToken();
    if (fresh) res = await runFetch(fresh);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.message || `PDF download failed (HTTP ${res.status})`, body.error);
  }

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = `monthly-report-${periodMonth}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export const MonthlyReportsContent: React.FC = () => {
  const queryClient = useQueryClient();
  const defaultMonth = useMemo(() => previousMonth(colomboToday().slice(0, 7)), []);

  const [selectedMonth, setSelectedMonth] = useState<string>(defaultMonth);
  const [forceResend, setForceResend] = useState<boolean>(false);
  const [confirmForceResendOpen, setConfirmForceResendOpen] = useState<boolean>(false);
  const [page, setPage] = useState<number>(1);

  const [recipientsDraft, setRecipientsDraft] = useState<string[]>([]);
  const [recipientsDirty, setRecipientsDirty] = useState<boolean>(false);
  const [newEmail, setNewEmail] = useState<string>('');
  const [emailInputError, setEmailInputError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const recipientsQuery = useQuery({
    queryKey: ['report-recipients'],
    queryFn: () => api.get<{ recipients: string[] }>('/report-jobs/report-recipients')
  });

  const logsQuery = useQuery({
    queryKey: ['report-logs', page],
    queryFn: () => api.get<ReportLogsResponse>(`/report-jobs/report-logs?page=${page}&limit=10`)
  });

  useEffect(() => {
    if (recipientsQuery.data && !recipientsDirty) {
      setRecipientsDraft(recipientsQuery.data.recipients);
    }
  }, [recipientsQuery.data, recipientsDirty]);

  const saveRecipientsMutation = useMutation({
    mutationFn: (recipients: string[]) =>
      api.put<{ recipients: string[] }>('/report-jobs/report-recipients', { recipients }),
    onSuccess: (data) => {
      setRecipientsDraft(data.recipients);
      setRecipientsDirty(false);
      queryClient.setQueryData(['report-recipients'], data);
      setActionMessage({ kind: 'success', text: 'Report recipients saved.' });
    },
    onError: (err: Error) => {
      setActionMessage({ kind: 'error', text: err.message || 'Failed to save recipients.' });
    }
  });

  const sendNowMutation = useMutation({
    mutationFn: (vars: { month: string; force: boolean }) =>
      api.post<ReportJobRunResponse>('/report-jobs/send-now', vars),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['report-logs'] });
      if (data.status === 'skipped_already_sent') {
        setActionMessage({
          kind: 'success',
          text: `Report for ${data.period_month} was already sent. Enable "Force resend" to send again.`
        });
      } else if (data.status === 'failed') {
        setActionMessage({
          kind: 'error',
          text: data.error || `Monthly report for ${data.period_month} failed.`
        });
      } else {
        setActionMessage({
          kind: 'success',
          text: `Monthly report for ${data.period_month} sent (${data.fallback_used ? 'numbers-only fallback' : 'with AI insights'}).`
        });
      }
    },
    onError: (err: Error) => {
      queryClient.invalidateQueries({ queryKey: ['report-logs'] });
      setActionMessage({ kind: 'error', text: err.message || 'Failed to send monthly report.' });
    }
  });

  const sendTestMutation = useMutation({
    mutationFn: (month: string) =>
      api.post<ReportJobRunResponse>('/report-jobs/send-test', { month }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['report-logs'] });
      setActionMessage({
        kind: 'success',
        text: `Test report for ${data.period_month} sent to your owner email.`
      });
    },
    onError: (err: Error) => {
      queryClient.invalidateQueries({ queryKey: ['report-logs'] });
      setActionMessage({ kind: 'error', text: err.message || 'Failed to send test report.' });
    }
  });

  const sendExpiryNowMutation = useMutation({
    mutationFn: (force: boolean) =>
      api.post<ExpiryAlertsJobRunResponse>('/report-jobs/expiry-alerts/send-now', { force }),
    onSuccess: (data) => {
      if (data.status === 'skipped_empty') {
        setActionMessage({
          kind: 'success',
          text: 'No near-expiry or expired batches require an alert right now (no email sent).'
        });
      } else if (data.status === 'skipped_already_sent') {
        setActionMessage({
          kind: 'success',
          text: `Weekly expiry alert for ${data.week_key} was already sent.`
        });
      } else {
        setActionMessage({
          kind: 'success',
          text: `Weekly expiry alert (${data.total_items ?? 0} batches) sent to saved recipients.`
        });
      }
    },
    onError: (err: Error) => {
      setActionMessage({ kind: 'error', text: err.message || 'Failed to send expiry alert.' });
    }
  });

  const sendExpiryTestMutation = useMutation({
    mutationFn: () => api.post<ExpiryAlertsJobRunResponse>('/report-jobs/expiry-alerts/send-test', {}),
    onSuccess: (data) => {
      if (data.status === 'skipped_empty') {
        setActionMessage({
          kind: 'success',
          text: 'No near-expiry or expired batches right now (no test alert email sent).'
        });
      } else {
        setActionMessage({
          kind: 'success',
          text: `Test expiry alert (${data.total_items ?? 0} batches) sent to your owner email.`
        });
      }
    },
    onError: (err: Error) => {
      setActionMessage({ kind: 'error', text: err.message || 'Failed to send test expiry alert.' });
    }
  });

  const handleAddRecipient = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newEmail.trim().toLowerCase();
    if (!cleaned || !SIMPLE_EMAIL_RE.test(cleaned)) {
      setEmailInputError('Enter a valid email address.');
      return;
    }
    if (recipientsDraft.includes(cleaned)) {
      setEmailInputError('This email is already in the list.');
      return;
    }
    setRecipientsDraft((prev) => [...prev, cleaned]);
    setRecipientsDirty(true);
    setNewEmail('');
    setEmailInputError(null);
  };

  const handleRemoveRecipient = (email: string) => {
    setRecipientsDraft((prev) => prev.filter((item) => item !== email));
    setRecipientsDirty(true);
  };

  const handleDownloadPdf = async (log: ReportLogItem) => {
    setDownloadingId(log.id);
    setActionMessage(null);
    try {
      await downloadReportPdf(log.id, log.periodMonth);
    } catch (err) {
      setActionMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to download PDF.'
      });
    } finally {
      setDownloadingId(null);
    }
  };

  const savedRecipients = recipientsQuery.data?.recipients ?? [];
  const unresolvedFailures: FailedMonthSummary[] =
    logsQuery.data?.failedMonths ?? (logsQuery.data?.latestFailed ? [logsQuery.data.latestFailed] : []);
  const logs = logsQuery.data?.logs ?? [];
  const pagination = logsQuery.data?.pagination;
  const canSendToRecipients = !recipientsDirty && savedRecipients.length > 0;
  const sentMonthsSet = useMemo(() => {
    const set = new Set<string>(logsQuery.data?.sentMonths ?? []);
    for (const log of logs) {
      if (log.status === 'sent' && !log.isTest) {
        set.add(log.periodMonth);
      }
    }
    return set;
  }, [logsQuery.data?.sentMonths, logs]);
  const isSelectedMonthAlreadySent = Boolean(selectedMonth && sentMonthsSet.has(selectedMonth));

  const handleSendNowClick = () => {
    if (!selectedMonth) return;
    if (forceResend && isSelectedMonthAlreadySent) {
      setConfirmForceResendOpen(true);
      return;
    }
    sendNowMutation.mutate({ month: selectedMonth, force: forceResend });
  };

  const handleConfirmForceResend = () => {
    setConfirmForceResendOpen(false);
    sendNowMutation.mutate({ month: selectedMonth, force: true });
  };

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Mail className="w-6 h-6 text-teal-700" />
            Monthly Business Reports
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Automated monthly PDF &amp; email reports run on the 1st of each month at 06:00 Asia/Colombo.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            queryClient.invalidateQueries({ queryKey: ['report-recipients'] });
            queryClient.invalidateQueries({ queryKey: ['report-logs'] });
          }}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className="w-4 h-4" />
          Refresh
        </button>
      </div>

      {/* Failure warning banner for every month whose latest non-test run failed */}
      {unresolvedFailures.length > 0 && (
        <div
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 p-4 space-y-3"
        >
          {unresolvedFailures.map((failed) => (
            <div
              key={failed.id}
              className="flex flex-wrap items-start justify-between gap-3"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-red-600 mt-0.5 shrink-0" />
                <div>
                  <p className="font-semibold text-red-900">
                    Monthly report failed ({failed.periodMonth})
                  </p>
                  <p className="text-sm text-red-800 mt-0.5">
                    {failed.error || 'Email delivery failed after retries.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={!canSendToRecipients || sendNowMutation.isPending || sendTestMutation.isPending}
                onClick={() => sendNowMutation.mutate({ month: failed.periodMonth, force: false })}
                className="px-3 py-1.5 text-sm font-medium rounded-md bg-red-700 text-white hover:bg-red-800 disabled:opacity-50"
              >
                Retry {failed.periodMonth}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Action feedback banner */}
      {actionMessage && (
        <div
          role="status"
          className={`rounded-lg border p-3 text-sm flex items-center gap-2 ${
            actionMessage.kind === 'success'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : 'border-red-300 bg-red-50 text-red-900'
          }`}
        >
          {actionMessage.kind === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
          )}
          <span>{actionMessage.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Recipients Editor */}
        <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Report Recipients</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Owner and partner email addresses receiving the monthly PDF report.
            </p>
          </div>

          <form onSubmit={handleAddRecipient} className="flex gap-2">
            <input
              type="email"
              aria-label="New recipient email"
              placeholder="partner@pharmacy.lk"
              value={newEmail}
              onChange={(e) => {
                setNewEmail(e.target.value);
                if (emailInputError) setEmailInputError(null);
              }}
              className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-lg bg-slate-800 text-white hover:bg-slate-900"
            >
              <Plus className="w-4 h-4" />
              Add
            </button>
          </form>
          {emailInputError && <p className="text-xs text-red-600">{emailInputError}</p>}

          {recipientsQuery.isLoading ? (
            <p className="text-sm text-slate-500 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading recipients...
            </p>
          ) : recipientsDraft.length === 0 ? (
            <p className="text-sm text-slate-500 italic">
              No recipients configured yet. Add at least one email address to enable monthly delivery.
            </p>
          ) : (
            <ul className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
              {recipientsDraft.map((email) => (
                <li key={email} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span className="text-slate-800 font-medium break-all">{email}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${email}`}
                    onClick={() => handleRemoveRecipient(email)}
                    className="text-slate-400 hover:text-red-600 p-1"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="flex justify-end">
            <button
              type="button"
              disabled={!recipientsDirty || saveRecipientsMutation.isPending}
              onClick={() => saveRecipientsMutation.mutate(recipientsDraft)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50"
            >
              {saveRecipientsMutation.isPending && <Loader2 className="w-4 h-4 animate-spin" />}
              Save Recipients
            </button>
          </div>
        </section>

        {/* Manual Trigger Card */}
        <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Send Report Manually</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Trigger a report for any completed month (rate-limited to 3 sends per 10 minutes).
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <label htmlFor="report-month-picker" className="block text-sm font-medium text-slate-700 mb-1">
                Report Month
              </label>
              <input
                id="report-month-picker"
                type="month"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
            </div>

            <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={forceResend}
                onChange={(e) => setForceResend(e.target.checked)}
                className="rounded border-slate-300 text-teal-700 focus:ring-teal-600"
              />
              Force resend even if already sent for this month
            </label>

            {recipientsDirty ? (
              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                You have unsaved recipient changes. Save Recipients before sending.
              </p>
            ) : savedRecipients.length > 0 ? (
              <p className="text-xs text-slate-600">
                Will send to: <span className="font-medium text-slate-800">{savedRecipients.join(', ')}</span>
              </p>
            ) : (
              <p className="text-xs text-slate-500 italic">
                Add and save at least one recipient to enable Send Now.
              </p>
            )}
          </div>

          <div className="flex flex-wrap gap-3 pt-2">
            <button
              type="button"
              disabled={!selectedMonth || !canSendToRecipients || sendNowMutation.isPending || sendTestMutation.isPending}
              onClick={handleSendNowClick}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50"
            >
              {sendNowMutation.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              Send Now
            </button>

            <button
              type="button"
              disabled={!selectedMonth || sendNowMutation.isPending || sendTestMutation.isPending}
              onClick={() => sendTestMutation.mutate(selectedMonth)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              {sendTestMutation.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Mail className="w-4 h-4" />
              )}
              Send Test to Me
            </button>
          </div>

          <div className="pt-4 border-t border-slate-200 space-y-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Weekly Expiry &amp; Return Alerts</h3>
              <p className="text-xs text-slate-500">
                Runs Mondays at 08:00 Asia/Colombo (numbers &amp; table only; skips if zero batches need action).
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!canSendToRecipients || sendExpiryNowMutation.isPending || sendExpiryTestMutation.isPending}
                onClick={() => sendExpiryNowMutation.mutate(false)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 disabled:opacity-50"
              >
                {sendExpiryNowMutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Send Expiry Alert Now
              </button>
              <button
                type="button"
                disabled={sendExpiryNowMutation.isPending || sendExpiryTestMutation.isPending}
                onClick={() => sendExpiryTestMutation.mutate()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50"
              >
                {sendExpiryTestMutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Send Expiry Test to Me
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Confirmation dialog before a forced re-send to recipients who already received that month */}
      {confirmForceResendOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-force-resend-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-5 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
              <div>
                <h3 id="confirm-force-resend-title" className="text-base font-semibold text-slate-900">
                  Confirm Forced Re-send ({selectedMonth})
                </h3>
                <p className="text-sm text-slate-600 mt-1">
                  The monthly report for <strong>{selectedMonth}</strong> was already sent. Re-sending will email{' '}
                  <strong>{savedRecipients.join(', ')}</strong> again.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmForceResendOpen(false)}
                className="px-3 py-1.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmForceResend}
                className="px-3 py-1.5 text-sm font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800"
              >
                Confirm Re-send
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Report History Table */}
      <section className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">Report History</h2>
          {pagination && (
            <span className="text-xs text-slate-500">
              {pagination.total} run{pagination.total === 1 ? '' : 's'}
            </span>
          )}
        </div>

        {logsQuery.isLoading ? (
          <div className="p-6 text-sm text-slate-500 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading report history...
          </div>
        ) : logsQuery.isError ? (
          <div className="p-6 text-sm text-red-700">Failed to load report history.</div>
        ) : logs.length === 0 ? (
          <div className="p-6 text-sm text-slate-500 italic">No monthly reports have been generated yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-3 font-semibold">Period</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold">Insights</th>
                  <th className="px-4 py-3 font-semibold">Recipients</th>
                  <th className="px-4 py-3 font-semibold">Sent / Created</th>
                  <th className="px-4 py-3 font-semibold text-right">PDF</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-slate-900">
                      {log.periodMonth}
                      {log.isTest && (
                        <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">
                          Test
                        </span>
                      )}
                      {log.forced && !log.isTest && (
                        <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800">
                          Forced
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-block text-xs font-semibold px-2 py-0.5 rounded-full ${
                          log.status === 'sent'
                            ? 'bg-emerald-100 text-emerald-800'
                            : log.status === 'failed'
                              ? 'bg-red-100 text-red-800'
                              : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {log.status}
                      </span>
                      {log.error && (
                        <p className="text-xs text-red-700 mt-1 max-w-xs truncate" title={log.error}>
                          {log.error}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {log.fallbackUsed ? (
                        <span className="inline-block text-xs font-medium px-2 py-0.5 rounded bg-amber-100 text-amber-900">
                          Fallback (Numbers Only)
                        </span>
                      ) : log.validationPassed ? (
                        <span className="inline-block text-xs font-medium px-2 py-0.5 rounded bg-sky-100 text-sky-900">
                          AI Insights
                        </span>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-700">{log.recipients.length}</td>
                    <td className="px-4 py-3 text-slate-600">
                      {formatColomboTimestamp(log.sentAt || log.createdAt)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {log.hasPdf ? (
                        <button
                          type="button"
                          disabled={downloadingId === log.id}
                          onClick={() => handleDownloadPdf(log)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-slate-300 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                        >
                          {downloadingId === log.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          Download PDF
                        </button>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pagination && pagination.totalPages > 1 && (
          <div className="px-5 py-3 border-t border-slate-200 flex items-center justify-between text-sm">
            <span className="text-slate-600">
              Page {pagination.page} of {pagination.totalPages}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 rounded border border-slate-300 disabled:opacity-50"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={page >= pagination.totalPages}
                onClick={() => setPage((p) => p + 1)}
                className="px-3 py-1 rounded border border-slate-300 disabled:opacity-50"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};

export const MonthlyReportsPage: React.FC = () => {
  const queryClient = useMemo(() => createMonthlyReportsQueryClient(), []);
  return (
    <QueryClientProvider client={queryClient}>
      <MonthlyReportsContent />
    </QueryClientProvider>
  );
};
