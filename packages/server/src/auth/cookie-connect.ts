import type { CookieConfig } from "@a-workbench/shared";
import { config } from "../config";
import { db } from "../db";
import { resolveConnectionId, listAccounts } from "./tokens";
import { parseConnectIntent } from "./plugin-oauth";
import { captureLiveCookies, liveTabUrl } from "./browser-session";
import { storeCookies, getCookies, addCookieAccount, setConnectionInstanceUrl, cookieRowId, type CookieData } from "./cookie";
import { resolveCookieAuth, instanceUrlFromConfig, connectionOrigin, connectionHost, cookieOrigin, validateCookieInstance } from "./cookie-instance";
import type { CookieConnectPlan } from "./reconnect/connect-lock";

// The manual cookie connect (portal live view or a connect link) in two
// halves: plan when it starts (which instance the login page opens on, and
// which row the cookies go to), commit at capture. The plan is kept
// server-side between the two (connect-lock.ts).

export class CookieConnectError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "CookieConnectError";
  }
}

async function rowsWithConfig(userId: string, integration: string): Promise<Array<{ id: number; config: string | null }>> {
  return db.all<{ id: number; config: string | null }>(
    "SELECT id, config FROM connections WHERE user_id = ? AND integration = ? ORDER BY is_default DESC, id ASC",
    [userId, integration]
  );
}

async function checkedInstance(integration: string, auth: CookieConfig, raw: string | undefined): Promise<string> {
  const check = await validateCookieInstance(integration, auth, raw);
  if (!check.ok) {
    // A lookup that failed for a transient reason says nothing about the host: retryable, not a refusal.
    if (check.code === "INSTANCE_DNS_UNAVAILABLE") throw new CookieConnectError(503, "INSTANCE_DNS_UNAVAILABLE", check.error);
    throw new CookieConnectError(400, "INVALID_INSTANCE", check.error);
  }
  return check.origin;
}

/**
 * Refuse a second account on the same origin. The capture chromium profile is
 * per user, so two identities on one host would share (and overwrite) the
 * same browser cookies: one account per instance host is the supported model.
 */
async function assertOriginFree(userId: string, integration: string, auth: CookieConfig, instanceUrl: string | undefined): Promise<void> {
  // By host, not origin: cookies are scoped to a host whatever the port, so
  // https://host and https://host:8443 share one browser session.
  const host = connectionHost(auth, instanceUrl ? { instanceUrl } : null);
  const rows = await rowsWithConfig(userId, integration);
  const taken = rows.find((r) => connectionHost(auth, r.config) === host);
  if (taken) {
    const named = (await listAccounts(userId, integration)).find((a) => a.id === taken.id);
    const as = named ? ` as account "${named.label?.trim() || named.account}"` : "";
    throw new CookieConnectError(
      409,
      "INSTANCE_ALREADY_CONNECTED",
      `${host} is already connected to ${integration}${as}. Reconnect that account instead: one account per instance host is supported.`
    );
  }
}

/**
 * Decide what a cookie connect is for. Flag off: the one row, as always
 * ("legacy"), with the instance from the request, else the row's stored one,
 * else the default. Flag on: an explicit intent, or (none) add the first
 * account / reconnect the default, like OAuth. A reconnect always uses the
 * row's own instance.
 *
 * Flag on, a request instanceUrl is never dropped silently (a login on that
 * host would otherwise be captured as a reconnect of another host's row):
 * - with no intent (the legacy GET route), it picks the account: the one
 *   whose origin it is is reconnected, else a new account is added for it;
 * - with `reconnect:<id>`, it must be that account's own origin, else 400
 *   INSTANCE_MISMATCH.
 */
export async function planCookieConnect(
  userId: string,
  integration: string,
  auth: CookieConfig,
  opts: { instanceUrl?: string; intent?: string } = {}
): Promise<CookieConnectPlan> {
  if (!config.MULTI_ACCOUNT_ENABLED) {
    if (!auth.instance) return { kind: "legacy" };
    if (!opts.instanceUrl?.trim()) {
      const row = (await rowsWithConfig(userId, integration))[0];
      const stored = instanceUrlFromConfig(row?.config);
      if (stored) return { kind: "legacy", instanceUrl: stored };
    }
    return { kind: "legacy", instanceUrl: await checkedInstance(integration, auth, opts.instanceUrl) };
  }

  let intent = opts.intent !== undefined ? parseConnectIntent(opts.intent) : null;
  if (opts.intent !== undefined && !intent) {
    throw new CookieConnectError(400, "INVALID_INTENT", "intent must be add or reconnect:<id>");
  }
  const requested = auth.instance && opts.instanceUrl?.trim() ? await checkedInstance(integration, auth, opts.instanceUrl) : undefined;
  const originOf = (instanceUrl: string) => connectionOrigin(auth, { instanceUrl });
  if (!intent && requested) {
    const rows = await rowsWithConfig(userId, integration);
    const owner = rows.find((r) => connectionOrigin(auth, r.config) === originOf(requested));
    intent = owner ? { kind: "reconnect", id: owner.id } : { kind: "add" };
  }
  if (!intent) {
    const accounts = await listAccounts(userId, integration);
    if (accounts.length === 0) intent = { kind: "add" };
    else {
      const def = await resolveConnectionId(userId, integration);
      if (def === null) {
        throw new CookieConnectError(409, "ACCOUNT_REQUIRED", `${integration} has several accounts and none is the default. Choose the account to reconnect.`);
      }
      intent = { kind: "reconnect", id: def };
    }
  }
  if (intent.kind === "reconnect") {
    const id = intent.id;
    const row = (await rowsWithConfig(userId, integration)).find((r) => r.id === id);
    if (!row) throw new CookieConnectError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    const stored = auth.instance ? instanceUrlFromConfig(row.config) : undefined;
    if (requested && originOf(requested) !== connectionOrigin(auth, row.config)) {
      throw new CookieConnectError(
        400,
        "INSTANCE_MISMATCH",
        `This account is for ${new URL(connectionOrigin(auth, row.config)).host}, not ${new URL(requested).host}. Reconnect keeps the account's own instance: use Add account for another one.`
      );
    }
    return { kind: "reconnect", connectionId: row.id, ...(stored ? { instanceUrl: stored } : {}) };
  }
  const instanceUrl = auth.instance ? (requested ?? (await checkedInstance(integration, auth, undefined))) : undefined;
  await assertOriginFree(userId, integration, auth, instanceUrl);
  return { kind: "add", ...(instanceUrl ? { instanceUrl } : {}) };
}

/**
 * Would committing this plan point a connection at an origin other than the
 * one it has now: a new account on an origin that is not the manifest
 * default, or the one row (flag off) moving to another origin? A reconnect
 * keeps the row's own instance, so never. Routes that accept an agent
 * credential require a portal session when this is true: an agent must not
 * choose where a person's session (and, on auto-reconnect, their vault
 * password) is sent.
 */
export async function planMovesInstance(
  userId: string,
  integration: string,
  auth: CookieConfig,
  plan: CookieConnectPlan
): Promise<boolean> {
  if (!auth.instance || plan.kind === "reconnect") return false;
  const planned = cookieOrigin(auth, plan.instanceUrl);
  if (plan.kind === "add") return planned !== cookieOrigin(auth, undefined);
  const id = await cookieRowId(userId, integration);
  const row = id === null ? undefined : (await rowsWithConfig(userId, integration)).find((r) => r.id === id);
  return planned !== connectionOrigin(auth, row?.config ?? null);
}

/** The effective auth a plan opens and captures with. */
export function planAuth(auth: CookieConfig, plan: CookieConnectPlan): CookieConfig {
  return resolveCookieAuth(auth, plan.instanceUrl);
}

export interface CookieCaptureResult {
  connectionId: number;
  cookieCount: number;
  account?: string;
  label?: string | null;
}

const bareDomain = (d: string) => d.replace(/^\./, "").toLowerCase();
const domainMatches = (host: string, domains: string[]) =>
  domains.some((d) => host === bareDomain(d) || host.endsWith("." + bareDomain(d)));
const cookieKey = (c: CookieData["cookies"][number]) => `${c.name}\u0000${bareDomain(c.domain)}\u0000${c.path ?? "/"}`;

/** Captured cookies that the row does not already hold with the same value. */
function freshCookieCount(captured: CookieData, stored: CookieData | null): number {
  const known = new Map((stored?.cookies ?? []).map((c) => [cookieKey(c), c.value]));
  return captured.cookies.filter((c) => known.get(cookieKey(c)) !== c.value).length;
}

/**
 * Refuse a capture that would store the wrong host's session. The chromium
 * profile is per person and keeps every host's cookies, so a capture planned
 * for host A succeeds on A's old cookies even when the person just logged in
 * to host B (the B login is then silently lost). Refused when the live tab is
 * on a host outside the plan's cookie domains and either:
 * - it is not one of the recipe's `allowHosts` (an identity provider page), or
 * - nothing captured for the planned host is new or changed (an IdP page is
 *   fine to capture from only when the login there renewed the planned host).
 * A tab that cannot be read, or is not on an http(s) page, is not checked.
 */
async function assertCaptureMatchesTab(
  userId: string,
  integration: string,
  auth: CookieConfig,
  eff: CookieConfig,
  plan: CookieConnectPlan,
  data: CookieData
): Promise<void> {
  const url = await liveTabUrl(userId);
  if (!url) return;
  let tabHost: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return;
    tabHost = u.hostname.toLowerCase();
  } catch {
    return;
  }
  const planned = [eff.targetDomain, ...(eff.cookieDomains ?? [])];
  if (domainMatches(tabHost, planned)) return;
  const idp = domainMatches(tabHost, auth.reconnect?.allowHosts ?? []);
  if (idp) {
    const stored =
      plan.kind === "add"
        ? null
        : await getCookies(userId, integration, plan.kind === "reconnect" ? { connectionId: plan.connectionId } : undefined);
    if (freshCookieCount(data, stored) > 0) return;
  }
  const plannedHost = bareDomain(eff.targetDomain);
  throw new CookieConnectError(
    409,
    "WRONG_HOST",
    `You are signed in to ${tabHost}, but this connection is for ${plannedHost}. Log in to ${plannedHost} in the live view, or cancel and use Add account for ${tabHost}.`
  );
}

/** Capture the live session for the plan's host and store it where the plan says. */
export async function commitCookieConnect(
  userId: string,
  integration: string,
  auth: CookieConfig,
  plan: CookieConnectPlan
): Promise<CookieCaptureResult> {
  const eff = planAuth(auth, plan);
  const data = await captureLiveCookies(userId, eff.targetDomain, eff.cookieDomains);
  if (data.cookies.length === 0) {
    throw new CookieConnectError(400, "NO_COOKIES", "No cookies captured. Complete login before capturing.");
  }
  await assertCaptureMatchesTab(userId, integration, auth, eff, plan, data);
  if (plan.kind === "add") {
    // Checked again: another tab may have added the same origin meanwhile.
    await assertOriginFree(userId, integration, auth, plan.instanceUrl);
    const label = auth.instance ? eff.targetDomain : null;
    const added = await addCookieAccount(userId, integration, data, { instanceUrl: plan.instanceUrl, label });
    return { connectionId: added.id, cookieCount: data.cookies.length, account: added.account, label };
  }
  if (plan.kind === "reconnect") {
    let id: number;
    try {
      id = await storeCookies(userId, integration, data, { connectionId: plan.connectionId });
    } catch {
      throw new CookieConnectError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }
    const row = (await listAccounts(userId, integration)).find((a) => a.id === id);
    return { connectionId: id, cookieCount: data.cookies.length, account: row?.account, label: row?.label };
  }
  const id = await storeCookies(userId, integration, data);
  if (plan.instanceUrl) {
    await setConnectionInstanceUrl(id, plan.instanceUrl, auth);
  }
  return { connectionId: id, cookieCount: data.cookies.length };
}
