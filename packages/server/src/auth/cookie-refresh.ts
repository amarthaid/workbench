import type { CookieSessionConfig } from "@a-workbench/shared";
import { absorbSetCookies, getCookies, type CookieSel } from "./cookie";
import { allowedUpdates, buildCookieHeader } from "./set-cookie";
import { updateReconnectState } from "./reconnect/state";

/**
 * session.refresh: a lightweight renewal (Grafana's token rotation) tried
 * before the dead/reconnect path. It is not a reconnect: it types nothing,
 * never counts as a recipe run and never touches the cooldown state. A
 * success only ends a dead spell (deadAt), like storeCookies.
 */

/** Does this response ask for a refresh? Reads the body from a clone, so `res` stays readable. */
export async function matchesRefresh(res: Response, session: CookieSessionConfig): Promise<boolean> {
  const refresh = session.refresh;
  if (!refresh) return false;
  const statuses = refresh.when?.status ?? session.dead.status;
  if (!statuses.includes(res.status)) return false;
  const needle = refresh.when?.bodyIncludes;
  if (!needle) return true;
  const text = await res
    .clone()
    .text()
    .catch(() => "");
  return text.includes(needle);
}

// One refresh at a time per connection in this process: concurrent calls that
// hit the same expired token share it instead of rotating the token N times.
const inflight = new Map<string, Promise<boolean>>();

export interface RefreshTarget {
  userId: string;
  integration: string;
  sel?: CookieSel;
  session: CookieSessionConfig;
  /** The connection's origin (its instance, else https://targetDomain). */
  origin: string;
  /** Hosts whose cookies may be stored (targetDomain + cookieDomains). */
  allowed: string[];
}

function keyOf(t: RefreshTarget): string {
  const conn = t.sel?.connectionId !== undefined ? `conn:${t.sel.connectionId}` : "default";
  return `${t.userId}\u0000${t.integration}\u0000${conn}`;
}

async function runRefresh(t: RefreshTarget): Promise<boolean> {
  const refresh = t.session.refresh;
  if (!refresh) return false;
  try {
    // The latest stored cookies, not the caller's copy: another call may have
    // absorbed newer ones since this one was sent.
    const data = await getCookies(t.userId, t.integration, t.sel);
    if (!data) return false;
    const url = new URL(refresh.path, t.origin + "/");
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const res = await fetch(url.toString(), {
      method: refresh.method ?? "GET",
      headers: { Cookie: buildCookieHeader(data, host) },
      redirect: "manual",
    });
    await res.body?.cancel().catch(() => undefined);
    const updates = allowedUpdates(res, url.toString(), t.allowed);
    await absorbSetCookies(t.userId, t.integration, updates, t.sel);
    if (res.status < 200 || res.status >= 300) return false;
    await updateReconnectState(t.userId, t.integration, { deadAt: undefined }, t.sel);
    return true;
  } catch {
    return false;
  }
}

/** Run the refresh, sharing one in-flight attempt per connection. True on a 2xx. */
export function refreshCookieSession(t: RefreshTarget): Promise<boolean> {
  const key = keyOf(t);
  const running = inflight.get(key);
  if (running) return running;
  const p = runRefresh(t).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
