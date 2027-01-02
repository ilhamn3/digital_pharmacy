import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  MonthlyReportsContent,
  createMonthlyReportsQueryClient,
  ReportLogsResponse
} from '../pages/MonthlyReportsPage.js';
import { AppShell } from '../components/AppShell.js';
import * as AuthContextModule from '../context/AuthContext.js';
import { api } from '../utils/api.js';
import { UserRole } from '../types/auth.js';

vi.mock('../utils/api.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/api.js')>('../utils/api.js');
  return {
    ...actual,
    api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
    getAccessToken: vi.fn(() => 'mock-access-token'),
    refreshAccessToken: vi.fn(async () => 'fresh-token')
  };
});

const SAMPLE_LOGS_RESPONSE: ReportLogsResponse = {
  logs: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      periodMonth: '2026-11',
      status: 'failed',
      recipients: ['owner@pharmacy.lk'],
      llmModel: null,
      validationPassed: false,
      fallbackUsed: true,
      hasPdf: true,
      error: 'Resend rate/quota limit HTTP 429',
      tokenUsage: null,
      forced: false,
      isTest: false,
      createdAt: '2026-12-01T00:35:00Z',
      sentAt: null
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      periodMonth: '2026-10',
      status: 'sent',
      recipients: ['owner@pharmacy.lk', 'partner@pharmacy.lk'],
      llmModel: 'gemini-3.5-flash-lite',
      validationPassed: true,
      fallbackUsed: false,
      hasPdf: true,
      error: null,
      tokenUsage: { total_tokens: 1800 },
      forced: false,
      isTest: false,
      createdAt: '2026-11-01T00:31:00Z',
      sentAt: '2026-11-01T00:31:15Z'
    }
  ],
  pagination: { page: 1, limit: 10, total: 2, totalPages: 1 },
  latestFailed: {
    id: '11111111-1111-4111-8111-111111111111',
    periodMonth: '2026-11',
    error: 'Resend rate/quota limit HTTP 429',
    createdAt: '2026-12-01T00:35:00Z'
  },
  failedMonths: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      periodMonth: '2026-11',
      error: 'Resend rate/quota limit HTTP 429',
      createdAt: '2026-12-01T00:35:00Z'
    }
  ],
  sentMonths: ['2026-10']
};

function renderPage() {
  const qc = createMonthlyReportsQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <MonthlyReportsContent />
    </QueryClientProvider>
  );
}

describe('MonthlyReportsPage (Phase 3 Ch.8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith('/report-jobs/report-recipients')) {
        return { recipients: ['owner@pharmacy.lk'] };
      }
      if (endpoint.startsWith('/report-jobs/report-logs')) {
        return SAMPLE_LOGS_RESPONSE;
      }
      return {};
    });
  });

  it('renders failure banner, recipients editor, and history table with fallback flag', async () => {
    renderPage();

    // Failure banner appears for unresolved failed month
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Monthly report failed (2026-11)');
    expect(alert.textContent).toContain('Resend rate/quota limit HTTP 429');

    // Existing recipient shown in both editor and "Will send to:" preview
    expect((await screen.findAllByText('owner@pharmacy.lk')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/will send to:/i)).toBeTruthy();

    // History table shows both rows, fallback badge, and AI insights badge
    expect(await screen.findByText('Fallback (Numbers Only)')).toBeTruthy();
    expect(screen.getByText('AI Insights')).toBeTruthy();
    expect(screen.getAllByText('Download PDF')).toHaveLength(2);
  });

  it('disables Send Now and Retry while recipients have unsaved changes, then saves and re-enables', async () => {
    vi.mocked(api.put).mockResolvedValueOnce({
      recipients: ['owner@pharmacy.lk', 'partner@pharmacy.lk']
    });

    renderPage();
    await screen.findByText(/will send to:/i);

    const sendNowBtn = screen.getByRole('button', { name: /send now/i }) as HTMLButtonElement;
    const retryBtn = screen.getByRole('button', { name: /retry 2026-11/i }) as HTMLButtonElement;
    expect(sendNowBtn.disabled).toBe(false);
    expect(retryBtn.disabled).toBe(false);

    const input = screen.getByLabelText('New recipient email');
    fireEvent.change(input, { target: { value: 'partner@pharmacy.lk' } });
    fireEvent.click(screen.getByRole('button', { name: /add/i }));

    expect(screen.getByText('partner@pharmacy.lk')).toBeTruthy();
    // Unsaved changes disable Send Now and Retry and warn the owner
    expect(sendNowBtn.disabled).toBe(true);
    expect(retryBtn.disabled).toBe(true);
    expect(screen.getByText(/unsaved recipient changes/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /save recipients/i }));

    await waitFor(() => {
      expect(api.put).toHaveBeenCalledWith('/report-jobs/report-recipients', {
        recipients: ['owner@pharmacy.lk', 'partner@pharmacy.lk']
      });
    });
    expect(await screen.findByText('Report recipients saved.')).toBeTruthy();
    expect(sendNowBtn.disabled).toBe(false);
    expect(retryBtn.disabled).toBe(false);
  });

  it('triggers Retry with force=false, Send Now (with force), and Send Test to Me', async () => {
    vi.mocked(api.post).mockResolvedValue({
      status: 'sent',
      period_month: '2026-10',
      fallback_used: false
    });

    renderPage();
    await screen.findByText(/will send to:/i);

    // Retry button sends force: false to preserve already-sent protection
    fireEvent.click(screen.getByRole('button', { name: /retry 2026-11/i }));
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/report-jobs/send-now', {
        month: '2026-11',
        force: false
      });
    });

    const monthInput = screen.getByLabelText('Report Month');
    fireEvent.change(monthInput, { target: { value: '2026-10' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /send now/i }));

    // Because 2026-10 was already sent, clicking Send Now with force opens a confirmation dialog first
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Confirm Forced Re-send (2026-10)');
    expect(dialog.textContent).toContain('owner@pharmacy.lk');
    expect(api.post).not.toHaveBeenCalledWith('/report-jobs/send-now', {
      month: '2026-10',
      force: true
    });

    // Clicking Cancel closes the dialog without sending
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).not.toHaveBeenCalledWith('/report-jobs/send-now', {
      month: '2026-10',
      force: true
    });

    // Re-open and confirm -> triggers force: true
    fireEvent.click(screen.getByRole('button', { name: /send now/i }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: /confirm re-send/i }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/report-jobs/send-now', {
        month: '2026-10',
        force: true
      });
    });

    fireEvent.click(screen.getByRole('button', { name: /send test to me/i }));
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/report-jobs/send-test', {
        month: '2026-10'
      });
    });
  });

  it('restricts /monthly-reports navigation and access to owner role only in AppShell', async () => {
    const renderShellFor = (role: UserRole) => {
      window.history.pushState({}, '', '/monthly-reports');
      vi.spyOn(AuthContextModule, 'useAuth').mockReturnValue({
        user: {
          id: 'u-1',
          username: role,
          fullName: `Test ${role}`,
          role,
          isActive: true,
          mustChangePassword: false
        },
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        refreshUser: vi.fn()
      } as any);
      return render(<AppShell />);
    };

    const { unmount } = renderShellFor('pharmacist');
    expect(screen.queryByText('Monthly Reports')).toBeNull();
    expect(await screen.findByText(/403 — access denied/i)).toBeTruthy();
    unmount();

    const { unmount: unmountCashier } = renderShellFor('cashier');
    expect(screen.queryByText('Monthly Reports')).toBeNull();
    expect(await screen.findByText(/403 — access denied/i)).toBeTruthy();
    unmountCashier();

    const { unmount: unmountOwner } = renderShellFor('owner');
    expect(screen.getAllByText('Monthly Reports').length).toBeGreaterThanOrEqual(1);
    expect(await screen.findByText('Monthly Business Reports')).toBeTruthy();
    unmountOwner();
  });
});
