import {
  ArrowLeftRight,
  AudioLines,
  BarChart3,
  Boxes,
  DollarSign,
  FolderOpen,
  Globe,
  History,
  IdCard,
  LayoutDashboard,
  ListTree,
  Menu,
  Network,
  PieChart,
  RefreshCw,
  ScrollText,
} from "lucide-react";
import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UpdatedAgo } from "@/components/updated-ago";
import { useStatusQuery } from "@/hooks/queries";
import { useConsoleEvents } from "@/hooks/use-console-events";
import { cn } from "@/lib/utils";

const NAV_ITEMS = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/identities", label: "Identities", icon: IdCard, end: false },
  { to: "/models", label: "Models", icon: Boxes, end: false },
  { to: "/pricing", label: "Pricing", icon: DollarSign, end: false },
  { to: "/logs", label: "Logs", icon: ScrollText, end: false },
  { to: "/usage", label: "Usage", icon: BarChart3, end: false },
  { to: "/breakdown", label: "Breakdown", icon: PieChart, end: false },
  { to: "/sessions", label: "Sessions", icon: History, end: false },
  { to: "/voice", label: "Voice", icon: AudioLines, end: false },
  { to: "/gateway-apps", label: "Gateway", icon: Network, end: false },
  { to: "/browsers", label: "Browsers", icon: Globe, end: false },
  { to: "/permissions", label: "Permissions", icon: ListTree, end: false },
  { to: "/files", label: "Files", icon: FolderOpen, end: false },
] as const;

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const { pathname } = useLocation();
  return (
    <nav aria-label="Main" className="flex-1 space-y-1 overflow-y-auto p-3">
      {NAV_ITEMS.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          onClick={onNavigate}
          className={({ isActive: exact }) => {
            // The Dashboard's tabs live under /dashboard/..., not under its "/" link.
            const isActive = exact || (item.to === "/" && pathname.startsWith("/dashboard"));
            return cn(
              "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40",
              isActive
                ? "bg-primary/12 text-primary font-medium"
                : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            );
          }}
        >
          <item.icon className="size-4" aria-hidden />
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

/** Menu button and drawer for screens narrower than the md breakpoint, where the sidebar is hidden. */
export function MobileNav() {
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  const status = useStatusQuery();

  // Close on any route change, including back/forward, not only on link clicks.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" className="md:hidden" aria-label="Open navigation menu">
          <Menu className="size-5" aria-hidden />
        </Button>
      </SheetTrigger>
      <SheetContent aria-describedby="mobile-nav-description">
        <div className="flex h-14 shrink-0 items-center border-b pr-14 pl-4">
          <SheetTitle className="text-sm font-semibold tracking-tight">Navigation</SheetTitle>
          {/* The top bar shows the version from sm up. On a phone it is here. The right padding keeps it clear of the close button and its focus ring. */}
          {status.data?.version ? <span data-slot="mobile-version" className="ml-auto font-mono text-caption text-muted-foreground">v{status.data.version}</span> : null}
          <SheetDescription id="mobile-nav-description" className="sr-only">
            Pages of the AIS Console
          </SheetDescription>
        </div>
        <NavList onNavigate={() => setOpen(false)} />
      </SheetContent>
    </Sheet>
  );
}

function TopBar() {
  const status = useStatusQuery();
  const live = useConsoleEvents();
  const connected = !status.isError && status.data?.ok !== false;

  return (
    <header className="bg-background/85 sticky top-0 z-40 flex h-14 shrink-0 items-center justify-between gap-4 border-b px-4 backdrop-blur md:px-6">
      <div className="flex min-w-0 items-center gap-2.5">
        <MobileNav />
        <div className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <ArrowLeftRight className="size-4" aria-hidden />
        </div>
        <span className="truncate text-sm font-semibold tracking-tight">AIS Console</span>
        {status.data?.version ? (
          <Badge variant="outline" className="hidden font-mono text-caption sm:inline-flex">
            v{status.data.version}
          </Badge>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <span role="status" title={live ? undefined : "Updating live data"} className="relative size-2 shrink-0">
          {live ? (
            <span aria-hidden className={cn("block size-2 rounded-full", connected ? "bg-emerald-500" : "bg-red-500")} />
          ) : (
            <>
              <RefreshCw aria-hidden className="absolute -inset-0.5 size-3 text-muted-foreground motion-safe:animate-spin" />
              <span className="sr-only">Updating live data</span>
            </>
          )}
        </span>
        <span className="text-sm text-muted-foreground">
          {connected ? "Connected" : "Disconnected"}
        </span>
        <UpdatedAgo updatedAt={status.dataUpdatedAt} className="hidden sm:inline" />
      </div>
    </header>
  );
}

function Sidebar() {
  const status = useStatusQuery();

  return (
    <aside className="bg-sidebar sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-60 shrink-0 flex-col border-r md:flex">
      <NavList />
      <div className="space-y-1 border-t p-4 text-xs text-muted-foreground">
        <p>Loopback console for AiProfileSwitcher</p>
        {/* One line is always reserved: the path comes with the status answer, and the footer sits at the bottom, so a line that
            came in late pushed the first line up by its own height. */}
        <p className="h-4 truncate font-mono" title={status.data?.aisHome} data-slot="sidebar-ais-home">
          {status.data?.aisHome ?? ""}
        </p>
      </div>
    </aside>
  );
}

export function AppShell() {
  const { pathname } = useLocation();
  const fullBleed = pathname === "/voice" || pathname.startsWith("/voice/");
  return (
    <TooltipProvider>
      <div className={cn("flex flex-col", fullBleed ? "h-dvh overflow-hidden" : "min-h-full")}>
        <TopBar />
        <div className={cn("flex min-h-0 flex-1", fullBleed && "overflow-hidden")}>
          <Sidebar />
          <main className={cn("min-w-0 flex-1", fullBleed ? "flex min-h-0 flex-col overflow-hidden p-0" : "p-4 md:p-6")}>
            <Outlet />
          </main>
        </div>
      </div>
    </TooltipProvider>
  );
}
