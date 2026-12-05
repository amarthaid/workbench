import { db } from "../db";

// Per-user groups and attribute values (space actions design, section 1).
// Every row carries its source: 'idp' (written at sign-in) or 'admin'
// (written in the portal). The two never merge in storage.

export type IdentitySource = "idp" | "admin";

export interface StoredGroup {
  name: string;
  source: IdentitySource;
}

export interface StoredAttribute {
  key: string;
  value: string | string[];
  source: IdentitySource;
}

export interface StoredIdentity {
  groups: StoredGroup[];
  attributes: StoredAttribute[];
  syncedAt: number | null;
}

function parseValue(raw: string): string | string[] | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  } catch {
    // fall through
  }
  return null;
}

/** Every stored group and attribute row for a user, plus the last sync time. */
export async function readStoredIdentity(userId: string): Promise<StoredIdentity> {
  const groups = await db.all<{ group_name: string; source: string }>(
    "SELECT group_name, source FROM user_groups WHERE user_id = ? ORDER BY group_name, source",
    [userId]
  );
  const attrs = await db.all<{ key: string; value: string; source: string }>(
    "SELECT key, value, source FROM user_attributes WHERE user_id = ? ORDER BY key, source",
    [userId]
  );
  const u = await db.get<{ identity_synced_at: number | string | null }>(
    "SELECT identity_synced_at FROM users WHERE id = ?",
    [userId]
  );
  const attributes: StoredAttribute[] = [];
  for (const r of attrs) {
    const value = parseValue(r.value);
    if (value === null) continue;
    attributes.push({ key: r.key, value, source: r.source === "idp" ? "idp" : "admin" });
  }
  return {
    groups: groups.map((g) => ({ name: g.group_name, source: g.source === "idp" ? "idp" : "admin" })),
    attributes,
    syncedAt: u?.identity_synced_at === null || u?.identity_synced_at === undefined ? null : Number(u.identity_synced_at),
  };
}

/** Replace the user's admin-sourced rows in one transaction. Provider rows are untouched. */
export async function replaceAdminIdentity(
  userId: string,
  groups: string[],
  attributes: Record<string, string | string[]>
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run("DELETE FROM user_groups WHERE user_id = ? AND source = 'admin'", [userId]);
    await tx.run("DELETE FROM user_attributes WHERE user_id = ? AND source = 'admin'", [userId]);
    for (const g of groups) {
      await tx.run("INSERT INTO user_groups (user_id, group_name, source) VALUES (?, ?, 'admin')", [userId, g]);
    }
    for (const [key, value] of Object.entries(attributes)) {
      await tx.run("INSERT INTO user_attributes (user_id, key, value, source) VALUES (?, ?, ?, 'admin')", [
        userId,
        key,
        JSON.stringify(value),
      ]);
    }
  });
}

/**
 * Replace the user's provider-sourced rows and stamp the sync time, in one
 * transaction. An empty input removes every provider row. Admin rows are untouched.
 */
export async function replaceIdpIdentity(
  userId: string,
  groups: string[],
  attributes: Record<string, string | string[]>,
  now: number
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run("DELETE FROM user_groups WHERE user_id = ? AND source = 'idp'", [userId]);
    await tx.run("DELETE FROM user_attributes WHERE user_id = ? AND source = 'idp'", [userId]);
    for (const g of groups) {
      await tx.run("INSERT INTO user_groups (user_id, group_name, source) VALUES (?, ?, 'idp')", [userId, g]);
    }
    for (const [key, value] of Object.entries(attributes)) {
      await tx.run("INSERT INTO user_attributes (user_id, key, value, source) VALUES (?, ?, ?, 'idp')", [
        userId,
        key,
        JSON.stringify(value),
      ]);
    }
    await tx.run("UPDATE users SET identity_synced_at = ? WHERE id = ?", [now, userId]);
  });
}
