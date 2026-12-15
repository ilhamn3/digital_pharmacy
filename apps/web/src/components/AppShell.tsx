import React, { useState, useEffect, Suspense } from 'react';
import { useAuth } from '../context/AuthContext.js';
import { OfflineBanner } from './OfflineBanner.js';
import { ForbiddenPage, NotFoundPage } from './RouteStatusPages.js';
import { ROUTE_REGISTRY, findRoute, normalizeRoutePath, RouteEntry } from '../routes/registry.js';
import { UserRole } from '../types/auth.js';
import {
  ShoppingCart,
  History,
  Coins,
  Package,
  Truck,
  Users as UsersIcon,
  ClipboardList,
  Boxes,
  UserCog,
  Settings as SettingsIcon,
  FileText,
  Keyboard,
  LogOut,
  User as UserIcon,
  PanelLeftClose,
  PanelLeftOpen,
  Loader2,
  LayoutDashboard,
  Undo2,
  Upload,
  Mail
} from 'lucide-react';
import { api } from '../utils/api.js';

const ROLE_BADGES: Record<UserRole, { label: string; bg: string; text: string; border: string }> = {
  owner: { label: 'OWNER', bg: 'bg-purple-950', text: 'text-purple-300', border: 'border-purple-700' },
  pharmacist: { label: 'PHARMACIST', bg: 'bg-blue-950', text: 'text-blue-300', border: 'border-blue-700' },
  cashier: { label: 'CASHIER', bg: 'bg-emerald-950', text: 'text-emerald-300', border: 'border-emerald-700' }
};

function getRouteIcon(path: string) {
  switch (path) {
    case '/pos':
      return ShoppingCart;
    case '/sales':
      return History;
    case '/day-end':
      return Coins;
    case '/dashboard':
      return LayoutDashboard;
    case '/products':
      return Package;
    case '/suppliers':
      return Truck;
    case '/customers':
      return UsersIcon;
    case '/purchases':
      return ClipboardList;
    case '/stock':
      return Boxes;
    case '/users':
      return UserCog;
    case '/settings':
      return SettingsIcon;
    case '/audit-logs':
      return FileText;
    case '/supplier-returns':
      return Undo2;
    case '/opening-balances':
      return Upload;
    case '/monthly-reports':
      return Mail;
    default:
      return FileText;
  }
}

export const AppShell: React.FC = () => {
  const { user, logout } = useAuth();
  const [currentPath, setCurrentPath] = useState<string>(() =>
    typeof window !== 'undefined' ? normalizeRoutePath(window.location.pathname) : '/pos'
  );
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);
  const [pendingReturnCount, setPendingReturnCount] = useState<number>(0);
  const canSeePendingReturns = user?.role === 'owner' || user?.role === 'pharmacist';

  // Nav badge: late customer returns waiting to go back to the supplier (owner + pharmacist only).
  useEffect(() => {
    if (!canSeePendingReturns) return;
    let cancelled = false;
    const refresh = () => {
      Promise.resolve()
        .then(() => api.get<{ pendingCount: number; awaitingCreditCount?: number }>('/supplier-returns/pending/count'))
        .then((r) => {
          // Items to send plus shipments' items still waiting for the supplier's credit.
          if (!cancelled) setPendingReturnCount((Number(r?.pendingCount) || 0) + (Number(r?.awaitingCreditCount) || 0));
        })
        .catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener('pending-supplier-returns-changed', refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('pending-supplier-returns-changed', refresh);
    };
  }, [canSeePendingReturns, currentPath]);

  useEffect(() => {
    const onPopState = () => {
      setCurrentPath(normalizeRoutePath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  if (!user) return null;

  const navigate = (path: string) => {
    const normalized = normalizeRoutePath(path);
    if (typeof window !== 'undefined' && window.location.pathname !== normalized) {
      window.history.pushState({}, '', normalized);
    }
    setCurrentPath(normalized);
  };

  const allowedRoutes = ROUTE_REGISTRY.filter((r) => r.roles.includes(user.role));
  const matchedRoute = findRoute(currentPath);
  const isAuthorized = matchedRoute ? matchedRoute.roles.includes(user.role) : false;
  const roleStyle = ROLE_BADGES[user.role] || ROLE_BADGES.cashier;

  const renderGroup = (title: string, items: RouteEntry[]) => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-1">
        {!isSidebarCollapsed && (
          <div className="px-3 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            {title}
          </div>
        )}
        {items.map((route) => {
          const Icon = getRouteIcon(route.path);
          const isActive = currentPath === route.path;
          return (
            <button
              key={route.path}
              type="button"
              onClick={() => navigate(route.path)}
              title={route.label}
              className={`w-full flex items-center ${
                isSidebarCollapsed ? 'justify-center px-2' : 'justify-between px-3'
              } py-2 rounded-lg text-xs font-medium transition-colors ${
                isActive
                  ? 'bg-emerald-600/20 text-emerald-400 border border-emerald-500/30'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
              }`}
            >
              <span className="flex items-center space-x-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                {!isSidebarCollapsed && <span className="truncate">{route.label}</span>}
              </span>
              {route.path === '/supplier-returns' && pendingReturnCount > 0 && (
                <span
                  data-testid="pending-returns-badge"
                  aria-label={`${pendingReturnCount} awaiting supplier return`}
                  className="ml-1 px-1.5 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[10px] font-bold"
                >
                  {pendingReturnCount}
                </span>
              )}
              {!isSidebarCollapsed && route.shortcut && (
                <kbd className="px-1.5 py-0.5 bg-slate-950 text-[9px] text-slate-400 rounded border border-slate-700">
                  {route.shortcut}
                </kbd>
              )}
            </button>
          );
        })}
      </div>
    );
  };

  const posRoutes = allowedRoutes.filter((r) => r.group === 'pos');
  const backofficeRoutes = allowedRoutes.filter((r) => r.group === 'backoffice');
  const adminRoutes = allowedRoutes.filter((r) => r.group === 'admin');

  const ActiveComponent = matchedRoute?.element;

  return (
    <div className="min-h-screen bg-slate-100 flex font-sans select-none">
      {/* Collapsible Sidebar */}
      <aside
        className={`${
          isSidebarCollapsed ? 'w-14' : 'w-56'
        } bg-slate-900 text-white border-r border-slate-800 flex flex-col shrink-0 transition-all duration-150`}
      >
        {/* Brand */}
        <div className="h-14 px-3 flex items-center justify-between border-b border-slate-800">
          {!isSidebarCollapsed && (
            <div className="flex items-center space-x-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-emerald-500 flex items-center justify-center font-bold text-white text-xs shrink-0">
                Rx
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold tracking-wide text-slate-100 truncate">
                  Lanka Health
                </div>
                <div className="text-[10px] text-slate-400 truncate">Pharmacy POS</div>
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={() => setIsSidebarCollapsed((prev) => !prev)}
            title={isSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors mx-auto"
          >
            {isSidebarCollapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 p-2 space-y-3 overflow-y-auto" aria-label="Main Navigation">
          {renderGroup('Counter & Sales', posRoutes)}
          {renderGroup('Inventory & CRM', backofficeRoutes)}
          {renderGroup('Administration', adminRoutes)}
        </nav>

        {/* Bottom User Summary */}
        <div className="p-2.5 border-t border-slate-800 text-xs">
          {!isSidebarCollapsed ? (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center space-x-1.5 text-slate-200 font-medium truncate">
                  <UserIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">{user.fullName || user.username}</span>
                </div>
                <span
                  className={`inline-block mt-1 px-2 py-0.5 rounded-full text-[9px] font-bold border tracking-wider ${roleStyle.bg} ${roleStyle.text} ${roleStyle.border}`}
                >
                  {roleStyle.label}
                </span>
              </div>
              <button
                type="button"
                onClick={logout}
                title="Sign out"
                className="p-1.5 rounded-md text-slate-400 hover:text-red-400 hover:bg-slate-800 transition-colors shrink-0"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={logout}
              title="Sign out"
              className="w-full p-1.5 flex justify-center rounded-md text-slate-400 hover:text-red-400 hover:bg-slate-800 transition-colors"
            >
              <LogOut className="w-4 h-4" />
            </button>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <OfflineBanner />
        <header className="h-12 bg-white border-b border-slate-200 px-4 flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-2">
            <h1 className="text-sm font-bold text-slate-800">
              {matchedRoute && isAuthorized
                ? (matchedRoute.path === '/pos' ? 'POS Terminal' : matchedRoute.label)
                : !matchedRoute
                ? 'Page Not Found'
                : 'Access Denied'}
            </h1>
          </div>
          <div className="flex items-center space-x-2 text-xs">
            {currentPath === '/pos' && (
              <button
                type="button"
                onClick={() => setIsShortcutsOpen(true)}
                title="Keyboard Shortcuts"
                className="flex items-center space-x-1 px-2.5 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 transition-colors"
              >
                <Keyboard className="w-3.5 h-3.5 text-slate-500" />
                <span>Shortcuts</span>
              </button>
            )}
            <span className="text-slate-500 hidden sm:inline">
              {user.fullName || user.username} ({roleStyle.label})
            </span>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          {!matchedRoute ? (
            <NotFoundPage path={currentPath} onBackToPos={() => navigate('/pos')} />
          ) : !isAuthorized ? (
            <ForbiddenPage path={currentPath} onBackToPos={() => navigate('/pos')} />
          ) : ActiveComponent ? (
            <Suspense
              fallback={
                <div className="flex items-center justify-center h-64 text-slate-500 font-medium text-xs">
                  <Loader2 className="w-5 h-5 animate-spin mr-2 text-emerald-600" />
                  <span>Loading screen...</span>
                </div>
              }
            >
              {matchedRoute.path === '/pos' ? (
                <ActiveComponent
                  isShortcutsOpen={isShortcutsOpen}
                  setIsShortcutsOpen={setIsShortcutsOpen}
                />
              ) : (
                <ActiveComponent />
              )}
            </Suspense>
          ) : null}
        </main>
      </div>
    </div>
  );
};
