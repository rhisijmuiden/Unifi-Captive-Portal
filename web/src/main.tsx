import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { Toaster } from 'sonner';
import { Layout } from './components/Layout';
import { Spinner } from './components/ui';
import { ApiError } from './lib/api';
import { useAuth } from './lib/auth';
import { ChangePasswordPage, ForgotPasswordPage, LoginPage, ResetPasswordPage, SetupPage, TwoFactorRequiredPage } from './pages/AuthPages';
import { DashboardPage } from './pages/Dashboard';
import { useApplyBrand } from './lib/brand';
import './i18n';
import './styles.css';

// Every page except the dashboard and the sign-in flow is its own chunk, loaded when first opened.
// The editors carry CodeMirror and dnd-kit, so they are never part of the first load.
const AccountPage = lazy(() => import('./pages/Account').then((m) => ({ default: m.AccountPage })));
const BackupsPage = lazy(() => import('./pages/Backups').then((m) => ({ default: m.BackupsPage })));
const BillingPage = lazy(() => import('./pages/Billing').then((m) => ({ default: m.BillingPage })));
const InvoicesPage = lazy(() => import('./pages/Invoices').then((m) => ({ default: m.InvoicesPage })));
const ConsolesPage = lazy(() => import('./pages/Consoles').then((m) => ({ default: m.ConsolesPage })));
const GuestsPage = lazy(() => import('./pages/Guests').then((m) => ({ default: m.GuestsPage })));
const HostnamesPage = lazy(() => import('./pages/Hostnames').then((m) => ({ default: m.HostnamesPage })));
const NotificationsPage = lazy(() => import('./pages/Notifications').then((m) => ({ default: m.NotificationsPage })));
const PaymentsPage = lazy(() => import('./pages/Payments').then((m) => ({ default: m.PaymentsPage })));
const PortalSettingsPage = lazy(() => import('./pages/PortalSettings').then((m) => ({ default: m.PortalSettingsPage })));
const ReportsPage = lazy(() => import('./pages/Reports').then((m) => ({ default: m.ReportsPage })));
const StatisticsPage = lazy(() => import('./pages/Statistics').then((m) => ({ default: m.StatisticsPage })));
const VoucherPrintPage = lazy(() => import('./pages/Vouchers').then((m) => ({ default: m.VoucherPrintPage })));
const VouchersPage = lazy(() => import('./pages/Vouchers').then((m) => ({ default: m.VouchersPage })));
const HostingSettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.HostingSettingsPage })));
const SecuritySettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SecuritySettingsPage })));
const SmtpSettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SmtpSettingsPage })));
const SsoSettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SsoSettingsPage })));
const LivePage = lazy(() => import('./pages/Live').then((m) => ({ default: m.LivePage })));
const HotelPage = lazy(() => import('./pages/Hotel').then((m) => ({ default: m.HotelPage })));
const MarketingPage = lazy(() => import('./pages/Marketing').then((m) => ({ default: m.MarketingPage })));
const FeedbackPage = lazy(() => import('./pages/Feedback').then((m) => ({ default: m.FeedbackPage })));
const AdsPage = lazy(() => import('./pages/Ads').then((m) => ({ default: m.AdsPage })));
const TenantsPage = lazy(() => import('./pages/Tenants').then((m) => ({ default: m.TenantsPage })));
const BrandingPage = lazy(() => import('./pages/Resellers').then((m) => ({ default: m.BrandingPage })));
const ResellersPage = lazy(() => import('./pages/Resellers').then((m) => ({ default: m.ResellersPage })));
const UsersPage = lazy(() => import('./pages/Users').then((m) => ({ default: m.UsersPage })));
const PortalEditorPage = lazy(() => import('./pages/PortalEditor').then((m) => ({ default: m.PortalEditorPage })));
const MailTemplatesPage = lazy(() => import('./pages/MailTemplates').then((m) => ({ default: m.MailTemplatesPage })));
const ApiPage = lazy(() => import('./pages/Api').then((m) => ({ default: m.ApiPage })));
const MailTemplateEditorPage = lazy(() => import('./pages/MailTemplates').then((m) => ({ default: m.MailTemplateEditorPage })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: (n, err) => !(err instanceof ApiError && err.status < 500) && n < 2, refetchOnWindowFocus: false },
  },
});

function RequireAuth({ children, roles }: { children: ReactNode; roles?: string[] }) {
  const { data, isLoading } = useAuth();
  if (isLoading)
    return (
      <div className="grid min-h-screen place-items-center">
        <Spinner />
      </div>
    );
  if (data?.needsSetup) return <Navigate to="/setup" replace />;
  if (!data?.user) return <Navigate to="/login" replace />;
  if (data.passwordChangeRequired) return <Navigate to="/change-password" replace />;
  if (data.twoFactorSetupRequired) return <Navigate to="/two-factor" replace />;
  if (roles && !roles.includes(data.user.role)) return <Navigate to="/" replace />;
  return <Suspense fallback={<Spinner />}>{children}</Suspense>;
}

// Portal pages belong to a customer's own environment
const TENANT = ['tenant_admin', 'tenant_user'];

/** Accent colour and tab title of a reseller's brand. */
function BrandStyle() {
  useApplyBrand();
  return null;
}

const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  { path: '/setup', element: <SetupPage /> },
  { path: '/forgot-password', element: <ForgotPasswordPage /> },
  { path: '/reset-password', element: <ResetPasswordPage /> },
  { path: '/two-factor', element: <TwoFactorRequiredPage /> },
  { path: '/change-password', element: <ChangePasswordPage /> },
  { path: '/vouchers/print', element: <RequireAuth roles={TENANT}><VoucherPrintPage /></RequireAuth> },
  {
    path: '/',
    element: (
      <RequireAuth>
        <Layout />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <DashboardPage /> },
      { path: 'tenants', element: <RequireAuth roles={['superadmin', 'reseller_admin']}><TenantsPage /></RequireAuth> },
      { path: 'resellers', element: <RequireAuth roles={['superadmin']}><ResellersPage /></RequireAuth> },
      { path: 'branding', element: <RequireAuth roles={['reseller_admin']}><BrandingPage /></RequireAuth> },
      { path: 'statistics', element: <RequireAuth roles={['superadmin']}><StatisticsPage /></RequireAuth> },
      { path: 'billing', element: <RequireAuth roles={['superadmin']}><BillingPage /></RequireAuth> },
      { path: 'invoices', element: <RequireAuth roles={['tenant_admin']}><InvoicesPage /></RequireAuth> },
      { path: 'users', element: <RequireAuth roles={['superadmin', 'tenant_admin', 'reseller_admin']}><UsersPage /></RequireAuth> },
      { path: 'settings/smtp', element: <RequireAuth roles={['superadmin']}><SmtpSettingsPage /></RequireAuth> },
      { path: 'settings/security', element: <RequireAuth roles={['superadmin']}><SecuritySettingsPage /></RequireAuth> },
      { path: 'live', element: <RequireAuth roles={TENANT}><LivePage /></RequireAuth> },
      { path: 'hotel', element: <RequireAuth roles={TENANT}><HotelPage /></RequireAuth> },
      { path: 'marketing', element: <RequireAuth roles={TENANT}><MarketingPage /></RequireAuth> },
      { path: 'feedback', element: <RequireAuth roles={TENANT}><FeedbackPage /></RequireAuth> },
      { path: 'ads', element: <RequireAuth roles={TENANT}><AdsPage /></RequireAuth> },
      { path: 'settings/sso', element: <RequireAuth roles={['superadmin']}><SsoSettingsPage /></RequireAuth> },
      { path: 'api', element: <RequireAuth roles={['superadmin', 'tenant_admin']}><ApiPage /></RequireAuth> },
      { path: 'backups', element: <RequireAuth roles={['superadmin']}><BackupsPage /></RequireAuth> },
      { path: 'settings/hosting', element: <RequireAuth roles={['superadmin']}><HostingSettingsPage /></RequireAuth> },
      { path: 'consoles', element: <RequireAuth roles={TENANT}><ConsolesPage /></RequireAuth> },
      { path: 'portal-settings', element: <RequireAuth roles={TENANT}><PortalSettingsPage /></RequireAuth> },
      { path: 'hostnames', element: <RequireAuth roles={TENANT}><HostnamesPage /></RequireAuth> },
      { path: 'guests', element: <RequireAuth roles={TENANT}><GuestsPage /></RequireAuth> },
      { path: 'portal-editor', element: <RequireAuth roles={TENANT}><PortalEditorPage /></RequireAuth> },
      { path: 'vouchers', element: <RequireAuth roles={TENANT}><VouchersPage /></RequireAuth> },
      { path: 'payments', element: <RequireAuth roles={TENANT}><PaymentsPage /></RequireAuth> },
      { path: 'reports', element: <RequireAuth roles={TENANT}><ReportsPage /></RequireAuth> },
      { path: 'notifications', element: <RequireAuth roles={TENANT}><NotificationsPage /></RequireAuth> },
      { path: 'mail-templates', element: <RequireAuth roles={['superadmin', 'tenant_admin']}><MailTemplatesPage /></RequireAuth> },
      { path: 'mail-templates/:kind', element: <RequireAuth roles={['superadmin', 'tenant_admin']}><MailTemplateEditorPage /></RequireAuth> },
      { path: 'account', element: <AccountPage /> },
      { path: '*', element: <Navigate to="/" replace /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrandStyle />
      <RouterProvider router={router} />
      <Toaster position="top-right" richColors closeButton />
    </QueryClientProvider>
  </StrictMode>,
);
