import { config } from "../config";
import { db } from "../db";
import { listAttributeDefs } from "./attributes";
import { readStoredIdentity } from "./store";

// The viewer identity a Space action sees (space actions design, section 1).
// Built on the server per call, never sent to the page.

export interface ViewerIdentity {
  id: string;
  /** Verified sign-in email: trimmed, lowercased, NFC. Null when the user row has none. */
  email: string | null;
  domain: string | null;
  /** "idp:<name>" | "wb:<name>", sorted. */
  groups: string[];
  /** Declared keys only. When both sources set a key, the admin value wins. */
  attrs: Record<string, string | string[]>;
  /** users.identity_synced_at (epoch ms), null when never synced. */
  syncedAt: number | null;
}

export function normaliseEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().normalize("NFC").toLowerCase();
  return e || null;
}

export async function buildViewerIdentity(userId: string): Promise<ViewerIdentity | null> {
  const user = await db.get<{ id: string; email: string | null }>("SELECT id, email FROM users WHERE id = ?", [userId]);
  if (!user) return null;
  const [stored, defs] = await Promise.all([readStoredIdentity(userId), listAttributeDefs()]);
  const email = normaliseEmail(user.email);
  const at = email ? email.lastIndexOf("@") : -1;
  const domain = email && at >= 0 && at < email.length - 1 ? email.slice(at + 1) : null;

  const groups = [...new Set(stored.groups.map((g) => `${g.source === "idp" ? "idp" : "wb"}:${g.name}`))].sort();

  const declared = new Map(defs.map((d) => [d.key, d]));
  const attrs: Record<string, string | string[]> = {};
  // Provider rows first, admin rows second, so the admin value wins.
  for (const source of ["idp", "admin"] as const) {
    for (const a of stored.attributes) {
      if (a.source !== source) continue;
      const def = declared.get(a.key);
      if (!def) continue;
      // A value whose shape no longer matches the declared type is dropped.
      if (def.type === "string" ? typeof a.value !== "string" : !Array.isArray(a.value)) continue;
      attrs[a.key] = a.value;
    }
  }
  return { id: user.id, email, domain, groups, attrs, syncedAt: stored.syncedAt };
}

/**
 * True when provider-sourced identity is older than IDENTITY_MAX_AGE_HOURS.
 * 0 turns the check off. A viewer who was never synced (no provider sign-in)
 * is never stale: only admin values exist and those are read on every call.
 */
export function identityStale(v: ViewerIdentity, now: number = Date.now()): boolean {
  const hours = config.IDENTITY_MAX_AGE_HOURS ?? 24;
  if (!(hours > 0)) return false;
  if (v.syncedAt === null) return false;
  return now - v.syncedAt > hours * 3600 * 1000;
}
