import type { CookieConfig } from "@a-workbench/shared";
import { config } from "../config";
import { db } from "../db";
import { resolveConnectionId, listAccounts } from "./tokens";
import { parseConnectIntent } from "./plugin-oauth";
import { captureLiveCookies } from "./browser-session";
import { storeCookies, addCookieAccount, setConnectionInstanceUrl } from "./cookie";
import { resolveCookieAuth, instanceUrlFromConfig, connectionOrigin, validateCookieInstance } from "./cookie-instance";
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
  if (!check.ok) throw new CookieConnectError(400, "INVALID_INSTANCE", check.error);
  return check.origin;
}

/**
 * Refuse a second account on the same origin. The capture chromium profile is
 * per user, so two identities on one host would share (and overwrite) the
 * same browser cookies: one account per instance host is the supported model.
 */
async function assertOriginFree(userId: string, integration: string, auth: CookieConfig, instanceUrl: string | undefined): Promise<void> {
  const origin = connectionOrigin(auth, instanceUrl ? { instanceUrl } : null);
  const rows = await rowsWithConfig(userId, integration);
  if (rows.some((r) => connectionOrigin(auth, r.config) === origin)) {
    throw new CookieConnectError(
      409,
      "INSTANCE_ALREADY_CONNECTED",
      `An account for ${new URL(origin).host} is already connected to ${integration}. Reconnect that account instead: one account per instance host is supported.`
    );
  }
}

/**
 * Decide what a cookie connect is for. Flag off: the one row, as always
 * ("legacy"), with the instance from the request, else the row's stored one,
 * else the default. Flag on: an explicit intent, or (none) add the first
 * account / reconnect the default, like OAuth. A reconnect always uses the
 * row's own instance; the request's instanceUrl is ignored for it.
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
    return { kind: "reconnect", connectionId: row.id, ...(stored ? { instanceUrl: stored } : {}) };
  }
  const instanceUrl = auth.instance ? await checkedInstance(integration, auth, opts.instanceUrl) : undefined;
  await assertOriginFree(userId, integration, auth, instanceUrl);
  return { kind: "add", ...(instanceUrl ? { instanceUrl } : {}) };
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
  if (plan.instanceUrl) await setConnectionInstanceUrl(id, plan.instanceUrl);
  return { connectionId: id, cookieCount: data.cookies.length };
}
