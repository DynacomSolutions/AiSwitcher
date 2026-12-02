import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router-dom";

import { AppShell } from "@/components/layout/app-shell";
import { NotFoundPage } from "@/pages/not-found";
import { Skeleton } from "@/components/ui/skeleton";

// One chunk per page. The shell and the route skeleton stay in the main bundle.
const named = <K extends string>(load: () => Promise<Record<K, React.ComponentType>>, key: K) =>
  lazy(() => load().then((m) => ({ default: m[key] })));

const AuthPage = named(() => import("@/pages/auth"), "AuthPage");
const BreakdownPage = named(() => import("@/pages/breakdown"), "BreakdownPage");
const BrowsersPage = named(() => import("@/pages/browsers"), "BrowsersPage");
const DashboardPage = named(() => import("@/pages/dashboard"), "DashboardPage");
const FilesPage = named(() => import("@/pages/files"), "FilesPage");
const GatewayPage = named(() => import("@/pages/gateway"), "GatewayPage");
const IdentitiesPage = named(() => import("@/pages/identities"), "IdentitiesPage");
const PoolLimitsPage = named(() => import("@/pages/pool-limits"), "PoolLimitsPage");
const LimitsPage = named(() => import("@/pages/limits"), "LimitsPage");
const LocalModelsPage = named(() => import("@/pages/local-models"), "LocalModelsPage");
const LogsIndexRedirect = named(() => import("@/pages/logs"), "LogsIndexRedirect");
const ResetLogPage = named(() => import("@/pages/logs"), "ResetLogPage");
const ModelsPage = named(() => import("@/pages/models"), "ModelsPage");
const PermissionsPage = named(() => import("@/pages/permissions"), "PermissionsPage");
const PricingPage = named(() => import("@/pages/pricing"), "PricingPage");
const SessionsPage = named(() => import("@/pages/sessions"), "SessionsPage");
const UsagePage = named(() => import("@/pages/usage"), "UsagePage");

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

const page = (element: React.ReactNode) => <Suspense fallback={<RouteSkeleton />}>{element}</Suspense>;

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={page(<DashboardPage />)} />
        <Route path="dashboard/:tab?" element={page(<DashboardPage />)} />
        <Route path="identities" element={page(<IdentitiesPage />)} />
        <Route path="local-models" element={page(<LocalModelsPage />)} />
        <Route path="local-models/:name" element={page(<LocalModelsPage />)} />
        <Route path="limits/pools/:tool/:pool" element={page(<PoolLimitsPage />)} />
        <Route path="limits/:tab?" element={page(<LimitsPage />)} />
        <Route path="models/:id?" element={page(<ModelsPage />)} />
        <Route path="pricing" element={page(<PricingPage />)} />
        <Route path="logs" element={page(<LogsIndexRedirect />)} />
        <Route path="logs/resets" element={page(<ResetLogPage />)} />
        <Route path="usage/:tab?" element={page(<UsagePage />)} />
        <Route path="breakdown/:tab?" element={page(<BreakdownPage />)} />
        <Route path="sessions" element={page(<SessionsPage />)} />
        <Route path="auth" element={page(<AuthPage />)} />
        <Route path="gateway/:app?" element={page(<GatewayPage />)} />
        <Route path="browsers" element={page(<BrowsersPage />)} />
        <Route path="permissions" element={page(<PermissionsPage />)} />
        <Route path="files" element={page(<FilesPage />)} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
