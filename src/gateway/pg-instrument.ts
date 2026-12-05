import type { DatabaseMetrics, DbRouteLabel } from "./pg-db-metrics.ts";
import { classifyTemplate, classifyText, isSessionOnly, type StatementClass } from "./pg-statement-class.ts";

/**
 * Wraps a Bun `SQL` pool (or a reserved connection or transaction taken from it) so that every statement is counted per
 * route and class, and timed. On the transaction route a session-only statement (see `pg-statement-class.ts`) is also
 * reported to the guard: it is counted, logged at most once a minute, and thrown only in tests. The statement still runs
 * in production, so the guard never turns a working call into an outage.
 *
 * The wrapper is a transparent Proxy: every other property and method reaches the real object.
 */

/** Window of the guard's log line. */
export const GUARD_LOG_WINDOW_MS = 60_000;

export interface RouteGuardOptions {
  /** Throw on a session-only statement. Default: true under `bun test` (NODE_ENV=test), false otherwise. */
  throws?: boolean;
  log?: (message: string) => void;
  now?: () => number;
}

/** Thrown by the guard in tests. Production never throws it. */
export class SessionStatementOnTxRoute extends Error {
  constructor(readonly statementClass: StatementClass, readonly workload: string) {
    super(`database guard: a ${statementClass} statement ran on the transaction route of ${workload}; it needs the session route`);
    this.name = "SessionStatementOnTxRoute";
  }
}

export interface RouteGuard {
  /** Counts the violation, logs it at most once per window, and throws when `throws` is on. */
  violation(workload: string, cls: StatementClass): void;
}

export function createRouteGuard(metrics: DatabaseMetrics, opts: RouteGuardOptions = {}): RouteGuard {
  const throws = opts.throws ?? process.env.NODE_ENV === "test";
  const log = opts.log ?? ((m: string) => console.warn(m));
  const now = opts.now ?? Date.now;
  let lastLog = Number.NEGATIVE_INFINITY;
  const pending = new Map<string, number>();
  return {
    violation(workload, cls) {
      metrics.sessionStatementOnTx(workload, cls);
      const key = `${workload}/${cls}`;
      pending.set(key, (pending.get(key) ?? 0) + 1);
      const t = now();
      if (t - lastLog >= GUARD_LOG_WINDOW_MS) {
        lastLog = t;
        const summary = [...pending].map(([k, n]) => `${k} x${n}`).join(", ");
        pending.clear();
        log(`gateway db: session-only statements ran on the transaction route (${summary}); they need the session route. Next report in ${GUARD_LOG_WINDOW_MS / 1000} s.`);
      }
      if (throws) throw new SessionStatementOnTxRoute(cls, workload);
    },
  };
}

export interface InstrumentContext {
  workload: string;
  route: DbRouteLabel;
  metrics: DatabaseMetrics;
  /** Set on the transaction route only. */
  guard?: RouteGuard | undefined;
  /** False for a pool that only reports in-flight operations. */
  statements?: boolean;
  /** Starts one top-level pool operation and returns its completion callback. */
  startOperation?: (() => () => void) | undefined;
}

type AnyFn = (...args: unknown[]) => unknown;

function note(ctx: InstrumentContext, cls: StatementClass): void {
  ctx.metrics.statement(ctx.workload, ctx.route, cls);
  if (ctx.guard && isSessionOnly(cls)) ctx.guard.violation(ctx.workload, cls);
}

const isThenable = (v: unknown): v is { then: AnyFn } => typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

/** Wraps a pending query so the time from first `then` to its end is observed. */
function timeQuery<T extends object>(query: T, ctx: InstrumentContext): T {
  let finishOperation: (() => void) | undefined;
  let started = false;
  const proxy: T = new Proxy(query, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "then") {
        return (ok?: AnyFn, err?: AnyFn) => {
          if (!started) {
            started = true;
            finishOperation = ctx.startOperation?.();
          }
          const start = ctx.statements !== false ? performance.now() : undefined;
          const done = (): void => {
            finishOperation?.();
            finishOperation = undefined;
            if (start !== undefined) ctx.metrics.operation(ctx.workload, ctx.route, (performance.now() - start) / 1000);
          };
          try {
            return (value as AnyFn).call(
              target,
              (x: unknown) => {
                done();
                return ok ? ok(x) : x;
              },
              (e: unknown) => {
                done();
                if (err) return err(e);
                throw e;
              },
            );
          } catch (error) {
            done();
            throw error;
          }
        };
      }
      // `catch` and `finally` of the real query call its own `then`: send them through the proxy so they are timed too.
      if (prop === "catch") return (f?: AnyFn) => Promise.resolve(proxy).catch(f as never);
      if (prop === "finally") return (f?: () => void) => Promise.resolve(proxy).finally(f);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const result = (value as AnyFn).apply(target, args);
          return result === target ? proxy : result;
        };
      }
      return value;
    },
  });
  return proxy;
}

function wrapResult(result: unknown, ctx: InstrumentContext): unknown {
  return isThenable(result) ? timeQuery(result, ctx) : result;
}

/** Wraps the callback of begin/savepoint: its first argument is a transaction or savepoint handle. */
function wrapCallback(args: unknown[], ctx: InstrumentContext): unknown[] {
  const i = args.findIndex((a) => typeof a === "function");
  if (i < 0) return args;
  const cb = args[i] as AnyFn;
  const out = [...args];
  out[i] = (handle: unknown, ...rest: unknown[]) => cb(handle && (typeof handle === "object" || typeof handle === "function") ? instrumentSql(handle as object, ctx) : handle, ...rest);
  return out;
}

/** Returns a counting and timing view of `sql`. A call on the view reaches `sql` unchanged. */
export function instrumentSql<T extends object>(sql: T, ctx: InstrumentContext): T {
  const statements = ctx.statements !== false;
  // Queries on a transaction or reserved connection do not enter the pool again.
  const nested = { ...ctx, startOperation: undefined };
  return new Proxy(sql, {
    apply(target, _this, args: unknown[]) {
      const first = args[0] as unknown;
      // A tagged template call: `strings` is an array with a `raw` property. Anything else is a helper call, `sql(rows)`.
      if (statements && Array.isArray(first) && "raw" in first) note(ctx, classifyTemplate(first));
      return wrapResult(Reflect.apply(target as unknown as AnyFn, target, args), ctx);
    },
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const fn = value as AnyFn;
      switch (prop) {
        case "unsafe":
          return (...args: unknown[]) => {
            if (statements) note(ctx, classifyText(String(args[0])));
            return wrapResult(fn.apply(target, args), ctx);
          };
        case "begin":
        case "transaction":
        case "distributed":
        case "beginDistributed": {
          const start = ctx.startOperation;
          const begin = (...args: unknown[]) => fn.apply(target, statements ? wrapCallback(args, nested) : args);
          if (!start) return begin;
          return async (...args: unknown[]) => {
            const finish = start();
            try {
              return await begin(...args);
            } finally {
              finish();
            }
          };
        }
        case "savepoint":
          return (...args: unknown[]) => fn.apply(target, statements ? wrapCallback(args, nested) : args);
        case "reserve":
          if (!statements) return fn.bind(target);
          return (...args: unknown[]) => {
            note(ctx, "reserve");
            return Promise.resolve(fn.apply(target, args)).then((r) => instrumentSql(r as object, nested));
          };
        case "listen":
          if (!statements) return fn.bind(target);
          return (...args: unknown[]) => {
            note(ctx, "listen");
            return fn.apply(target, args);
          };
        default:
          return fn.bind(target);
      }
    },
  });
}
