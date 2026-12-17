import React, { lazy } from 'react';
import { UserRole } from '../types/auth.js';

export interface RouteEntry {
  path: string;
  label: string;
  roles: UserRole[];
  group: 'pos' | 'backoffice' | 'admin';
  element: React.LazyExoticComponent<React.ComponentType<any>>;
  shortcut?: string;
}

// Lazy-loaded screens (teammates can add /dashboard and /reports here only)
const PosBillingView = lazy(() =>
  import('../components/PosBillingView.js').then((m) => ({ default: m.PosBillingView }))
);
const SalesHistoryView = lazy(() =>
  import('../components/SalesHistoryView.js').then((m) => ({ default: m.SalesHistoryView }))
);
const DayEndCloseView = lazy(() =>
  import('../components/DayEndCloseView.js').then((m) => ({ default: m.DayEndCloseView }))
);
const ProductsPage = lazy(() =>
  import('../pages/ProductsPage.js').then((m) => ({ default: m.ProductsPage }))
);
const SuppliersPage = lazy(() =>
  import('../pages/SuppliersPage.js').then((m) => ({ default: m.SuppliersPage }))
);
const CustomersPage = lazy(() =>
  import('../pages/CustomersPage.js').then((m) => ({ default: m.CustomersPage }))
);
const PurchasesPage = lazy(() =>
  import('../pages/PurchasesPage.js').then((m) => ({ default: m.PurchasesPage }))
);
const StockPage = lazy(() =>
  import('../pages/StockPage.js').then((m) => ({ default: m.StockPage }))
);
const UsersPage = lazy(() =>
  import('../pages/UsersPage.js').then((m) => ({ default: m.UsersPage }))
);
const SettingsPage = lazy(() =>
  import('../pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage }))
);
const DashboardPage = lazy(() =>
  import('../pages/DashboardPage.js').then((m) => ({ default: m.DashboardPage }))
);
const SupplierReturnsPage = lazy(() =>
  import('../pages/SupplierReturnsPage.js').then((m) => ({ default: m.SupplierReturnsPage }))
);
const OpeningBalancesPage = lazy(() =>
  import('../pages/OpeningBalancesPage.js').then((m) => ({ default: m.OpeningBalancesPage }))
);
const AuditLogsPage = lazy(() =>
  import('../pages/AuditLogsPage.js').then((m) => ({ default: m.AuditLogsPage }))
);
const MonthlyReportsPage = lazy(() =>
  import('../pages/MonthlyReportsPage.js').then((m) => ({ default: m.MonthlyReportsPage }))
);

export const ROUTE_REGISTRY: RouteEntry[] = [
  {
    path: '/pos',
    label: 'POS Billing',
    roles: ['owner', 'pharmacist', 'cashier'],
    group: 'pos',
    shortcut: 'F2',
    element: PosBillingView
  },
  {
    path: '/sales',
    label: 'Sales History',
    roles: ['owner', 'pharmacist', 'cashier'],
    group: 'pos',
    element: SalesHistoryView
  },
  {
    path: '/day-end',
    label: 'Day-End Close',
    roles: ['owner', 'pharmacist'],
    group: 'pos',
    element: DayEndCloseView
  },
  {
    path: '/dashboard',
    label: 'Dashboard',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: DashboardPage
  },
  {
    path: '/products',
    label: 'Products',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: ProductsPage
  },
  {
    path: '/suppliers',
    label: 'Suppliers',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: SuppliersPage
  },
  {
    path: '/customers',
    label: 'Customers',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: CustomersPage
  },
  {
    path: '/purchases',
    label: 'Purchases (GRN)',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: PurchasesPage
  },
  {
    path: '/stock',
    label: 'Stock & Expiry',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: StockPage
  },
  {
    path: '/supplier-returns',
    label: 'Return to Supplier',
    roles: ['owner', 'pharmacist'],
    group: 'backoffice',
    element: SupplierReturnsPage
  },
  {
    path: '/opening-balances',
    label: 'Opening Balances',
    roles: ['owner'],
    group: 'admin',
    element: OpeningBalancesPage
  },
  {
    path: '/users',
    label: 'Users',
    roles: ['owner'],
    group: 'admin',
    element: UsersPage
  },
  {
    path: '/settings',
    label: 'Settings',
    roles: ['owner'],
    group: 'admin',
    element: SettingsPage
  },
  {
    path: '/audit-logs',
    label: 'Audit Logs',
    roles: ['owner'],
    group: 'admin',
    element: AuditLogsPage
  },
  {
    path: '/monthly-reports',
    label: 'Monthly Reports',
    roles: ['owner'],
    group: 'admin',
    element: MonthlyReportsPage
  }
];

export function normalizeRoutePath(pathname: string): string {
  if (!pathname || pathname === '/') return '/pos';
  return pathname.endsWith('/') && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
}

export function findRoute(pathname: string): RouteEntry | undefined {
  const normalized = normalizeRoutePath(pathname);
  return ROUTE_REGISTRY.find((r) => r.path === normalized);
}
