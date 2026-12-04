import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { allowedHost } from "./guard.ts";
import type { GeminiLoginManagerLike } from "./gemini-login.ts";
import { HttpError, type LoginFlowDto, type LoginFlowManagerLike } from "./types.ts";

export const OAUTH_CALLBACK_PATH = "/auth/callback";
export const OAUTH_CALLBACK_CHANNEL = "ais-oauth-callback";

const MAX_STATE_LENGTH = 512;

export interface OAuthCallbackDeps {
  port: number;
  allowedHosts?: ReadonlySet<string>;
  geminiLogins?: GeminiLoginManagerLike;
  loginFlows?: LoginFlowManagerLike;
}

/**
 * Builds this Console's loopback callback URL from a validated Host header.
 * Returns undefined for non-loopback hosts (installed-app OAuth clients only
 * allow loopback redirect URIs by default).
 */
export function consoleLoopbackCallbackUrl(hostHeader: string | undefined, port: number): string | undefined {
  if (!hostHeader) return undefined;
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d+))?$/.exec(hostHeader.toLowerCase());
  if (!m) return undefined;
  const bare = m[1] ?? m[2];
  if (bare !== "localhost" && bare !== "127.0.0.1" && bare !== "::1") return undefined;
  if (m[3] !== undefined && m[3] !== String(port)) return undefined;
  const host = bare === "::1" ? "[::1]" : bare;
  return `http://${host}:${port}${OAUTH_CALLBACK_PATH}`;
}

interface CallbackNotifyPayload {
  type: typeof OAUTH_CALLBACK_CHANNEL;
  ok: boolean;
  flowId?: string;
  toolName?: string;
  identity?: string;
  status?: LoginFlowDto["status"];
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderCallbackPage(opts: {
  title: string;
  heading: string;
  message: string;
  ok: boolean;
  redirect: boolean;
  payload?: CallbackNotifyPayload;
}): string {
  const safeJson = opts.payload ? JSON.stringify(opts.payload).replaceAll("<", "\\u003c") : "null";
  const metaRefresh = opts.redirect ? `<meta http-equiv="refresh" content="1;url=/auth" />` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  ${metaRefresh}
  <title>${escapeHtml(opts.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem auto; max-width: 32rem; padding: 0 1rem; color: #111827; background: #f9fafb; }
    .card { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 0.75rem; padding: 1.5rem; }
    h1 { font-size: 1.125rem; margin: 0 0 0.5rem; color: ${opts.ok ? "#065f46" : "#991b1b"}; }
    p { font-size: 0.9375rem; line-height: 1.5; margin: 0 0 1rem; color: #374151; }
    a { display: inline-block; padding: 0.5rem 0.875rem; border-radius: 0.5rem; background: #111827; color: #ffffff; text-decoration: none; font-size: 0.875rem; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(opts.heading)}</h1>
    <p>${escapeHtml(opts.message)}</p>
    <a href="/auth">Return to AIS Console</a>
  </main>
  <script>
    (function () {
      try { window.history.replaceState(null, "", ${JSON.stringify(OAUTH_CALLBACK_PATH)}); } catch {}
      var payload = ${safeJson};
      if (payload) {
        try {
          if (typeof BroadcastChannel === "function") {
            var ch = new BroadcastChannel(${JSON.stringify(OAUTH_CALLBACK_CHANNEL)});
            ch.postMessage(payload);
            ch.close();
          }
        } catch {}
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(payload, window.location.origin);
          }
        } catch {}
      }
      if (${opts.redirect ? "true" : "false"}) {
        if (window.opener && !window.opener.closed) {
          try { window.close(); } catch {}
          window.setTimeout(function () { window.location.replace("/auth"); }, 400);
        } else {
          window.location.replace("/auth");
        }
      }
    })();
  </script>
</body>
</html>`;
}

const CALLBACK_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
} as const;

/**
 * Mounts GET /auth/callback outside /api/* so an OAuth provider can redirect
 * the user's browser straight back to AIS Console. Access is guarded by the
 * same Host check as /api/* plus constant-time OAuth state matching against
 * active login flows started through authenticated POST /api/auth/login.
 */
export function mountOAuthCallback(app: Hono, deps: OAuthCallbackDeps): void {
  app.get(OAUTH_CALLBACK_PATH, async (c) => {
    if (!allowedHost(c.req.header("Host"), deps.port, deps.allowedHosts)) {
      return c.body(
        renderCallbackPage({
          title: "AIS Console sign-in rejected",
          heading: "Request rejected",
          message: "Host header is not allowed.",
          ok: false,
          redirect: false,
        }),
        403,
        CALLBACK_HEADERS,
      );
    }

    const url = new URL(c.req.url);
    const states = url.searchParams.getAll("state");
    const codes = url.searchParams.getAll("code");
    const errorParam = url.searchParams.get("error") ?? undefined;
    const state = states.length === 1 ? states[0]!.trim() : "";

    if (!state || state.length > MAX_STATE_LENGTH || codes.length > 1) {
      return c.body(
        renderCallbackPage({
          title: "AIS Console sign-in error",
          heading: "Invalid sign-in callback",
          message: "The callback address is missing a valid state value. Start the sign-in again from AIS Console.",
          ok: false,
          redirect: false,
        }),
        400,
        CALLBACK_HEADERS,
      );
    }

    const code = codes.length === 1 && codes[0]!.length > 0 ? codes[0]! : undefined;
    const params = {
      state,
      ...(code ? { code } : {}),
      ...(errorParam ? { error: errorParam } : {}),
    };

    let flow: LoginFlowDto | undefined;
    try {
      flow = await deps.geminiLogins?.handleCallback?.(params);
      if (!flow) flow = await deps.loginFlows?.handleCallback?.(params);
    } catch (err) {
      const status: ContentfulStatusCode = err instanceof HttpError ? (err.status as ContentfulStatusCode) : 500;
      const message = err instanceof HttpError ? err.message : "The sign-in callback failed. Start again from AIS Console.";
      return c.body(
        renderCallbackPage({
          title: "AIS Console sign-in error",
          heading: "Sign-in did not complete",
          message,
          ok: false,
          redirect: false,
        }),
        status,
        CALLBACK_HEADERS,
      );
    }

    if (!flow) {
      return c.body(
        renderCallbackPage({
          title: "AIS Console sign-in error",
          heading: "Unknown or expired sign-in",
          message: "No active sign-in matches this callback. Start the sign-in again from AIS Console.",
          ok: false,
          redirect: false,
        }),
        400,
        CALLBACK_HEADERS,
      );
    }

    const ok = flow.status !== "failed" && flow.status !== "cancelled";
    const payload: CallbackNotifyPayload = {
      type: OAUTH_CALLBACK_CHANNEL,
      ok,
      flowId: flow.flowId,
      toolName: flow.toolName,
      identity: flow.identity,
      status: flow.status,
    };

    if (!ok) {
      return c.body(
        renderCallbackPage({
          title: "AIS Console sign-in failed",
          heading: "Sign-in failed",
          message: flow.error ?? "The sign-in failed. Return to AIS Console and start again.",
          ok: false,
          redirect: false,
          payload,
        }),
        400,
        CALLBACK_HEADERS,
      );
    }

    return c.body(
      renderCallbackPage({
        title: "AIS Console sign-in complete",
        heading: "Sign-in complete",
        message: `${flow.toolName}/${flow.identity} signed in. Returning to AIS Console.`,
        ok: true,
        redirect: true,
        payload,
      }),
      200,
      CALLBACK_HEADERS,
    );
  });
}
