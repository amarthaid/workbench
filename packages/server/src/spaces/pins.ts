import { config } from "../config";
import { db } from "../db";
import { registry } from "../plugins/registry";
import { listAccounts, resolveConnectionId } from "../auth/tokens";
import { setAccountTenantMismatchHandler } from "../auth/plugin-oauth";
import { isInternalTool } from "./approvals";
import { recordDelegationChange } from "./delegation";
import { encodePins, getSpace, type DelegatePins, type Space } from "./store";

// Which owner account a delegated Space runs as, and which account a viewer's
// own calls run as, once people can have several accounts per integration.
// Everything here is inert unless MULTI_ACCOUNT_ENABLED is on.

/** Integrations whose connection a Space's tools use and that can hold several accounts. */
export function accountIntegrations(tools: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const name of tools) {
    const tool = registry.getTool(name);
    const integ = tool ? registry.getIntegration(tool.integration) : undefined;
    if (!tool || !integ || isInternalTool(tool)) continue;
    if (integ.auth.type === "none" || integ.auth.type === "cookie" || integ.multiAccount === false) continue;
    seen.add(tool.integration);
  }
  return [...seen];
}

export type PinResolution =
  | { ok: true; pins: DelegatePins }
  | { ok: false; integration: string; displayName: string; accounts: number };

/**
 * Pin the owner's account for each integration the Space uses: their only
 * account, or their default one. Two or more accounts and no default is
 * ambiguous, and enabling is refused until they pick one. An integration the
 * owner has no account for yet is left out (the owner-connected gate holds the
 * Space until they connect, and connecting then asks them to confirm again).
 */
export async function resolveOwnerPins(ownerId: string, tools: readonly string[]): Promise<PinResolution> {
  const pins: DelegatePins = {};
  for (const integration of accountIntegrations(tools)) {
    const rows = await listAccounts(ownerId, integration);
    if (rows.length === 0) continue;
    const pick = rows.find((r) => r.isDefault) ?? (rows.length === 1 ? rows[0] : undefined);
    if (!pick) {
      return {
        ok: false,
        integration,
        displayName: registry.getIntegration(integration)?.displayName ?? integration,
        accounts: rows.length,
      };
    }
    pins[integration] = { connectionId: pick.id, remoteId: pick.remoteId };
  }
  return { ok: true, pins };
}

/**
 * Is the pin still good? Not when an integration the owner has accounts for has
 * no pin, when the pinned connection is gone, or when its remote identity is
 * not the one that was pinned (a different workspace or login behind the same
 * row). A change of the owner's default never makes a pin bad: the pin does not
 * follow the default.
 */
export async function pinsValid(space: Space): Promise<boolean> {
  if (!config.MULTI_ACCOUNT_ENABLED || space.accessMode !== "owner") return true;
  // Paused by a reconnect that could not be verified: stays paused until the owner confirms.
  if (space.delegateState === "paused") return false;
  const pins = space.delegateAccounts ?? {};
  for (const integration of accountIntegrations(space.tools)) {
    const rows = await listAccounts(space.ownerId, integration);
    const pin = pins[integration];
    if (!pin) {
      if (rows.length > 0) return false;
      continue;
    }
    const row = rows.find((r) => r.id === pin.connectionId);
    if (!row) return false;
    // Pinned without a known identity and one has appeared since: the account
    // behind the pin was never verified as the one the owner chose.
    if (pin.remoteId === null ? row.remoteId !== null : row.remoteId !== pin.remoteId) return false;
  }
  return true;
}

/** The pinned connection for an integration, when the flag is on and the Space is delegated. */
export function pinnedConnection(space: Space, integration: string): number | undefined {
  if (!config.MULTI_ACCOUNT_ENABLED || space.accessMode !== "owner") return undefined;
  return space.delegateAccounts?.[integration]?.connectionId;
}

export type ViewerAccount =
  | { kind: "single" }
  | { kind: "default"; account: string; label: string | null }
  | { kind: "ambiguous" };

/**
 * Which of the viewer's own accounts their calls on `integration` run as. One
 * account (or none, or an integration that cannot hold several): nothing to
 * pick. Two or more: their default; none chosen means the call is held.
 */
export async function viewerAccountFor(userId: string, integration: string): Promise<ViewerAccount> {
  if (!config.MULTI_ACCOUNT_ENABLED) return { kind: "single" };
  const integ = registry.getIntegration(integration);
  if (!integ || integ.auth.type === "none" || integ.auth.type === "cookie" || integ.multiAccount === false) return { kind: "single" };
  const rows = await listAccounts(userId, integration);
  if (rows.length < 2) return { kind: "single" };
  const def = rows.find((r) => r.isDefault);
  return def ? { kind: "default", account: def.account, label: def.label } : { kind: "ambiguous" };
}

export interface RunsAs {
  integration: string;
  integrationName: string;
  /** null: a delegated Space whose owner never named the account; the portal says "the owner's <Integration> account". */
  label: string | null;
}

/**
 * "Runs as <label>" for the consent screen and the Ask-first prompt. Only for
 * integrations where the person (viewer mode) or the owner (delegated) has two
 * or more accounts: a single account looks like it always did. The label is the
 * account's display text, never the remote id or login behind it. `ownerView`:
 * the owner looking at their own pins sees the label as stored; everyone else
 * only a label the owner typed.
 */
export async function runsAsFor(space: Space, viewerId: string, only?: string, ownerView = false): Promise<RunsAs[]> {
  if (!config.MULTI_ACCOUNT_ENABLED) return [];
  const delegated = space.accessMode === "owner" && viewerId !== space.ownerId;
  const out: RunsAs[] = [];
  for (const integration of accountIntegrations(space.tools)) {
    if (only !== undefined && integration !== only) continue;
    const name = registry.getIntegration(integration)?.displayName ?? integration;
    if (delegated) {
      const pin = space.delegateAccounts?.[integration];
      if (!pin) continue;
      const rows = await listAccounts(space.ownerId, integration);
      const row = rows.find((r) => r.id === pin.connectionId);
      if (rows.length < 2 || !row) continue;
      // Shown to viewers: only a label the owner typed. A provider-derived one
      // can be an email or a login, which is the owner's identity, not theirs to share.
      out.push({ integration, integrationName: name, label: ownerView ? (row.label ?? null) : row.labelCustom && row.label ? row.label : null });
    } else {
      const v = await viewerAccountFor(viewerId, integration);
      if (v.kind === "default") out.push({ integration, integrationName: name, label: v.label ?? v.account });
    }
  }
  return out;
}

// ---- pausing and backfill ---------------------------------------------------

/** Backfill write: only a Space that was never pinned (state null) and whose pins are still as read. */
async function writeBackfillPins(space: Space, read: string | null, next: DelegatePins): Promise<boolean> {
  const { changes } = await db.run(
    `UPDATE spaces SET delegate_accounts = ?, delegate_accounts_state = 'pinned'
      WHERE name = ? AND access_mode = 'owner' AND delegate_accounts_state IS NULL AND COALESCE(delegate_accounts, '') = ?`,
    [encodePins(next), space.name, read ?? ""]
  );
  return changes === 1;
}

async function rawPins(name: string): Promise<string | null> {
  const row = await db.get<{ delegate_accounts: string | null }>("SELECT delegate_accounts FROM spaces WHERE name = ?", [name]);
  return row?.delegate_accounts ?? null;
}

/**
 * Pause every delegated Space pinned to this connection. The pause is a durable
 * marker (`delegate_accounts_state = 'paused'`), not a missing pin, so a restart
 * and the startup backfill never undo it; only the owner's confirm in the portal
 * re-pins and clears it. Used when a reconnect came back as a different account,
 * or could not be verified, or a credential was replaced in place: the
 * credential behind the pin may no longer be the one the owner approved.
 * Returns the names paused. Each pause is audited as the owner.
 */
export async function pauseSpacesPinnedTo(
  ownerId: string,
  integration: string,
  connectionId: number,
  reason: string
): Promise<string[]> {
  if (!config.MULTI_ACCOUNT_ENABLED) return [];
  const rows = await db.all<{ name: string }>(
    "SELECT name FROM spaces WHERE owner_id = ? AND access_mode = 'owner' AND COALESCE(delegate_accounts_state, '') <> 'paused' AND delegate_accounts LIKE ?",
    [ownerId, `%"connectionId":${Math.trunc(connectionId)},%`]
  );
  const paused: string[] = [];
  for (const { name } of rows) {
    const space = await getSpace(name);
    if (!space || space.accessMode !== "owner" || space.delegateAccounts?.[integration]?.connectionId !== connectionId) continue;
    const { changes } = await db.run(
      "UPDATE spaces SET delegate_accounts_state = 'paused' WHERE name = ? AND access_mode = 'owner' AND COALESCE(delegate_accounts_state, '') <> 'paused'",
      [name]
    );
    if (changes === 1) {
      paused.push(name);
      await recordDelegationChange(space, ownerId, "off", `paused: ${reason}`);
    }
  }
  return paused;
}

let wired = false;
/** Hook the account-change signals from the connect flow to the pause above. Idempotent. */
export function wireAccountPauses(): void {
  if (wired) return;
  wired = true;
  setAccountTenantMismatchHandler(async (e) => {
    await pauseSpacesPinnedTo(e.userId, e.integration, e.connectionId, "a reconnect came back as a different account");
  });
}

/**
 * Startup: pin every delegated Space that has no pin yet to the owner's current
 * default (or only) account, per integration. Delegation that predates multiple
 * accounts therefore keeps running exactly as it did. Idempotent (an existing
 * pin is never touched); does nothing with the flag off. An integration whose
 * owner has two or more accounts and no default is left unpinned, which pauses
 * the Space until the owner chooses.
 */
export async function backfillDelegationPins(): Promise<{ spaces: number; pinned: number }> {
  if (!config.MULTI_ACCOUNT_ENABLED) return { spaces: 0, pinned: 0 };
  // Only Spaces that were never pinned: a paused or already pinned one is left alone.
  const rows = await db.all<{ name: string }>("SELECT name FROM spaces WHERE access_mode = 'owner' AND delegate_accounts_state IS NULL");
  let spaces = 0;
  let pinned = 0;
  for (const { name } of rows) {
    const space = await getSpace(name);
    if (!space || space.accessMode !== "owner") continue;
    const have = space.delegateAccounts ?? {};
    const add: DelegatePins = {};
    for (const integration of accountIntegrations(space.tools)) {
      if (have[integration]) continue;
      const accounts = await listAccounts(space.ownerId, integration);
      const id = accounts.length === 0 ? null : await resolveConnectionId(space.ownerId, integration);
      const row = accounts.find((a) => a.id === id);
      if (row) add[integration] = { connectionId: row.id, remoteId: row.remoteId };
    }
    if (Object.keys(add).length === 0) continue;
    const read = await rawPins(name);
    if (await writeBackfillPins(space, read, { ...have, ...add })) {
      spaces++;
      pinned += Object.keys(add).length;
    }
  }
  if (spaces > 0) console.log(`[spaces] delegation pins backfilled: ${pinned} pin(s) on ${spaces} Space(s)`);
  return { spaces, pinned };
}
