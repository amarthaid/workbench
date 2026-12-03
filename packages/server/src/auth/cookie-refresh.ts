import type { CookieSessionConfig } from "@a-workbench/shared";
import { absorbSetCookies, cookieRowId, getCookies, type CookieSel } from "./cookie";
import { allowedUpdates, buildCookieHeader } from "./set-cookie";
import { updateReconnectState } from "./reconnect/state";
import { matchesDead } from "./reconnect/dead";

/**
 * session.refresh: a lightweight renewal (Grafana's token rotation) tried
 * before the dead/reconnect path. It is not a reconnect: it types nothing,
 * never counts as a recipe run and never touches the cooldown state. A
 * success only ends a dead spell (deadAt), like storeCookies.
 */

/** The refresh request's own bound: a hung upstream must not hold the tool call. */
export const REFRESH_TIMEOUT_MS = 10_000;

/**
 * After a refresh that failed (non-2xx, network error, timeout), or answered
 * 2xx but whose retry still matched `when`, no refresh for this connection
 * for this long, so repeated calls do not send a refresh (and re-send their
 * body) each. Calls then go straight to the dead path.
 */
export const REFRESH_HOLD_MS = 60_000;

/**
 * Does this response ask for a refresh? With `when`: its statuses and, if
 * set, `bodyIncludes` (read from a clone, so `res` stays readable). Without
 * `when`: exactly the session.dead rule (status and, if set, redirectTo), so
 * an ordinary 3xx that is not the login redirect never triggers one.
 */
export async function matchesRefresh(res: Response, session: CookieSessionConfig, requestUrl: string): Promise<boolean> {
  const refresh = session.refresh;
  if (!refresh) return false;
  if (!refresh.when) return matchesDead(res, session.dead, requestUrl);
  const statuses = refresh.when.status ?? session.dead.status;
  if (!statuses.includes(res.status)) return false;
  const needle = refresh.when.bodyIncludes;
  if (!needle) return true;
  const text = await res
    .clone()
    .text()
    .catch(() => "");
  return text.includes(needle);
}

// One refresh at a time per connection row in this process: concurrent calls
// that hit the same expired token share it instead of rotating the token N
// times. Keyed by the resolved row id, so a call without a selection (the
// default row) and one naming that row by id share one flight.
const inflight = new Map<string, Promise<boolean>>();
// Connection rows whose refresh did not cure the response, until when (epoch ms).
const held = new Map<string, number>();

export interface RefreshTarget {
  userId: string;
  integration: string;
  sel?: CookieSel;
  session: CookieSessionConfig;
  /** The connection's origin, port included (cookieOrigin). */
  origin: string;
  /** Hosts whose cookies may be stored (targetDomain + cookieDomains). */
  allowed: string[];
}

function rowKey(t: RefreshTarget, rowId: number): string {
  return `${t.userId}\u0000${t.integration}\u0000${rowId}`;
}

/** "ok": 2xx. "failed": sent, and non-2xx or threw (held). "skipped": nothing to send. */
type RefreshResult = "ok" | "failed" | "skipped";

async function runRefresh(t: RefreshTarget, rowId: number): Promise<RefreshResult> {
  const refresh = t.session.refresh;
  if (!refresh) return "skipped";
  const sel = { connectionId: rowId };
  try {
    // The latest stored cookies, not the caller's copy: another call may have
    // absorbed newer ones since this one was sent.
    const data = await getCookies(t.userId, t.integration, sel);
    if (!data) return "skipped";
    const url = new URL(refresh.path, t.origin + "/");
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const res = await fetch(url.toString(), {
      method: refresh.method ?? "GET",
      headers: { Cookie: buildCookieHeader(data, host, url.pathname) },
      redirect: "manual",
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    const updates = allowedUpdates(res, url.toString(), t.allowed);
    await absorbSetCookies(t.userId, t.integration, updates, sel, { sentJarAt: data.storedAt });
    if (res.status < 200 || res.status >= 300) return "failed";
    await updateReconnectState(t.userId, t.integration, { deadAt: undefined }, sel);
    return "ok";
  } catch {
    return "failed";
  }
}

/**
 * Run the refresh, sharing one in-flight attempt per connection row. True on
 * a 2xx. False without sending anything when the row does not resolve or is
 * held (a failed refresh, or refreshNotCured).
 */
export async function refreshCookieSession(t: RefreshTarget, now = Date.now()): Promise<boolean> {
  const rowId = await cookieRowId(t.userId, t.integration, t.sel);
  if (rowId === null) return false;
  const key = rowKey(t, rowId);
  const until = held.get(key);
  if (until !== undefined) {
    if (now < until) return false;
    held.delete(key);
  }
  const running = inflight.get(key);
  if (running) return running;
  const p = runRefresh(t, rowId)
    .then((r) => {
      if (r === "failed") held.set(key, Date.now() + REFRESH_HOLD_MS);
      return r === "ok";
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/**
 * The refresh answered 2xx, but the retried call still matched `when`: this
 * response is not one a refresh cures. Hold refreshes for this connection
 * for REFRESH_HOLD_MS.
 */
export async function refreshNotCured(t: Pick<RefreshTarget, "userId" | "integration" | "sel">, now = Date.now()): Promise<void> {
  const rowId = await cookieRowId(t.userId, t.integration, t.sel);
  if (rowId === null) return;
  held.set(`${t.userId}\u0000${t.integration}\u0000${rowId}`, now + REFRESH_HOLD_MS);
}

/** Test seam: forget holds and in-flight refreshes. */
export function __resetRefreshState(): void {
  held.clear();
  inflight.clear();
}
