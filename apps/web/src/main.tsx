import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import { AppRoutes } from "@/App";
import { Toaster } from "@/components/ui/sonner";
import { installChunkReloadListener } from "@/lib/chunk-reload";
import { loadFilterPreferences } from "@/lib/filter-preferences";
import "./index.css";

installChunkReloadListener();
// Saved page filters: one read at boot. The local copy already shows the saved view while it loads.
void loadFilterPreferences();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Stale-while-revalidate: a visit shows the cached result at once and checks it in the background.
      // Live events and polling still refresh data. Nothing is stored outside memory.
      staleTime: 30_000,
      gcTime: 30 * 60_000,
      refetchOnMount: true,
      refetchOnReconnect: true,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      {/* No transition: a filter click must show in the next render, or a second quick click reads the old list and drops the first. */}
      <BrowserRouter useTransitions={false}>
        <AppRoutes />
      </BrowserRouter>
      <Toaster />
    </QueryClientProvider>
  </StrictMode>,
);

// Installable PWA: the worker caches nothing (see public/sw.js). Dev builds
// skip it so Vite's hot reload is never intercepted.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
      console.warn("AIS Console: service worker registration failed", error);
    });
  });
}
