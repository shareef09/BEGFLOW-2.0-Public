import { useCallback, useEffect, useState } from 'react';
import { LogOut, RefreshCw } from 'lucide-react';
import { apiRequest, ApiRequestError, setCsrfToken } from './lib/apiClient.ts';
import { hasPermission } from '../shared/constants/domain.ts';
import { OnboardingView } from './features/admin/OnboardingView.tsx';
import { RestaurantOverviewPanel } from './features/admin/RestaurantOverviewPanel.tsx';
import { CategoriesPanel, MenuItemsPanel } from './features/admin/MenuPanels.tsx';
import { TablesQrPanel } from './features/admin/TablesQrPanel.tsx';
import { OrdersDashboardPanel } from './features/admin/OrdersDashboardPanel.tsx';
import { KitchenDisplayPanel } from './features/kds/KitchenDisplayPanel.tsx';
import { PrintersBridgePanel } from './features/admin/PrintersBridgePanel.tsx';
import { StaffSecurityPanel } from './features/admin/StaffSecurityPanel.tsx';
import { AcceptInviteView } from './features/admin/AcceptInviteView.tsx';
import { PublicQrMenuView } from './features/customerQr/PublicQrMenuView.tsx';
import { PaymentReturnView } from './features/customerQr/PaymentReturnView.tsx';
import type {
  ActiveSessionDto,
  AuditLogDto,
  DiningTableDto,
  HealthReadinessResponse,
  MenuCategoryDto,
  MenuItemDto,
  RestaurantProfileDto,
} from '../shared/types/contracts.ts';

type TabKey = 'overview' | 'orders' | 'kds' | 'printers' | 'categories' | 'menu' | 'tables' | 'staff' | 'foundation';

interface PublicQrRoute {
  slug: string;
  token: string;
}

function parsePublicQrPath(pathname: string): PublicQrRoute | null {
  const match = pathname.match(/^\/q\/([^/]+)\/([^/]+)$/);
  if (!match) return null;
  return { slug: match[1], token: match[2] };
}

function parseInvitePath(pathname: string): string | null {
  const match = pathname.match(/^\/accept-invite\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function parsePaymentReturnPath(pathname: string): boolean {
  return pathname === '/payment-return';
}

const ROADMAP = [
  { phase: 'Phase 0', scope: 'Environment audit & revised architecture blueprint', state: 'Approved' },
  { phase: 'Phase 1', scope: 'Express API shell, global minor-unit tax math, CSRF/CORS, migrations 0001–0006', state: 'Complete' },
  { phase: 'Phase 2', scope: 'Restaurant onboarding, profile/tax, menu CRUD, tables & signed QR', state: 'Hardened (PG RLS pending)' },
  { phase: 'Phase 3', scope: 'Password login, refresh rotation, revocation, staff invites & RBAC', state: 'Built (PG RLS pending)' },
  { phase: 'Phase 4', scope: 'Customer mobile QR cart & server-side prepaid checkout', state: 'Built (PG RLS pending)' },
  { phase: 'Phase 5', scope: 'Global multi-provider prepaid payments (Cashfree, Stripe, Adyen, PayPal)', state: 'Built (Live/PG RLS pending)' },
  { phase: 'Phase 6A', scope: 'Kitchen Display System (KDS), paid-only tickets & concurrency control', state: 'Built (PG RLS pending)' },
  { phase: 'Phase 6B', scope: 'Local Print Bridge & kitchen printing (USB/BT/Wi-Fi/LAN)', state: 'Built (HW/PG RLS pending)' },
  { phase: 'Phase 7', scope: 'Audit monitoring & provider-independent encrypted backups', state: 'Pending' },
  { phase: 'Phase 8', scope: 'Isolated Super Admin & future AI SaaS Doctor', state: 'Pending' },
] as const;

function isForbidden(err: unknown): boolean {
  return err instanceof ApiRequestError && err.status === 403;
}

function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiRequestError && err.status === 401;
}

export default function App() {
  const [publicQrRoute, setPublicQrRoute] = useState<PublicQrRoute | null>(() =>
    parsePublicQrPath(window.location.pathname),
  );
  const [inviteToken, setInviteToken] = useState<string | null>(() =>
    parseInvitePath(window.location.pathname),
  );
  const [isPaymentReturn, setIsPaymentReturn] = useState<boolean>(() =>
    parsePaymentReturnPath(window.location.pathname),
  );
  const [tab, setTab] = useState<TabKey>('overview');
  const [bootLoading, setBootLoading] = useState(true);
  const [readiness, setReadiness] = useState<HealthReadinessResponse | null>(null);
  const [session, setSession] = useState<ActiveSessionDto | null>(null);
  const [restaurant, setRestaurant] = useState<RestaurantProfileDto | null>(null);
  const [categories, setCategories] = useState<MenuCategoryDto[]>([]);
  const [items, setItems] = useState<MenuItemDto[]>([]);
  const [tables, setTables] = useState<DiningTableDto[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogDto[]>([]);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const loadWorkspaceData = useCallback(async () => {
    setGlobalError(null);
    const errors: string[] = [];
    let sessionExpired = false;

    const handleErr = (err: unknown) => {
      if (isUnauthorized(err)) {
        sessionExpired = true;
      } else if (!isForbidden(err)) {
        errors.push(err instanceof Error ? err.message : 'Unable to load restaurant data.');
      }
    };

    const [profileRes, catRes, itemRes, tableRes, logsRes] = await Promise.all([
      apiRequest<RestaurantProfileDto>('/restaurant/profile').catch((err) => {
        handleErr(err);
        return null;
      }),
      apiRequest<MenuCategoryDto[]>('/menu/categories').catch((err) => {
        handleErr(err);
        return [];
      }),
      apiRequest<MenuItemDto[]>('/menu/items').catch((err) => {
        handleErr(err);
        return [];
      }),
      apiRequest<DiningTableDto[]>('/tables').catch((err) => {
        handleErr(err);
        return [];
      }),
      apiRequest<AuditLogDto[]>('/restaurant/audit-logs?limit=40').catch((err) => {
        handleErr(err);
        return [];
      }),
    ]);

    if (sessionExpired) {
      setCsrfToken('');
      setSession(null);
      setRestaurant(null);
      setCategories([]);
      setItems([]);
      setTables([]);
      setAuditLogs([]);
      setGlobalError('Your session expired or was revoked. Please register or sign in again.');
      return;
    }

    if (profileRes) setRestaurant(profileRes);
    setCategories(catRes);
    setItems(itemRes);
    setTables(tableRes);
    setAuditLogs(logsRes);

    if (errors.length > 0) {
      setGlobalError(errors[0]);
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setBootLoading(true);
    setGlobalError(null);
    try {
      const health = await apiRequest<HealthReadinessResponse>('/health/ready');
      setReadiness(health);

      try {
        const me = await apiRequest<ActiveSessionDto>('/auth/me');
        setCsrfToken(me.csrfToken);
        setSession(me);
        if (me.role === 'KITCHEN_STAFF') {
          setTab('kds');
        }
        await loadWorkspaceData();
      } catch (err) {
        if (!isUnauthorized(err)) {
          setGlobalError(err instanceof Error ? err.message : 'Unable to verify session.');
        }
        setSession(null);
        setRestaurant(null);
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Unable to reach BEGFLOW API.');
    } finally {
      setBootLoading(false);
    }
  }, [loadWorkspaceData]);

  useEffect(() => {
    const handlePopState = () => {
      setPublicQrRoute(parsePublicQrPath(window.location.pathname));
      setInviteToken(parseInvitePath(window.location.pathname));
      setIsPaymentReturn(parsePaymentReturnPath(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (!publicQrRoute && !inviteToken && !isPaymentReturn) {
      void bootstrap();
    }
  }, [bootstrap, publicQrRoute, inviteToken, isPaymentReturn]);

  const openPublicQrPath = useCallback((orderPath: string) => {
    window.history.pushState({}, '', orderPath);
    setIsPaymentReturn(false);
    setPublicQrRoute(parsePublicQrPath(window.location.pathname));
  }, []);

  const openInvitePath = useCallback((invitePath: string) => {
    window.history.pushState({}, '', invitePath);
    setIsPaymentReturn(false);
    setInviteToken(parseInvitePath(window.location.pathname));
  }, []);

  const exitPublicQrPath = useCallback(() => {
    window.history.pushState({}, '', '/');
    setPublicQrRoute(null);
    setInviteToken(null);
    setIsPaymentReturn(false);
  }, []);

  const handleLogout = async () => {
    try {
      await apiRequest('/auth/logout', { method: 'POST' });
    } catch {
      // Clear local state regardless
    }
    setCsrfToken('');
    setSession(null);
    setRestaurant(null);
    setCategories([]);
    setItems([]);
    setTables([]);
    setAuditLogs([]);
    setTab('overview');
  };

  if (publicQrRoute) {
    return (
      <PublicQrMenuView
        slug={publicQrRoute.slug}
        token={publicQrRoute.token}
        onBackToAdmin={exitPublicQrPath}
      />
    );
  }

  if (isPaymentReturn) {
    return (
      <PaymentReturnView
        onReturnToOrder={(orderSlug, orderToken) =>
          openPublicQrPath(`/q/${encodeURIComponent(orderSlug)}/${encodeURIComponent(orderToken)}`)
        }
        onExitToConsole={exitPublicQrPath}
      />
    );
  }

  if (inviteToken) {
    return (
      <AcceptInviteView
        token={inviteToken}
        onAccepted={async (nextSession) => {
          window.history.pushState({}, '', '/');
          setInviteToken(null);
          setSession(nextSession);
          await loadWorkspaceData();
        }}
        onCancel={() => {
          window.history.pushState({}, '', '/');
          setInviteToken(null);
          void bootstrap();
        }}
      />
    );
  }

  const canManageSettings = session ? hasPermission(session.role, 'tenant:settings:manage') : false;
  const canManageStaff = session ? hasPermission(session.role, 'staff:manage') : false;
  const canManageMenu = session ? hasPermission(session.role, 'menu:manage') : false;
  const canToggleStock = session ? hasPermission(session.role, 'menu:stock:toggle') : false;
  const canManageTables = session ? hasPermission(session.role, 'tables:manage') : false;
  const canRotateQr = session ? hasPermission(session.role, 'tables:qr:rotate') : false;
  const canReadOrders = session ? hasPermission(session.role, 'orders:read') : false;
  const canReadKitchen = session ? hasPermission(session.role, 'kitchen:read') : false;
  const canAccessPrinters = session
    ? hasPermission(session.role, 'printers:manage') || hasPermission(session.role, 'printers:reprint')
    : false;

  const navTabs: ReadonlyArray<[TabKey, string]> = [
    ['overview', 'Overview'],
    ...(canReadOrders ? ([['orders', 'Orders']] as Array<[TabKey, string]>) : []),
    ...(canReadKitchen ? ([['kds', 'KDS']] as Array<[TabKey, string]>) : []),
    ...(canAccessPrinters ? ([['printers', 'Printers']] as Array<[TabKey, string]>) : []),
    ['categories', 'Categories'],
    ['menu', 'Menu'],
    ['tables', 'Tables & QR'],
    ['staff', 'Team & Security'],
    ['foundation', 'Status'],
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:gap-8 sm:px-6">
          <button
            type="button"
            onClick={() => setTab('overview')}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            BEGFLOW 2.0
          </button>

          {session && (
            <nav className="hidden items-center gap-6 text-sm font-medium text-slate-600 md:flex">
              {navTabs.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`whitespace-nowrap shrink-0 py-1 transition-colors ${
                    tab === key
                      ? 'border-b-2 border-teal-700 text-slate-900'
                      : 'hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}

          <div className="flex items-center gap-2 shrink-0">
            {session ? (
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign out
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void bootstrap()}
                className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${bootLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {globalError && (
          <div className="flex items-center justify-between gap-3 border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            <span>{globalError}</span>
            <button
              type="button"
              onClick={() => setGlobalError(null)}
              className="shrink-0 text-xs font-medium text-red-700 underline hover:text-red-900"
            >
              Dismiss
            </button>
          </div>
        )}

        {bootLoading ? (
          <div className="space-y-4">
            <div className="h-8 w-64 rounded bg-slate-200" />
            <div className="h-48 rounded bg-slate-200/70" />
          </div>
        ) : !session || !restaurant ? (
          <OnboardingView
            onSuccess={async ({ restaurant: created, session: createdSession }) => {
              setSession(createdSession);
              setRestaurant(created);
              await loadWorkspaceData();
            }}
            onLoginSuccess={async (nextSession) => {
              setSession(nextSession);
              if (nextSession.role === 'KITCHEN_STAFF') {
                setTab('kds');
              }
              await loadWorkspaceData();
            }}
          />
        ) : (
          <>
            <div className="md:hidden">
              <div className="flex gap-1 overflow-x-auto rounded-lg bg-slate-200/70 p-1">
                {navTabs.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setTab(key)}
                    className={`flex-1 rounded-md px-2.5 py-2 text-xs font-medium whitespace-nowrap ${
                      tab === key ? 'bg-white text-slate-900' : 'text-slate-600'
                    }`}
                  >
                    {label === 'Tables & QR' ? 'Tables' : label === 'Team & Security' ? 'Team' : label}
                  </button>
                ))}
              </div>
            </div>

            {tab === 'overview' && (
              <RestaurantOverviewPanel
                restaurant={restaurant}
                session={session}
                auditLogs={auditLogs}
                categoryCount={categories.length}
                itemCount={items.length}
                tableCount={tables.length}
                canManageSettings={canManageSettings}
                onRestaurantUpdated={setRestaurant}
                onSessionChanged={(next) => {
                  setSession(next);
                  void loadWorkspaceData();
                }}
                onRefreshLogs={() => {
                  void loadWorkspaceData();
                }}
              />
            )}

            {tab === 'orders' && canReadOrders && (
              <OrdersDashboardPanel
                restaurant={restaurant}
                tables={tables}
                role={session.role}
              />
            )}

            {tab === 'kds' && canReadKitchen && (
              <KitchenDisplayPanel
                restaurant={restaurant}
                role={session.role}
              />
            )}

            {tab === 'printers' && canAccessPrinters && (
              <PrintersBridgePanel
                restaurant={restaurant}
                role={session.role}
              />
            )}

            {tab === 'categories' && (
              <CategoriesPanel
                categories={categories}
                items={items}
                canManageMenu={canManageMenu}
                role={session.role}
                onChanged={loadWorkspaceData}
              />
            )}

            {tab === 'menu' && (
              <MenuItemsPanel
                categories={categories}
                items={items}
                currencyCode={restaurant.currencyCode}
                taxName={restaurant.taxName}
                taxInclusive={restaurant.taxInclusive}
                defaultTaxRateBps={restaurant.defaultTaxRateBps}
                canManageMenu={canManageMenu}
                canToggleStock={canToggleStock}
                role={session.role}
                onChanged={loadWorkspaceData}
              />
            )}

            {tab === 'tables' && (
              <TablesQrPanel
                tables={tables}
                canManageTables={canManageTables}
                canRotateQr={canRotateQr}
                role={session.role}
                onChanged={loadWorkspaceData}
                onOpenQrPath={openPublicQrPath}
              />
            )}

            {tab === 'staff' && (
              <StaffSecurityPanel
                session={session}
                timeZone={restaurant.timeZone}
                canManageStaff={canManageStaff}
                onOpenInvitePath={openInvitePath}
                onSignedOut={() => {
                  setCsrfToken('');
                  setSession(null);
                  setRestaurant(null);
                  setCategories([]);
                  setItems([]);
                  setTables([]);
                  setAuditLogs([]);
                  setTab('overview');
                }}
                onRefreshAudit={() => {
                  void loadWorkspaceData();
                }}
              />
            )}

            {tab === 'foundation' && (
              <section className="space-y-6">
                {readiness && (
                  <div className="grid divide-y divide-slate-200 border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
                    <div className="p-5">
                      <p className="text-xs text-slate-500">Persistence</p>
                      <p className="mt-1 font-mono text-sm font-semibold text-slate-900">
                        {readiness.database.configured ? 'PostgreSQL' : 'In-memory dev store'}
                      </p>
                      <p className="mt-0.5 text-xs text-amber-700">
                        Real RLS tests pending local Docker
                      </p>
                    </div>
                    <div className="border-t border-slate-200 p-5 sm:border-l lg:border-t-0">
                      <p className="text-xs text-slate-500">Payments</p>
                      <p className="mt-1 font-mono text-sm font-semibold text-slate-900">
                        Multi-provider prepaid-only
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {readiness.payments.providers && readiness.payments.providers.length > 0
                          ? `${readiness.payments.providers.filter((p) => p.configured).length}/${readiness.payments.providers.length} providers configured`
                          : readiness.payments.configured
                            ? `Configured (${readiness.payments.env ?? 'SANDBOX'})`
                            : 'Credentials unset (mock/sandbox ready)'}
                      </p>
                    </div>
                    <div className="border-t border-slate-200 p-5 lg:border-t-0">
                      <p className="text-xs text-slate-500">Printers</p>
                      <p className="mt-1 font-mono text-sm font-semibold text-slate-900">
                        Local Print Bridge
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">USB · Bluetooth · Wi-Fi/LAN</p>
                    </div>
                    <div className="border-t border-slate-200 p-5 sm:border-l lg:border-t-0">
                      <p className="text-xs text-slate-500">Backups</p>
                      <p className="mt-1 font-mono text-sm font-semibold text-slate-900">
                        Provider independent
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">No cloud vendor committed</p>
                    </div>
                  </div>
                )}

                <div className="overflow-x-auto border border-slate-200 bg-white">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs text-slate-500">
                        <th className="px-6 py-3 font-medium">Phase</th>
                        <th className="px-6 py-3 font-medium">Scope</th>
                        <th className="px-6 py-3 text-right font-medium">State</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {ROADMAP.map((r) => (
                        <tr key={r.phase}>
                          <td className="px-6 py-3 font-mono text-xs font-semibold text-slate-900 whitespace-nowrap">
                            {r.phase}
                          </td>
                          <td className="px-6 py-3 text-slate-700">{r.scope}</td>
                          <td
                            className={`px-6 py-3 text-right text-xs font-medium whitespace-nowrap ${
                              r.state === 'Complete' ||
                              r.state === 'Approved' ||
                              r.state === 'Hardened (PG RLS pending)' ||
                              r.state === 'Built (PG RLS pending)' ||
                              r.state === 'Built (Live/PG RLS pending)' ||
                              r.state === 'Built (HW/PG RLS pending)'
                                ? 'text-teal-800'
                                : 'text-slate-500'
                            }`}
                          >
                            {r.state}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-6 py-4 text-xs text-slate-500">
          <span>BEGFLOW 2.0 · Phase 6B: KDS & Local Print Bridge</span>
          <span>Zero deployment · Zero cloud resources</span>
        </div>
      </footer>
    </div>
  );
}
