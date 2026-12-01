import { Route, Routes } from "react-router-dom";

import { AppShell } from "@/components/layout/app-shell";
import { AuthPage } from "@/pages/auth";
import { BreakdownPage } from "@/pages/breakdown";
import { BrowsersPage } from "@/pages/browsers";
import { DashboardPage } from "@/pages/dashboard";
import { FilesPage } from "@/pages/files";
import { GatewayPage } from "@/pages/gateway";
import { IdentitiesPage } from "@/pages/identities";
import { PoolLimitsPage } from "@/pages/pool-limits";
import { LimitsPage } from "@/pages/limits";
import { LocalModelsPage } from "@/pages/local-models";
import { LogsIndexRedirect, ResetLogPage } from "@/pages/logs";
import { ModelsPage } from "@/pages/models";
import { NotFoundPage } from "@/pages/not-found";
import { PermissionsPage } from "@/pages/permissions";
import { PricingPage } from "@/pages/pricing";
import { SessionsPage } from "@/pages/sessions";
import { UsagePage } from "@/pages/usage";

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<DashboardPage />} />
        <Route path="dashboard/:tab?" element={<DashboardPage />} />
        <Route path="identities" element={<IdentitiesPage />} />
        <Route path="local-models" element={<LocalModelsPage />} />
        <Route path="local-models/:name" element={<LocalModelsPage />} />
        <Route path="limits/pools/:tool/:pool" element={<PoolLimitsPage />} />
        <Route path="limits/:tab?" element={<LimitsPage />} />
        <Route path="models/:id?" element={<ModelsPage />} />
        <Route path="pricing" element={<PricingPage />} />
        <Route path="logs" element={<LogsIndexRedirect />} />
        <Route path="logs/resets" element={<ResetLogPage />} />
        <Route path="usage/:tab?" element={<UsagePage />} />
        <Route path="breakdown/:tab?" element={<BreakdownPage />} />
        <Route path="sessions" element={<SessionsPage />} />
        <Route path="auth" element={<AuthPage />} />
        <Route path="gateway" element={<GatewayPage />} />
        <Route path="browsers" element={<BrowsersPage />} />
        <Route path="permissions" element={<PermissionsPage />} />
        <Route path="files" element={<FilesPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
