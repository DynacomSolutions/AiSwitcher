import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from "react";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";

import { AppShell } from "@/components/layout/app-shell";
import { RouteErrorBoundary } from "@/components/route-error-boundary";
import { LegacyRedirect } from "@/features/accounts/legacy-redirect";
import { withChunkReload } from "@/lib/chunk-reload";
import { NotFoundPage } from "@/pages/not-found";
import { Skeleton } from "@/components/ui/skeleton";

function lazyWithReload<T extends ComponentType<object>>(
  importer: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() => withChunkReload(importer));
}

// One chunk per page. The shell and the route skeleton stay in the main bundle.
const named = <K extends string>(load: () => Promise<Record<K, ComponentType>>, key: K) =>
  lazyWithReload(() => load().then((m) => ({ default: m[key] })));

const BreakdownPage = named(() => import("@/pages/breakdown"), "BreakdownPage");
const BrowsersPage = named(() => import("@/pages/browsers"), "BrowsersPage");
const DashboardPage = named(() => import("@/pages/dashboard"), "DashboardPage");
const FilesPage = named(() => import("@/pages/files"), "FilesPage");
const GatewayPage = named(() => import("@/pages/gateway"), "GatewayPage");
const IdentitiesPage = named(() => import("@/pages/identities"), "IdentitiesPage");
const LogsIndexRedirect = named(() => import("@/pages/logs"), "LogsIndexRedirect");
const ResetLogPage = named(() => import("@/pages/logs"), "ResetLogPage");
const ModelsPage = named(() => import("@/pages/models"), "ModelsPage");
const PermissionsPage = named(() => import("@/pages/permissions"), "PermissionsPage");
const PricingPage = named(() => import("@/pages/pricing"), "PricingPage");
const SessionsPage = named(() => import("@/pages/sessions"), "SessionsPage");
const UsagePage = named(() => import("@/pages/usage"), "UsagePage");
const VoicePage = named(() => import("@/pages/voice"), "VoicePage");

/** Keeps the page frame while a page chunk loads: a title line, a filter row and a block. */
export function RouteSkeleton() {
  return (
    <div role="status" aria-label="Loading page" className="flex flex-col gap-page">
      <Skeleton className="h-7 w-48" />
      <Skeleton className="h-10 w-full max-w-xl" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

/** The old console path. The proxy owns `/gateway/` on the production host, so the page lives at `/gateway-apps`. */
function GatewayRedirect() {
  const { app } = useParams<{ app?: string }>();
  const { search } = useLocation();
  return <Navigate to={{ pathname: app ? `/gateway-apps/${encodeURIComponent(app)}` : "/gateway-apps", search }} replace />;
}

function PageBoundary({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  return (
    <RouteErrorBoundary key={pathname}>
      <Suspense fallback={<RouteSkeleton />}>{children}</Suspense>
    </RouteErrorBoundary>
  );
}

const page = (element: React.ReactNode) => <PageBoundary>{element}</PageBoundary>;

export function AppRoutes() {
  return (
    <RouteErrorBoundary>
      <Routes>
      <Route element={<AppShell />}>
        <Route index element={page(<DashboardPage />)} />
        <Route path="dashboard/:tab?" element={page(<DashboardPage />)} />
        <Route path="identities/*" element={page(<IdentitiesPage />)} />
        <Route path="limits/*" element={<LegacyRedirect />} />
        <Route path="auth" element={<LegacyRedirect />} />
        <Route path="local-models/*" element={<Navigate to="/" replace />} />
        <Route path="herdr/*" element={<Navigate to="/" replace />} />
        <Route path="models/:id?" element={page(<ModelsPage />)} />
        <Route path="pricing" element={page(<PricingPage />)} />
        <Route path="logs" element={page(<LogsIndexRedirect />)} />
        <Route path="logs/resets" element={page(<ResetLogPage />)} />
        <Route path="usage/:tab?" element={page(<UsagePage />)} />
        <Route path="breakdown/:tab?" element={page(<BreakdownPage />)} />
        <Route path="sessions/:chat?" element={page(<SessionsPage />)} />
        <Route path="voice" element={page(<VoicePage />)} />
        <Route path="gateway-apps/:app?" element={page(<GatewayPage />)} />
        <Route path="gateway" element={<GatewayRedirect />} />
        <Route path="gateway/:app" element={<GatewayRedirect />} />
        <Route path="browsers" element={page(<BrowsersPage />)} />
        <Route path="permissions" element={page(<PermissionsPage />)} />
        <Route path="files" element={page(<FilesPage />)} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
      </Routes>
    </RouteErrorBoundary>
  );
}
