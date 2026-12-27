
import { Link } from "react-router-dom";
import { AgentsSunburst } from "@/components/agents-sunburst/AgentsSunburst";
import { RunningAgentsByProjectCard } from "@/components/running-agents-by-project";
import { PeakConcurrencyChart } from "@/components/peak-concurrency-chart";
import { ToolBadge } from "@/components/badges";
import { PageTabRedirect, PageTabs, usePageTab, type PageTab } from "@/components/page-tabs";
import { ErrorBanner, PageHeader } from "@/components/page-header";
import { RelativeTime } from "@/components/updated-ago";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { StatCard } from "@/components/data/stat-card";
import { GlobalUsageCards } from "@/components/usage-counter";
import { useProcessesQuery, useSpendGuardQuery, useStatusQuery } from "@/hooks/queries";
import { clampPercent, formatMoney, formatUptime } from "@/lib/format";
import type { SpendGuardAccountState, SpendGuardKillRecord } from "@/types/api";

/** The count of running agents: live 3-ring sunburst plus the gateway session breakdown table. An unreadable gateway is an error, never 0. */
function GatewayAgentsCard({ query }: { query: ReturnType<typeof useProcessesQuery> }) {
  const gateway = query.data?.gateway;
  if (query.isLoading) return <AgentsSunburst gateway={undefined} isLoading />;
  if (!gateway) return <ErrorBanner message="The agent count is unavailable: the console API did not answer." />;
  if (gateway.total === null) {
    return <ErrorBanner message={`The agent count is unavailable: ${gateway.error ?? "the gateway sessions cannot be read"}.`} />;
  }
  return (
    <div className="min-w-0 space-y-5 overflow-x-clip">
      <AgentsSunburst gateway={gateway} />
      <div className="border-t pt-4">
        <p className="mb-3 text-sm">
          <span className="text-2xl font-semibold tabular-nums">{gateway.total}</span>{" "}
          {gateway.total === 1 ? "agent" : "agents"} running{" "}
          <span className="text-muted-foreground">({gateway.rule})</span>
        </p>
        {gateway.groups.length === 0 ? (
          <p className="text-sm text-muted-foreground">No gateway session sent a request in that time.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>App</TableHead>
                  <TableHead className="w-28">Provider</TableHead>
                  <TableHead>Identities</TableHead>
                  <TableHead className="w-24 text-right">Sessions</TableHead>
                  <TableHead className="w-32">Last request</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {gateway.groups.map((g) => (
                  <TableRow key={`${g.app}/${g.provider}`}>
                    <TableCell className="font-mono text-xs">{g.app || "-"}</TableCell>
                    <TableCell>{g.provider || "-"}</TableCell>
                    <TableCell className="text-xs">
                      {g.identities.map((i) => `${i.identity} ${i.sessions}`).join(", ")}
                      {g.noSessionId > 0 ? <span className="text-muted-foreground"> ({g.noSessionId} with no session id)</span> : null}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{g.sessions}</TableCell>
                    <TableCell className="text-xs">
                      {g.lastSeen ? <RelativeTime iso={g.lastSeen} /> : "-"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}

function AccountRow({ account, mode }: { account: SpendGuardAccountState; mode: "warn" | "enforce" }) {
  const pct = account.budgetLimitUsd !== undefined && account.budgetLimitUsd > 0 ? clampPercent((account.effectiveUsd / account.budgetLimitUsd) * 100) : undefined;
  const enforceBreach = account.breached && mode === "enforce";
  const warnBreach = account.breached && mode !== "enforce";
  const tone = enforceBreach ? "bg-red-500" : warnBreach ? "bg-amber-500" : pct !== undefined && pct >= 70 ? "bg-amber-500" : undefined;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate font-medium" title={account.budgetName}>
          {account.budgetName ?? "no usable budget"}
        </span>
        <span className="shrink-0 tabular-nums">
          {formatMoney(account.effectiveUsd)} {account.budgetLimitUsd !== undefined ? `/ ${formatMoney(account.budgetLimitUsd)}` : ""}
        </span>
      </div>
      {pct !== undefined ? <Progress value={pct} indicatorClassName={tone} /> : null}
      <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          local {formatMoney(account.localEstimateUsd)}
          {account.realReportedUsd !== undefined ? ` · Cost Explorer ${formatMoney(account.realReportedUsd)}` : ""}
          {account.identities.length > 0 ? ` · ${account.identities.join(", ")}` : ""}
        </span>
        {enforceBreach ? (
          <Badge variant="destructive">BREACHED (enforced): launches blocked, active sessions terminated</Badge>
        ) : warnBreach ? (
          <Badge variant="warning">BREACHED (warning): not blocking</Badge>
        ) : account.degraded ? (
          <Badge variant="warning">UNENFORCED</Badge>
        ) : (
          <Badge variant="success">Enforcing</Badge>
        )}
      </div>
      {account.degraded && account.reason ? (
        <p className="text-xs text-amber-600 dark:text-amber-400">{account.reason}</p>
      ) : null}
    </div>
  );
}

function SpendGuardCard() {
  const query = useSpendGuardQuery();
  // Hidden entirely when the endpoint is unavailable (no daemon-side guard):
  // a machine without AWS mappings has nothing to show either way.
  if (query.isError) return null;
  const data = query.data;
  if (!data) return null;

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">
          Spend guard{" "}
          {data.accounts.some((a) => a.breached) ? (
            data.config.mode === "enforce" ? (
              <Badge variant="destructive">OVER CAP</Badge>
            ) : (
              <Badge variant="warning">OVER CAP (warning only)</Badge>
            )
          ) : null}
        </CardTitle>
        <CardDescription>
          Per AWS account: local estimate blended with real AWS-reported spend against the account's own Budgets cap.
          {data.config.mode === "enforce" ? " Breaches block launches and terminate sessions." : " Breaches warn only; set mode=enforce in ~/.ais/config/spend-guard.json to block."}
          {data.lastCycleAt ? (
            <>
              {" "}Last cycle <RelativeTime iso={data.lastCycleAt} />.
            </>
          ) : null}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.accounts.length === 0 ? (
          <p className="text-sm text-muted-foreground">No AWS accounts are mapped for enforcement.</p>
        ) : (
          data.accounts.map((account) => <AccountRow key={account.accountId} account={account} mode={data.config.mode} />)
        )}
        {data.lastError ? <p className="text-xs text-muted-foreground">Last cycle errors: {data.lastError}</p> : null}
        {data.recentKills.length > 0 ? (
          <div className="space-y-1.5">
            {data.recentKills.slice(-5).reverse().map((kill) => (
              <RecentKill key={`${kill.pid}-${kill.at}`} kill={kill} />
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function RecentKill({ kill }: { kill: SpendGuardKillRecord }) {
  return (
    <div className="flex items-start gap-2 text-xs">
      <Badge variant="destructive">{kill.signal}</Badge>
      <span className="text-muted-foreground">
        pid {kill.pid} ({kill.tool}, {kill.identity}, account ...{kill.accountId.slice(-4)}) terminated{" "}
        <RelativeTime iso={kill.at} />: {kill.reason}
      </span>
    </div>
  );
}

const DASHBOARD_TABS: PageTab[] = [
  { segment: "overview", label: "Overview" },
  { segment: "registries", label: "Registries" },
  { segment: "processes", label: "Processes" },
];

export function DashboardPage() {
  const status = useStatusQuery();
  const processes = useProcessesQuery();
  const { active, invalid } = usePageTab(DASHBOARD_TABS);
  if (invalid) return <PageTabRedirect to="/" />;
  if (status.isError && !status.data) {
    return (
      <div className="space-y-4">
        <PageHeader title="Dashboard" updatedAt={status.dataUpdatedAt} />
        <ErrorBanner message="The console API is unreachable. It may not be running; start it with: ais web start" />
      </div>
    );
  }

  const data = status.data;
  const tools = data?.tools ?? [];
  const registriesOk = tools.filter((t) => t.registryExists).length;
  const binariesFound = tools.filter((t) => t.binaryPath !== null).length;

  return (
    <div className="min-w-0 space-y-5 overflow-x-clip">
      <PageHeader
        title="Dashboard"
        description="Server health and running agents."
        updatedAt={status.dataUpdatedAt}
      />

      {!data ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <StatCard.Skeleton key={i} />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard label="Version" value={data.version} sub={`home ${data.home}`} />
          <StatCard label="Uptime" value={formatUptime(data.uptimeS)} />
          <StatCard
            label="Registries"
            value={`${registriesOk}/${tools.length}`}
            sub="identity registries present"
          />
          <StatCard
            label="Binaries"
            value={`${binariesFound}/${tools.length}`}
            sub="real CLIs resolved on PATH"
          />
        </div>
      )}

      <PageTabs tabs={DASHBOARD_TABS} active={active} base="/" prefix="/dashboard" />

      {active === "overview" ? (
        <>
          <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-12">
            <Card className="min-w-0 gap-4 overflow-x-clip lg:col-span-7 xl:col-span-8">
              <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
                <div className="min-w-0 space-y-1">
                  <CardTitle className="text-base">Running agents</CardTitle>
                  <CardDescription>
                    Live gateway sessions by pool, identity, and provider.
                    {processes.data?.gateway?.asOf ? (
                      <>
                        {" "}Read <RelativeTime iso={processes.data.gateway.asOf} />.
                      </>
                    ) : null}
                  </CardDescription>
                </div>
                <Link
                  to="/dashboard/processes"
                  className="shrink-0 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  View breakdown
                </Link>
              </CardHeader>
              <CardContent className="min-w-0 overflow-x-clip">
                <AgentsSunburst gateway={processes.data?.gateway} isLoading={processes.isLoading} compact />
              </CardContent>
            </Card>
            <RunningAgentsByProjectCard
              gateway={processes.data?.gateway}
              isLoading={processes.isLoading}
              className="lg:col-span-5 xl:col-span-4"
            />
          </div>

          <GlobalUsageCards />

          <SpendGuardCard />
        </>
      ) : null}

      {active === "registries" ? (
      <Card className="gap-4">
        <CardHeader>
          <CardTitle className="text-base">Tool registries</CardTitle>
          <CardDescription>
            Registry file and real binary resolution per wrapped tool.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {tools.map((tool) => (
            <div key={tool.toolName} className="min-w-0 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <ToolBadge tool={tool.toolName} />
                <Badge variant={tool.registryExists ? "success" : "destructive"}>
                  {tool.registryExists ? "Registry present" : "Registry missing"}
                </Badge>
              </div>
              <p
                className="mt-2.5 truncate font-mono text-xs text-muted-foreground"
                title={tool.registryPath}
              >
                {tool.registryPath}
              </p>
              {tool.binaryPath ? (
                <p className="truncate font-mono text-xs" title={tool.binaryPath}>
                  {tool.binaryPath}
                </p>
              ) : (
                <p className="font-mono text-xs text-amber-500">
                  Binary not found ({tool.realBinaryName})
                </p>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
      ) : null}

      {active === "processes" ? (
      <>
      <PeakConcurrencyChart
        liveCurrentRunning={processes.data?.gateway?.total ?? null}
        liveAsOf={processes.data?.gateway?.asOf ?? null}
        liveError={processes.isError}
      />
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <Card className="min-w-0 gap-4 overflow-x-clip lg:col-span-7 xl:col-span-8">
          <CardHeader>
            <CardTitle className="text-base">Running agents</CardTitle>
            <CardDescription>
              Counted from the gateway session ledger, so agents in every pod are included.
              {processes.data?.gateway?.asOf ? (
                <>
                  {" "}Read <RelativeTime iso={processes.data.gateway.asOf} />.
                </>
              ) : null}
            </CardDescription>
          </CardHeader>
          <CardContent className="min-w-0 overflow-x-clip">
            <GatewayAgentsCard query={processes} />
          </CardContent>
        </Card>
        <RunningAgentsByProjectCard
          gateway={processes.data?.gateway}
          isLoading={processes.isLoading}
          className="lg:col-span-5 xl:col-span-4"
        />
      </div>
      </>
      ) : null}
    </div>
  );
}

export default DashboardPage;
