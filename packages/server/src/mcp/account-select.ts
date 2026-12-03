import type { Integration, ToolEffect } from "@a-workbench/shared";
import { config } from "../config";
import { listAccounts, resolveConnectionId } from "../auth/tokens";

/** What an agent may be told about an account: alias, the person's own label, and which is default. */
export interface AccountView {
  account: string;
  label: string | null;
  default: boolean;
}

export const ACCOUNT_MAX_LENGTH = 64;

export type Selection =
  | {
      ok: true;
      /** The row to run as; undefined means the legacy default-row path (no account involved). */
      connectionId?: number;
      account?: string;
      /** The person has two or more accounts here: results carry the account used. */
      multi: boolean;
      /** Every account, only when `multi` and the caller is the person themself. */
      accounts?: AccountView[];
    }
  | {
      ok: false;
      error: "ACCOUNT_REQUIRED" | "ACCOUNT_NOT_FOUND" | "NOT_CONNECTED";
      message: string;
      accounts?: AccountView[];
    };

const view = (rows: Awaited<ReturnType<typeof listAccounts>>): AccountView[] =>
  rows.map((a) => ({ account: a.account, label: a.label, default: a.isDefault }));

/**
 * Decide which connection row a tool call runs as.
 *
 * Nothing here changes behavior until MULTI_ACCOUNT_ENABLED is on AND the person
 * has two or more accounts for the integration: with one account, or none, the
 * requested `account` is ignored without an error.
 *
 * With two or more:
 * - `account` named: that row, or ACCOUNT_NOT_FOUND listing the choices.
 * - omitted, read tool: the default row (ACCOUNT_REQUIRED if there is none).
 * - omitted, write or destructive tool: ACCOUNT_REQUIRED, so the agent asks.
 *
 * Never selectable: no integration auth ("none") and integrations that
 * declare `multiAccount: false`. Cookie integrations are selectable: each
 * account is its own connection row (its own cookies and instance host).
 *
 * A delegated call (`actor`) never sees the owner's aliases or labels, ignores
 * any requested account, and runs as the pinned connection when the caller
 * supplies one (a delegated Space) or else the owner's default.
 */
export async function selectAccount(
  userId: string,
  integ: Integration | undefined,
  integration: string,
  effect: ToolEffect,
  opts: { requested?: string; actor?: boolean; pinnedConnectionId?: number } = {}
): Promise<Selection> {
  if (!config.MULTI_ACCOUNT_ENABLED || !integ) return { ok: true, multi: false };
  if (integ.auth.type === "none" || integ.multiAccount === false) {
    return { ok: true, multi: false };
  }
  const rows = await listAccounts(userId, integration);

  if (opts.actor) {
    const generic = {
      ok: false as const,
      error: "NOT_CONNECTED" as const,
      message: `${integration} is not connected for this Space.`,
    };
    if (opts.pinnedConnectionId !== undefined) {
      const pinned = rows.find((r) => r.id === opts.pinnedConnectionId);
      return pinned ? { ok: true, connectionId: pinned.id, account: pinned.account, multi: false } : generic;
    }
    if (rows.length === 0) return { ok: true, multi: false };
    const def = await resolveConnectionId(userId, integration);
    if (def === null) return generic;
    return { ok: true, connectionId: def, account: rows.find((r) => r.id === def)?.account, multi: false };
  }

  if (rows.length === 0) return { ok: true, multi: false };
  if (rows.length === 1) return { ok: true, connectionId: rows[0].id, account: rows[0].account, multi: false };

  const accounts = view(rows);
  if (opts.requested !== undefined) {
    const hit = rows.find((r) => r.account === opts.requested);
    if (!hit) {
      return {
        ok: false,
        error: "ACCOUNT_NOT_FOUND",
        message: `No account '${opts.requested}' for ${integration}. Choose one of the listed accounts.`,
        accounts,
      };
    }
    return { ok: true, connectionId: hit.id, account: hit.account, multi: true, accounts };
  }
  if (effect === "read") {
    const def = rows.find((r) => r.isDefault);
    if (def) return { ok: true, connectionId: def.id, account: def.account, multi: true, accounts };
    return {
      ok: false,
      error: "ACCOUNT_REQUIRED",
      message: `${integration} has ${rows.length} accounts and none is the default. Pass \`account\` (one of the listed aliases).`,
      accounts,
    };
  }
  return {
    ok: false,
    error: "ACCOUNT_REQUIRED",
    message: `${integration} has ${rows.length} accounts. This tool changes data: ask the person which account to use, then pass \`account\` (an alias from the list).`,
    accounts,
  };
}

/** Accounts of an integration for discovery output. Empty unless the flag is on and there are two or more. */
export async function discoverableAccounts(userId: string, integration: string): Promise<AccountView[]> {
  if (!config.MULTI_ACCOUNT_ENABLED) return [];
  const rows = await listAccounts(userId, integration);
  return rows.length >= 2 ? view(rows) : [];
}
