import { db } from "../db";
import type { SqlParam } from "../db-adapter";
import { config } from "../config";
import { encrypt, decrypt } from "./encryption";

export interface TokenData {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes: string;
  config?: string;
}

/**
 * Which connection of an integration to act on. Omitted means the default one.
 * `account` is only honoured while MULTI_ACCOUNT_ENABLED is on; with it off an
 * integration has one row and the alias is meaningless. `connectionId` always
 * wins (it is the immutable key everything internal should hold).
 */
export interface AccountSel {
  account?: string;
  connectionId?: number;
}

/** What a write may record about the remote identity of an account. */
export interface AccountWrite extends AccountSel {
  remoteId?: string | null;
  label?: string | null;
}

export interface AccountInfo {
  id: number;
  account: string;
  label: string | null;
  /** The person named it (portal). False: the label is what the provider reported, so it may be an email or login. */
  labelCustom: boolean;
  remoteId: string | null;
  isDefault: boolean;
  /** True when the row holds credentials (a token or cookies). */
  connected: boolean;
  expiresAt: number | null;
  scopes: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

const multiAccountOn = (): boolean => config.MULTI_ACCOUNT_ENABLED;

/**
 * Pick the row a selector names, deterministically.
 *
 * - connectionId: that row (still scoped to the user and integration).
 * - account (flag on): the row with that alias.
 * - neither: the default row. When no row is flagged default, the only row if
 *   there is exactly one; otherwise null, never an arbitrary pick, so a person
 *   with several accounts and no default is asked to choose instead of guessed.
 */
export async function resolveConnectionId(
  userId: string,
  integration: string,
  sel?: AccountSel
): Promise<number | null> {
  if (sel?.connectionId !== undefined) {
    const row = await db.get<{ id: number }>(
      "SELECT id FROM connections WHERE id = ? AND user_id = ? AND integration = ?",
      [sel.connectionId, userId, integration]
    );
    return row?.id ?? null;
  }
  if (sel?.account !== undefined && multiAccountOn()) {
    const row = await db.get<{ id: number }>(
      "SELECT id FROM connections WHERE user_id = ? AND integration = ? AND account = ?",
      [userId, integration, sel.account]
    );
    return row?.id ?? null;
  }
  const rows = await db.all<{ id: number; is_default: number | boolean }>(
    "SELECT id, is_default FROM connections WHERE user_id = ? AND integration = ? ORDER BY is_default DESC, id ASC LIMIT 2",
    [userId, integration]
  );
  if (rows.length === 0) return null;
  if (rows[0].is_default === true || rows[0].is_default === 1) return rows[0].id;
  // No default. With the flag on and several accounts that means "ask" (null).
  // With it off (including after it was turned back off) there is nothing to ask
  // with: use the oldest row rather than answering "not connected".
  return rows.length === 1 || !multiAccountOn() ? rows[0].id : null;
}

const MAX_WRITE_ATTEMPTS = 4;

/**
 * Update the selected row, or insert one, without relying on which unique key
 * the table has. It works the same before the key swap (UNIQUE(user_id,
 * integration)) and after it (UNIQUE(user_id, integration, account)):
 *
 *   1. find the target row (by id, remote identity, alias, or the default);
 *   2. UPDATE it by id; done if a row changed;
 *   3. otherwise INSERT ... ON CONFLICT DO NOTHING (no conflict target, so any
 *      unique violation is swallowed rather than thrown);
 *   4. if the insert lost a race, loop: the winner's row now exists to update.
 *
 * The new row is the default only when the person has no other row for the
 * integration, decided inside the INSERT so two racing first connects cannot
 * both claim it (the partial unique index turns the loser into a plain retry).
 *
 * `set` holds the columns to write; `keep` names columns where a NULL write
 * keeps the stored value (COALESCE), such as `config`.
 */
export async function upsertConnection(
  userId: string,
  integration: string,
  set: Record<string, SqlParam>,
  write: AccountWrite = {},
  keep: string[] = []
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const fields: Record<string, SqlParam> = { ...set };
  if (write.remoteId !== undefined) fields.remote_id = write.remoteId;
  if (write.label !== undefined) fields.label = write.label;
  const cols = Object.keys(fields);
  const setSql = cols
    .map((c) => (keep.includes(c) ? `${c} = COALESCE(?, ${c})` : `${c} = ?`))
    .concat("updated_at = ?")
    .join(", ");
  const multi = multiAccountOn();
  const alias = multi ? (write.account ?? undefined) : undefined;

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    let id: number | null = null;
    if (write.connectionId !== undefined) {
      id = await resolveConnectionId(userId, integration, { connectionId: write.connectionId });
      if (id === null) throw new Error(`Connection ${write.connectionId} not found`);
    } else {
      if (multi && write.remoteId) {
        const byRemote = await db.get<{ id: number }>(
          "SELECT id FROM connections WHERE user_id = ? AND integration = ? AND remote_id = ?",
          [userId, integration, write.remoteId]
        );
        id = byRemote?.id ?? null;
      }
      if (id === null && alias !== undefined) {
        id = await resolveConnectionId(userId, integration, { account: alias });
      }
      if (id === null && alias === undefined) {
        id = await resolveConnectionId(userId, integration);
        if (id === null) {
          // No default to follow (or no row at all): fall back to the alias a
          // first connect uses, so a reconnect lands on it instead of colliding.
          const legacy = await db.get<{ id: number }>(
            "SELECT id FROM connections WHERE user_id = ? AND integration = ? AND account = 'default'",
            [userId, integration]
          );
          id = legacy?.id ?? null;
        }
      }
    }

    if (id !== null) {
      // A label the person typed is theirs: a provider label never replaces it.
      let useCols = cols;
      let useSet = setSql;
      if (cols.includes("label")) {
        const cur = await db.get<{ label_custom: number | boolean }>("SELECT label_custom FROM connections WHERE id = ?", [id]);
        if (cur && (cur.label_custom === true || cur.label_custom === 1)) {
          useCols = cols.filter((c) => c !== "label");
          useSet = useCols
            .map((c) => (keep.includes(c) ? `${c} = COALESCE(?, ${c})` : `${c} = ?`))
            .concat("updated_at = ?")
            .join(", ");
        }
      }
      const { changes } = await db.run(`UPDATE connections SET ${useSet} WHERE id = ?`, [
        ...useCols.map((c) => fields[c]),
        now,
        id,
      ]);
      if (changes > 0) return id;
      continue; // deleted between the lookup and the update: look again
    }

    const insertCols = ["user_id", "integration", "account", "is_default", ...cols];
    const { changes } = await db.run(
      `INSERT INTO connections (${insertCols.join(", ")})
       SELECT ?, ?, ?, NOT EXISTS (SELECT 1 FROM connections WHERE user_id = ? AND integration = ?)${", ?".repeat(cols.length)}
       ON CONFLICT DO NOTHING`,
      [userId, integration, alias ?? "default", userId, integration, ...cols.map((c) => fields[c])]
    );
    if (changes > 0) {
      const created = await resolveCreated(userId, integration, alias ?? "default");
      if (created !== null) return created;
    }
    // Lost a race (or the row vanished): loop and update what is there now.
  }
  throw new Error(`Could not store connection for ${integration}`);
}

async function resolveCreated(userId: string, integration: string, account: string): Promise<number | null> {
  const row = await db.get<{ id: number }>(
    "SELECT id FROM connections WHERE user_id = ? AND integration = ? AND account = ?",
    [userId, integration, account]
  );
  return row?.id ?? null;
}

export async function storeToken(
  userId: string,
  integration: string,
  data: TokenData,
  sel?: AccountWrite
): Promise<number> {
  // `keep`: a refresh re-stores without a config, and a token rotation must not
  // wipe the chosen instance origin.
  return upsertConnection(
    userId,
    integration,
    {
      access_token: encrypt(data.accessToken),
      refresh_token: data.refreshToken ? encrypt(data.refreshToken) : null,
      expires_at: data.expiresAt ?? null,
      scopes: data.scopes,
      config: data.config ?? null,
    },
    sel,
    ["config"]
  );
}

/** A short lowercase alias from display text: letters, digits and dashes, at most 32 characters. */
export function aliasFromLabel(label: string | null | undefined): string {
  const slug = (label ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return slug || "account";
}

/**
 * Add an account: always a new row unless the provider identity (`remoteId`) is
 * already connected for this person, in which case that row is refreshed and
 * `existing` is true. The first account of an integration takes the alias
 * 'default'; later ones get an alias from their label, made unique by a numeric
 * suffix. Race-safe on both backends: an insert that loses (alias taken, remote
 * identity taken, default taken) inserts nothing, and the loop looks again.
 */
export async function addAccount(
  userId: string,
  integration: string,
  data: TokenData,
  opts: { remoteId?: string | null; label?: string | null } = {}
): Promise<{ id: number; account: string; existing: boolean }> {
  const set: Record<string, SqlParam> = {
    access_token: encrypt(data.accessToken),
    refresh_token: data.refreshToken ? encrypt(data.refreshToken) : null,
    expires_at: data.expiresAt ?? null,
    scopes: data.scopes,
    config: data.config ?? null,
  };
  if (opts.remoteId) set.remote_id = opts.remoteId;
  if (opts.label !== undefined) set.label = opts.label;

  const refreshExisting = async (): Promise<{ id: number; account: string; existing: boolean } | null> => {
    if (!opts.remoteId) return null;
    const row = await db.get<{ id: number; account: string }>(
      "SELECT id, account FROM connections WHERE user_id = ? AND integration = ? AND remote_id = ?",
      [userId, integration, opts.remoteId]
    );
    if (!row) return null;
    await storeToken(userId, integration, data, { connectionId: row.id, label: opts.label });
    return { id: row.id, account: row.account, existing: true };
  };

  const hit = await refreshExisting();
  if (hit) return hit;

  return insertAccountRow(userId, integration, set, opts.label, refreshExisting);
}

/**
 * Insert a new account row with `set` as its columns. The first account of an
 * integration takes the alias 'default' (and becomes the default); later ones
 * get an alias from `label`, made unique by a numeric suffix. `onLost` runs
 * after an insert that lost a race and may return the row that won it.
 */
export async function insertAccountRow(
  userId: string,
  integration: string,
  set: Record<string, SqlParam>,
  label: string | null | undefined,
  onLost?: () => Promise<{ id: number; account: string; existing: boolean } | null>
): Promise<{ id: number; account: string; existing: boolean }> {
  const cols = Object.keys(set);
  const base = aliasFromLabel(label);
  for (let n = 0; n < 50; n++) {
    const first = !(await db.get("SELECT 1 AS one FROM connections WHERE user_id = ? AND integration = ?", [userId, integration]));
    const alias = first && n === 0 ? "default" : n === 0 ? base : `${base}-${n + 1}`;
    const { changes } = await db.run(
      `INSERT INTO connections (user_id, integration, account, is_default, ${cols.join(", ")})
       SELECT ?, ?, ?, NOT EXISTS (SELECT 1 FROM connections WHERE user_id = ? AND integration = ?)${", ?".repeat(cols.length)}
       ON CONFLICT DO NOTHING`,
      [userId, integration, alias, userId, integration, ...cols.map((c) => set[c])]
    );
    if (changes > 0) {
      const row = await db.get<{ id: number }>(
        "SELECT id FROM connections WHERE user_id = ? AND integration = ? AND account = ?",
        [userId, integration, alias]
      );
      if (row) return { id: row.id, account: alias, existing: false };
    }
    // Lost: the same identity may have just been added by a racing request.
    const raced = onLost ? await onLost() : null;
    if (raced) return raced;
  }
  throw new Error(`Could not add an account for ${integration}`);
}

/**
 * Write a refreshed token back to one known row. Never an upsert: a disconnect
 * that lands while the refresh is in flight must leave the row deleted. Returns
 * false when the row is gone.
 */
export async function updateTokenById(connectionId: number, data: TokenData): Promise<boolean> {
  const { changes } = await db.run(
    `UPDATE connections SET access_token = ?, refresh_token = ?, expires_at = ?, scopes = ?,
            config = COALESCE(?, config), updated_at = ?
      WHERE id = ?`,
    [
      encrypt(data.accessToken),
      data.refreshToken ? encrypt(data.refreshToken) : null,
      data.expiresAt ?? null,
      data.scopes,
      data.config ?? null,
      Math.floor(Date.now() / 1000),
      connectionId,
    ]
  );
  return changes > 0;
}

export async function getConnectionConfig(
  userId: string,
  integration: string,
  sel?: AccountSel
): Promise<string | null> {
  const id = await resolveConnectionId(userId, integration, sel);
  if (id === null) return null;
  const row = await db.get<{ config: string | null }>("SELECT config FROM connections WHERE id = ?", [id]);
  return row?.config ?? null;
}

interface TokenRow {
  id: number;
  access_token: Buffer;
  refresh_token: Buffer | null;
  expires_at: number | null;
  scopes: string;
  config: string | null;
}

export async function getToken(userId: string, integration: string, sel?: AccountSel): Promise<TokenData | null> {
  return (await getTokenWithId(userId, integration, sel))?.data ?? null;
}

/** Like getToken, but also says which connection row answered. */
export async function getTokenWithId(
  userId: string,
  integration: string,
  sel?: AccountSel
): Promise<{ id: number; data: TokenData } | null> {
  const id = await resolveConnectionId(userId, integration, sel);
  if (id === null) return null;
  const row = await db.get<TokenRow>(
    "SELECT id, access_token, refresh_token, expires_at, scopes, config FROM connections WHERE id = ?",
    [id]
  );
  if (!row) return null;
  return {
    id: row.id,
    data: {
      accessToken: decrypt(row.access_token),
      refreshToken: row.refresh_token ? decrypt(row.refresh_token) : undefined,
      expiresAt: row.expires_at ?? undefined,
      scopes: row.scopes,
      config: row.config ?? undefined,
    },
  };
}

interface AccountRow {
  id: number;
  account: string;
  label: string | null;
  label_custom: number | boolean;
  remote_id: string | null;
  is_default: number | boolean;
  access_token: unknown;
  cookies: unknown;
  expires_at: number | null;
  scopes: string | null;
  created_at: number | null;
  updated_at: number | null;
}

/** Every account of an integration, default first. No secrets leave this function. */
export async function listAccounts(userId: string, integration: string): Promise<AccountInfo[]> {
  const rows = await db.all<AccountRow>(
    `SELECT id, account, label, label_custom, remote_id, is_default, access_token, cookies, expires_at, scopes, created_at, updated_at
       FROM connections WHERE user_id = ? AND integration = ?
      ORDER BY is_default DESC, id ASC`,
    [userId, integration]
  );
  return rows.map((r) => ({
    id: r.id,
    account: r.account,
    label: r.label,
    labelCustom: r.label_custom === true || r.label_custom === 1,
    remoteId: r.remote_id,
    isDefault: r.is_default === true || r.is_default === 1,
    connected: r.access_token != null || r.cookies != null,
    expiresAt: r.expires_at,
    scopes: r.scopes,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/** The default account, or null when there is none (or several and none chosen). */
export async function getDefaultConnection(userId: string, integration: string): Promise<AccountInfo | null> {
  const id = await resolveConnectionId(userId, integration);
  if (id === null) return null;
  return (await listAccounts(userId, integration)).find((a) => a.id === id) ?? null;
}

/** Make one account the default, keeping exactly one. Returns false if it is not this person's. */
export async function setDefaultAccount(userId: string, integration: string, connectionId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const target = await tx.get<{ id: number }>(
      "SELECT id FROM connections WHERE id = ? AND user_id = ? AND integration = ?",
      [connectionId, userId, integration]
    );
    if (!target) return false;
    // Clear first: the partial unique index allows one default at a time.
    await tx.run("UPDATE connections SET is_default = ? WHERE user_id = ? AND integration = ? AND id <> ?", [
      false,
      userId,
      integration,
      connectionId,
    ]);
    await tx.run("UPDATE connections SET is_default = ? WHERE id = ?", [true, connectionId]);
    return true;
  });
}

export async function renameAccountLabel(
  userId: string,
  integration: string,
  connectionId: number,
  label: string | null
): Promise<boolean> {
  // Naming an account in the portal makes the label the person's own (and so
  // fit to show others); clearing it hands it back to the provider's.
  const { changes } = await db.run(
    "UPDATE connections SET label = ?, label_custom = ? WHERE id = ? AND user_id = ? AND integration = ?",
    [label, label !== null, connectionId, userId, integration]
  );
  return changes > 0;
}

/**
 * Disconnect. Flag off: the default row (else the oldest) goes, as before when
 * there was one. Flag on: just the selected account (the default when none is named; an
 * ambiguous no-default selection removes nothing). Removing the default promotes
 * the remaining account when exactly one is left; with two or more left there
 * is no default until the person picks one.
 */
export async function deleteToken(userId: string, integration: string, sel?: AccountSel): Promise<void> {
  if (!multiAccountOn() && sel?.connectionId === undefined) {
    // One row, as always. If more exist (the flag was turned back off), only the
    // default (else the oldest) goes: never every account at once.
    const id = await resolveConnectionId(userId, integration);
    if (id !== null) await db.run("DELETE FROM connections WHERE id = ?", [id]);
    return;
  }
  await db.transaction(async (tx) => {
    let target: { id: number; is_default: number | boolean } | undefined;
    if (sel?.connectionId !== undefined) {
      target = await tx.get(
        "SELECT id, is_default FROM connections WHERE id = ? AND user_id = ? AND integration = ?",
        [sel.connectionId, userId, integration]
      );
    } else if (sel?.account !== undefined) {
      target = await tx.get(
        "SELECT id, is_default FROM connections WHERE user_id = ? AND integration = ? AND account = ?",
        [userId, integration, sel.account]
      );
    } else {
      const rows = await tx.all<{ id: number; is_default: number | boolean }>(
        "SELECT id, is_default FROM connections WHERE user_id = ? AND integration = ? ORDER BY is_default DESC, id ASC LIMIT 2",
        [userId, integration]
      );
      const first = rows[0];
      if (first && (first.is_default === true || first.is_default === 1 || rows.length === 1)) target = first;
    }
    if (!target) return;
    await tx.run("DELETE FROM connections WHERE id = ?", [target.id]);
    if (target.is_default !== true && target.is_default !== 1) return;
    const left = await tx.all<{ id: number }>(
      "SELECT id FROM connections WHERE user_id = ? AND integration = ? ORDER BY id ASC LIMIT 2",
      [userId, integration]
    );
    if (left.length === 1) {
      await tx.run("UPDATE connections SET is_default = ? WHERE id = ?", [true, left[0].id]);
    }
  });
}

export async function hasConnection(userId: string, integration: string): Promise<boolean> {
  const row = await db.get<{ 1: number }>(
    "SELECT 1 FROM connections WHERE user_id = ? AND integration = ? AND (access_token IS NOT NULL OR cookies IS NOT NULL)",
    [userId, integration]
  );
  return !!row;
}
