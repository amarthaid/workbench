import { rm } from "node:fs/promises";
import WebSocket from "ws";
import { db } from "../db";
import { encrypt, decrypt } from "./encryption";
import { config } from "../config";
import { upsertConnection, resolveConnectionId, deleteToken, insertAccountRow } from "./tokens";
import { activeProfiles, userProfileDir } from "./profile-chromium";
import { CDP_ORIGIN } from "./cdp-origin";
import { getReconnectState, updateReconnectState, type StateSel } from "./reconnect/state";
import { mergeCookies, type SetCookieUpdate } from "./set-cookie";
import { connectionOrigin, cookieOrigin } from "./cookie-instance";
import type { CookieConfig } from "@a-workbench/shared";

/**
 * Which cookie connection to act on. Omitted: the one row (the default, else
 * the oldest), as cookie integrations always worked. A connection id selects
 * one account of a multi-account cookie integration (MULTI_ACCOUNT_ENABLED).
 */
export type CookieSel = StateSel;

export interface CookieData {
  domain: string;
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Strict" | "Lax" | "None";
  }>;
  capturedAt: number;
  /**
   * Epoch ms when this jar was last written as a whole (capture, import,
   * auto-reconnect: storeCookies, addCookieAccount). Not changed by absorbing
   * a Set-Cookie. A response to a request sent with an older jar must not
   * delete cookies of the newer one (absorbSetCookies).
   */
  storedAt?: number;
}

type CdpSend = (payload: Record<string, unknown>) => void;
export function createProxyAuthHandler(creds: { username: string; password: string }) {
  let id = 1000;
  return function handle(msg: Record<string, any>, send: CdpSend): void {
    if (msg.method === "Target.attachedToTarget") {
      send({ sessionId: msg.params.sessionId, id: id++, method: "Fetch.enable", params: { handleAuthRequests: true } });
    } else if (msg.method === "Fetch.authRequired") {
      const isProxy = msg.params?.authChallenge?.source === "Proxy";
      send({
        sessionId: msg.sessionId,
        id: id++,
        method: "Fetch.continueWithAuth",
        params: {
          requestId: msg.params.requestId,
          authChallengeResponse: isProxy
            ? { response: "ProvideCredentials", username: creds.username, password: creds.password }
            : { response: "Default" },
        },
      });
    } else if (msg.method === "Fetch.requestPaused") {
      send({ sessionId: msg.sessionId, id: id++, method: "Fetch.continueRequest", params: { requestId: msg.params.requestId } });
    }
  };
}

export function startProxyAuth(browserWsUrl: string, username: string, password: string): WebSocket {
  const handler = createProxyAuthHandler({ username, password });
  const ws = new WebSocket(browserWsUrl, { perMessageDeflate: false, origin: CDP_ORIGIN });
  ws.on("open", () => {
    ws.send(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false } }));
  });
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      handler(msg, (payload) => ws.send(JSON.stringify(payload)));
    } catch { /* ignore malformed frames */ }
  });
  ws.on("error", () => { /* best-effort */ });
  return ws;
}

export type RawCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
};

export function filterCookies(
  raw: RawCookie[],
  domains: string[],
  now: number = Math.floor(Date.now() / 1000)
): CookieData["cookies"] {
  const allowed = new Set(domains.map((d) => d.replace(/^\./, "").toLowerCase()));
  const allowedArr = Array.from(allowed);
  return raw
    .filter((c) => {
      if (c.expires && c.expires > 0 && c.expires < now) return false;
      const bare = c.domain.replace(/^\./, "").toLowerCase();
      return allowedArr.some((d) => bare === d || bare.endsWith("." + d));
    })
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires && c.expires > 0 ? Math.floor(c.expires) : undefined,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite as "Strict" | "Lax" | "None" | undefined,
    }));
}

export async function resetBrowserProfile(userId: string): Promise<void> {
  if (activeProfiles.has(userId)) {
    throw new Error("BROWSER_SESSION_BUSY: finish or cancel the active browser session first");
  }
  await rm(userProfileDir(userId), { recursive: true, force: true }).catch(() => undefined);
}

// One cookie write at a time per user + integration in this process: a full
// store and a Set-Cookie merge (read, merge, write) never interleave here.
// Across processes the merge is a compare-and-swap on the stored ciphertext.
const writeLocks = new Map<string, Promise<unknown>>();

function withCookieLock<T>(userId: string, integration: string, fn: () => Promise<T>): Promise<T> {
  const key = `${userId}\u0000${integration}`;
  const prev = writeLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  writeLocks.set(key, tail);
  void tail.then(() => {
    if (writeLocks.get(key) === tail) writeLocks.delete(key);
  });
  return run;
}

/**
 * The row a cookie read or write acts on. A connection id: that row (scoped
 * to the user and integration). None: resolveConnectionId's default, the same
 * row getConnectionConfig and the reconnect state use, so cookies, config and
 * state never come from two different rows. Null when there is no such row
 * (or, flag on, several accounts and no default).
 */
export function cookieRowId(userId: string, integration: string, sel?: CookieSel): Promise<number | null> {
  return resolveConnectionId(userId, integration, sel?.connectionId !== undefined ? { connectionId: sel.connectionId } : undefined);
}

export async function storeCookies(
  userId: string,
  integration: string,
  data: CookieData,
  sel?: CookieSel
): Promise<number> {
  // Without a selection cookie integrations keep one row, the default one.
  // Update-then-insert so it works before and after the unique-key swap. With
  // a connection id the cookies go to that row only (it must exist).
  const stamped: CookieData = { ...data, storedAt: Date.now() };
  const id = await withCookieLock(userId, integration, () =>
    upsertConnection(
      userId,
      integration,
      {
        access_token: encrypt("cookie-auth"),
        cookies: encrypt(JSON.stringify(stamped)),
      },
      sel?.connectionId !== undefined ? { connectionId: sel.connectionId } : {}
    )
  );
  // Fresh cookies (manual connect, import, or auto-reconnect) end a dead spell.
  // A recorded failure stays: it holds the cooldown, and import accepts an API
  // key, so clearing it here would let an agent loop import -> dead call ->
  // recipe run and replay the vault password without a cap. Only a portal
  // session clears it (clearReconnectFailure).
  await updateReconnectState(userId, integration, { deadAt: undefined }, { connectionId: id });
  return id;
}

/**
 * Add a cookie account as a new connection row (MULTI_ACCOUNT_ENABLED), with
 * its instance origin in config. Label: the instance host, so two Grafana
 * accounts read as their hosts.
 */
export async function addCookieAccount(
  userId: string,
  integration: string,
  data: CookieData,
  opts: { instanceUrl?: string; label?: string | null } = {}
): Promise<{ id: number; account: string }> {
  const set = {
    access_token: encrypt("cookie-auth"),
    cookies: encrypt(JSON.stringify({ ...data, storedAt: Date.now() })),
    config: opts.instanceUrl ? JSON.stringify({ instanceUrl: opts.instanceUrl }) : null,
    ...(opts.label ? { label: opts.label } : {}),
  };
  const added = await insertAccountRow(userId, integration, set, opts.label);
  return { id: added.id, account: added.account };
}

/**
 * Record the instance origin on one row, keeping the rest of its config. When
 * the row's effective origin changes (its old instance, else the manifest
 * default), the auto-reconnect state for the old host goes: the bindings name
 * vault secrets chosen for that host, and its last run, cooldown and dead
 * mark describe that host's session, not the new one. `clearedAt` stays.
 */
export async function setConnectionInstanceUrl(connectionId: number, instanceUrl: string, auth: CookieConfig): Promise<void> {
  const row = await db.get<{ config: string | null }>("SELECT config FROM connections WHERE id = ?", [connectionId]);
  if (!row) return;
  let cfg: Record<string, unknown> = {};
  if (row.config) {
    try {
      const parsed = JSON.parse(row.config) as unknown;
      // Text that is not a JSON object is never ours to rewrite.
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      cfg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
  }
  if (cfg.instanceUrl === instanceUrl) return;
  const next: Record<string, unknown> = { ...cfg, instanceUrl };
  const moved = connectionOrigin(auth, cfg) !== cookieOrigin(auth, instanceUrl);
  if (moved && next.reconnect && typeof next.reconnect === "object") {
    const { bindings: _b, last: _l, recipeAt: _r, deadAt: _d, ...rest } = next.reconnect as Record<string, unknown>;
    if (Object.keys(rest).length) next.reconnect = rest;
    else delete next.reconnect;
  }
  await db.run("UPDATE connections SET config = ? WHERE id = ?", [JSON.stringify(next), connectionId]);
}

/**
 * Drop a failed attempt (and so its cooldown), keeping a success, and stamp
 * `clearedAt` so a run the runner only remembers in memory (the row was
 * deleted and re-imported since) stops holding too. Call only on a path a
 * signed-in human drove (portal session): a manual reconnect there means the
 * stale "Auto-reconnect failed" no longer applies.
 */
export async function clearReconnectFailure(userId: string, integration: string, sel?: CookieSel): Promise<void> {
  const { last } = await getReconnectState(userId, integration, sel);
  await updateReconnectState(
    userId,
    integration,
    {
      clearedAt: Date.now(),
      ...(last && !last.ok ? { last: undefined } : {}),
    },
    sel
  );
}

export async function getCookies(userId: string, integration: string, sel?: CookieSel): Promise<CookieData | null> {
  const id = await cookieRowId(userId, integration, sel);
  if (id === null) return null;
  const row = await db.get<{ cookies: Buffer | null }>("SELECT cookies FROM connections WHERE id = ?", [id]);
  if (!row?.cookies) return null;
  return JSON.parse(decrypt(row.cookies)) as CookieData;
}

/**
 * Merge cookies an upstream set (Set-Cookie) into the stored cookies of one
 * connection row, like a browser cookie jar. Re-reads the row so a concurrent
 * writer's unrelated cookies are kept (last write wins per name+domain+path).
 * Writes only when something changed, and only the cookies column: reconnect
 * state and config are untouched.
 *
 * Safe against a concurrent store: in this process the merge holds the same
 * lock as storeCookies; across processes the write is a compare-and-swap on
 * the ciphertext it read (fresh IV per write, so any other write changes it),
 * retried once on a fresh read. `sentJarAt` is the `storedAt` of the jar the
 * request was sent with: when the stored jar is newer (a capture or reconnect
 * landed meanwhile), deletions in this response are about the old session and
 * are skipped. A request sent with an unstamped jar (or no `sentJarAt`) counts
 * as 0, older than any stamped jar. Returns the stored data after the merge,
 * or null when there is no row or nothing changed.
 */
export async function absorbSetCookies(
  userId: string,
  integration: string,
  updates: SetCookieUpdate[],
  sel?: CookieSel,
  opts: { sentJarAt?: number } = {}
): Promise<CookieData | null> {
  if (!updates.length) return null;
  return withCookieLock(userId, integration, async () => {
    const id = await cookieRowId(userId, integration, sel);
    if (id === null) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await db.get<{ cookies: Buffer | null }>("SELECT cookies FROM connections WHERE id = ?", [id]);
      if (!row?.cookies) return null;
      const current = JSON.parse(decrypt(row.cookies)) as CookieData;
      // A jar with no `storedAt` (stored before it existed) has an unknown
      // age: it counts as 0, so a response to it deletes nothing once a
      // stamped jar has replaced it.
      const stale = (current.storedAt ?? 0) > (opts.sentJarAt ?? 0);
      const apply = stale ? updates.filter((u) => !u.remove) : updates;
      const { cookies, changed } = mergeCookies(current.cookies, apply);
      if (!changed) return null;
      const next: CookieData = { ...current, cookies };
      const { changes } = await db.run("UPDATE connections SET cookies = ?, updated_at = ? WHERE id = ? AND cookies = ?", [
        encrypt(JSON.stringify(next)),
        Math.floor(Date.now() / 1000),
        id,
        row.cookies,
      ]);
      if (changes > 0) return next;
      // Another process wrote the row between the read and the write: merge again on what it wrote.
    }
    return null;
  });
}

/**
 * Disconnect. A connection id removes that account only. Without one: flag
 * off, every row goes (one row, as always); flag on, the default account only,
 * like deleteToken, so the other accounts survive.
 */
export async function deleteCookies(userId: string, integration: string, sel?: CookieSel): Promise<void> {
  if (sel?.connectionId !== undefined) {
    await deleteToken(userId, integration, { connectionId: sel.connectionId });
    return;
  }
  if (config.MULTI_ACCOUNT_ENABLED) {
    await deleteToken(userId, integration);
    return;
  }
  await db.run("DELETE FROM connections WHERE user_id = ? AND integration = ?", [userId, integration]);
}

export function isCookieExpired(data: CookieData): boolean {
  const now = Math.floor(Date.now() / 1000);
  if (data.cookies.length === 0) return true;
  const liveCount = data.cookies.filter((c) => !c.expires || c.expires >= now).length;
  return liveCount === 0;
}

export async function hasValidCookies(userId: string, integration: string, sel?: CookieSel): Promise<boolean> {
  const data = await getCookies(userId, integration, sel);
  if (!data || isCookieExpired(data)) return false;
  return !(await getReconnectState(userId, integration, sel)).deadAt;
}

/**
 * hasValidCookies for each of the given connection rows, keyed by row id. The
 * one rule for "connected" of a cookie account everywhere it is shown (the
 * Apps list, the accounts route, list_integrations): a row merely holding a
 * jar is not connected, because a tool call on it answers NOT_CONNECTED once
 * every cookie expired or reconnect gave up.
 */
export async function validCookieRows(userId: string, integration: string, ids: number[]): Promise<Map<number, boolean>> {
  const valid = await Promise.all(ids.map((id) => hasValidCookies(userId, integration, { connectionId: id })));
  return new Map(ids.map((id, i) => [id, valid[i]]));
}
