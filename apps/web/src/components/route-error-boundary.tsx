import { Component, type ErrorInfo, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { isChunkLoadError, reloadPageWithServiceWorkerUpdate, tryReloadForChunkError } from "@/lib/chunk-reload";

interface RouteErrorBoundaryProps {
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  error: unknown | null;
}

/**
 * Catch lazy-chunk and render failures so the console shows a recovery screen
 * with a manual Reload button instead of crashing to a blank page.
 */
export class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  override state: RouteErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): RouteErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    if (isChunkLoadError(error)) {
      tryReloadForChunkError();
    }
  }

  private handleReload = (): void => {
    reloadPageWithServiceWorkerUpdate();
  };

  override render(): ReactNode {
    if (this.state.error === null) {
      return this.props.children;
    }

    const chunkError = isChunkLoadError(this.state.error);
    return (
      <div role="alert" className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-4 text-center">
        <p className="text-lg font-semibold tracking-tight">
          {chunkError ? "Update available" : "Something went wrong"}
        </p>
        <p className="max-w-md text-sm text-muted-foreground">
          {chunkError
            ? "A newer version of AIS Console may be available, or the page could not load. Reload to continue."
            : "This page could not be displayed. Reload the page to try again."}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={this.handleReload}>
          Reload
        </Button>
      </div>
    );
  }
}
