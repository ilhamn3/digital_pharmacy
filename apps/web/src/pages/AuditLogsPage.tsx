import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../utils/api.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { Loader2, AlertTriangle, ChevronDown, ChevronRight, ChevronLeft } from 'lucide-react';

interface AuditLogRow {
  id: string;
  userId: string | null;
  username: string | null;
  userFullName: string | null;
  action: string;
  entity: string;
  entityId: string;
  beforeState: any;
  afterState: any;
  ipAddress: string | null;
  createdAt: string;
}

const PAGE_SIZE = 50;

export const AuditLogsPage: React.FC = () => {
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [actionFilter, setActionFilter] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [userIdFilter, setUserIdFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLogs = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset)
      });
      if (actionFilter.trim()) params.set('action', actionFilter.trim());
      if (entityFilter.trim()) params.set('entity', entityFilter.trim());
      if (userIdFilter.trim()) params.set('userId', userIdFilter.trim());
      if (startDate) params.set('startDate', startDate);
      if (endDate) params.set('endDate', endDate);

      const res = await api.get<{ total: number; logs: AuditLogRow[] }>(
        `/audit-logs?${params.toString()}`
      );
      setLogs(res.logs || []);
      setTotal(res.total || 0);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load audit logs'));
    } finally {
      setIsLoading(false);
    }
  }, [offset, actionFilter, entityFilter, userIdFilter, startDate, endDate]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm grid grid-cols-2 md:grid-cols-5 gap-2 text-xs">
        <input
          type="text"
          value={actionFilter}
          onChange={(e) => {
            setOffset(0);
            setActionFilter(e.target.value);
          }}
          placeholder="Action (e.g. SALE_RETURN)"
          className="px-3 py-1.5 border border-slate-300 rounded-lg"
        />
        <input
          type="text"
          value={entityFilter}
          onChange={(e) => {
            setOffset(0);
            setEntityFilter(e.target.value);
          }}
          placeholder="Entity (e.g. PRODUCT)"
          className="px-3 py-1.5 border border-slate-300 rounded-lg"
        />
        <input
          type="text"
          value={userIdFilter}
          onChange={(e) => {
            setOffset(0);
            setUserIdFilter(e.target.value);
          }}
          placeholder="User UUID"
          className="px-3 py-1.5 border border-slate-300 rounded-lg font-mono"
        />
        <input
          type="date"
          value={startDate}
          onChange={(e) => {
            setOffset(0);
            setStartDate(e.target.value);
          }}
          className="px-3 py-1.5 border border-slate-300 rounded-lg"
        />
        <input
          type="date"
          value={endDate}
          onChange={(e) => {
            setOffset(0);
            setEndDate(e.target.value);
          }}
          className="px-3 py-1.5 border border-slate-300 rounded-lg"
        />
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
            <tr>
              <th className="px-4 py-2.5">Timestamp</th>
              <th className="px-3 py-2.5">User</th>
              <th className="px-3 py-2.5">Action</th>
              <th className="px-3 py-2.5">Entity</th>
              <th className="px-3 py-2.5">IP</th>
              <th className="px-4 py-2.5 text-right">Payload</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {isLoading ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
                  Loading audit logs...
                </td>
              </tr>
            ) : logs.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                  No audit log entries match the current filters.
                </td>
              </tr>
            ) : (
              logs.map((l) => {
                const isExpanded = expandedId === l.id;
                return (
                  <React.Fragment key={l.id}>
                    <tr className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 whitespace-nowrap">{new Date(l.createdAt).toLocaleString()}</td>
                      <td className="px-3 py-2.5 font-medium">{l.username || 'system'}</td>
                      <td className="px-3 py-2.5 font-mono font-semibold text-slate-800">{l.action}</td>
                      <td className="px-3 py-2.5">
                        <span className="font-mono">{l.entity}</span>{' '}
                        <span className="text-[10px] text-slate-400 font-mono">{l.entityId}</span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-slate-500">{l.ipAddress || '—'}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => setExpandedId(isExpanded ? null : l.id)}
                          className="inline-flex items-center space-x-1 px-2 py-1 border border-slate-200 rounded hover:bg-slate-100"
                        >
                          {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                          <span>JSON</span>
                        </button>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="bg-slate-50">
                        <td colSpan={6} className="px-4 py-3">
                          <div className="grid grid-cols-2 gap-3 text-[11px] font-mono">
                            <div>
                              <div className="font-bold text-slate-600 mb-1">beforeState</div>
                              <pre className="p-2 bg-white border border-slate-200 rounded overflow-x-auto max-h-48">
                                {JSON.stringify(l.beforeState, null, 2)}
                              </pre>
                            </div>
                            <div>
                              <div className="font-bold text-slate-600 mb-1">afterState</div>
                              <pre className="p-2 bg-white border border-slate-200 rounded overflow-x-auto max-h-48">
                                {JSON.stringify(l.afterState, null, 2)}
                              </pre>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>

        <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
          <span>
            Showing {logs.length === 0 ? 0 : offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}
          </span>
          <div className="flex items-center space-x-1">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={offset + PAGE_SIZE >= total}
              onClick={() => setOffset(offset + PAGE_SIZE)}
              className="px-2 py-1 border border-slate-300 rounded disabled:opacity-40"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
