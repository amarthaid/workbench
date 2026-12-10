import { db } from "../db";
import { auditLogger } from "../audit/logger";
import { isAdminEmail } from "../auth/admin";
import { clearApiKey } from "../auth/users";
import { effectiveStatus, setUserStatus, type UserStatus } from "../auth/user-status";
import { ACCOUNT_ACTIVATE } from "../approvals/kinds";
import { closeOpenForSubject, pendingRequestFor } from "../approvals/store";
import { notify } from "../notifications";
import { countDelegatedSpaces } from "../spaces/store";
import type { AdminActor } from "../api/admin-scope";

export interface AdminUserRow {
  id: string;
  email: string | null;
  created_at: number;
  /** "pending" waits for an admin; "disabled" is the permanent no (an admin turned it off). */
  status: UserStatus;
  disabled_at: number | null;
  has_api_key: boolean;
  connection_count: number;
  custom_app_count: number;
  last_activity: number | null;
}

export type UserActionResult =
  | { ok: true }
  | { ok: false; status: 400 | 404; error: "user_not_found" | "cannot_disable_self" | "cannot_disable_admin" };

// Explicit columns, never SELECT *: api_key_hash, api_key_sha and api_key_enc
// live on this table and must not reach a response. One select and one mapper
// serve both the list and the per-user page, so the two cannot drift.
const USER_ROW_SELECT = `SELECT u.id, u.email, u.created_at, u.disabled_at, u.status,
            CASE WHEN u.api_key_hash IS NOT NULL THEN 1 ELSE 0 END AS has_api_key,
            (SELECT COUNT(DISTINCT c.integration) FROM connections c WHERE c.user_id = u.id) AS connection_count,
            (SELECT COUNT(*) FROM custom_apps a WHERE a.user_id = u.id) AS custom_app_count,
            (SELECT MAX(l.created_at) FROM audit_log l WHERE l.user_id = u.id) AS last_activity
       FROM users u`;

function mapUserRow(r: Record<string, unknown>): AdminUserRow {
  const orNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    id: String(r.id),
    email: (r.email as string | null) ?? null,
    created_at: Number(r.created_at),
    status: effectiveStatus({ status: (r.status as string | null) ?? null, disabled_at: orNull(r.disabled_at) }),
    disabled_at: orNull(r.disabled_at),
    has_api_key: Number(r.has_api_key) === 1,
    connection_count: Number(r.connection_count),
    custom_app_count: Number(r.custom_app_count),
    last_activity: orNull(r.last_activity),
  };
}

// Pending users sort after everyone else, so a burst of sign-ups cannot push
// the established users off the list (the approvals queue is where they are
// worked). `status` narrows the list: "pending", "active" or "disabled".
export async function listUsers(
  limit = 500,
  status?: UserStatus
): Promise<{ users: AdminUserRow[]; total: number }> {
  const filter =
    status === "pending"
      ? "WHERE u.status = 'pending'"
      : status === "disabled"
        ? "WHERE u.status <> 'pending' AND (u.status <> 'active' OR u.disabled_at IS NOT NULL)"
        : status === "active"
          ? "WHERE u.status = 'active' AND u.disabled_at IS NULL"
          : "";
  const rows = await db.all<Record<string, unknown>>(
    `${USER_ROW_SELECT}
      ${filter}
      ORDER BY CASE WHEN u.status = 'pending' THEN 1 ELSE 0 END, u.created_at DESC, u.id DESC
      LIMIT ?`,
    [limit]
  );
  const count = await db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM users");
  return { users: rows.map(mapUserRow), total: Number(count?.n ?? 0) };
}

export interface AdminUserDetail extends AdminUserRow {
  spaces_owned: number;
  /** Spaces whose stored access_mode is 'owner' (suspended ones included). */
  delegated_spaces: number;
  /** Which sign-in the account is linked to. The subject id itself is never returned. */
  provider: "google" | "keycloak" | null;
  /** Epoch ms of the last identity sync, as stored. */
  identity_synced_at: number | null;
}

/** One user: the same fields as a list row plus the page header facts. Null when there is no such user. */
export async function getUserDetail(id: string): Promise<AdminUserDetail | null> {
  const row = await db.get<Record<string, unknown>>(`${USER_ROW_SELECT} WHERE u.id = ?`, [id]);
  if (!row) return null;
  const extra = await db.get<Record<string, unknown>>(
    `SELECT CASE WHEN keycloak_sub IS NOT NULL THEN 1 ELSE 0 END AS has_keycloak,
            CASE WHEN google_sub IS NOT NULL THEN 1 ELSE 0 END AS has_google,
            identity_synced_at
       FROM users WHERE id = ?`,
    [id]
  );
  const owned = await db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM spaces WHERE owner_id = ?", [id]);
  const synced = extra?.identity_synced_at;
  return {
    ...mapUserRow(row),
    spaces_owned: Number(owned?.n ?? 0),
    delegated_spaces: await countDelegatedSpaces(id),
    provider: Number(extra?.has_keycloak) === 1 ? "keycloak" : Number(extra?.has_google) === 1 ? "google" : null,
    identity_synced_at: synced === null || synced === undefined ? null : Number(synced),
  };
}

export async function userExists(id: string): Promise<boolean> {
  return (await db.get<{ id: string }>("SELECT id FROM users WHERE id = ?", [id])) !== undefined;
}

type Target = { id: string; email: string | null };

async function findUser(id: string): Promise<Target | undefined> {
  return db.get<Target>("SELECT id, email FROM users WHERE id = ?", [id]);
}

async function audit(
  actor: AdminActor,
  action: "ADMIN_USER_DISABLE" | "ADMIN_USER_ENABLE" | "ADMIN_KEY_REVOKE",
  verb: string,
  target: Target
): Promise<void> {
  await auditLogger.log({
    user_id: actor.userId,
    action,
    tool: `admin.user.${verb} → ${target.email ?? target.id}`,
    success: true,
  });
}

const NOT_FOUND: UserActionResult = { ok: false, status: 404, error: "user_not_found" };

export async function disableUser(actor: AdminActor, id: string): Promise<UserActionResult> {
  const target = await findUser(id);
  if (!target) return NOT_FOUND;
  // You cannot lock yourself out, and admins are managed by ADMIN_EMAILS, not here.
  if (target.id === actor.userId) return { ok: false, status: 400, error: "cannot_disable_self" };
  if (isAdminEmail(target.email)) return { ok: false, status: 400, error: "cannot_disable_admin" };

  await db.transaction(async (tx) => {
    await setUserStatus(target.id, "disabled", {}, tx);
    // Disabling a pending user is the permanent no: its open request closes.
    await closeOpenForSubject(tx, ACCOUNT_ACTIVATE, target.id, "cancelled", actor.userId, "disabled");
  });
  // A refresh token the user already holds must not mint fresh access tokens.
  await db.run("DELETE FROM oauth_refresh_tokens WHERE user_id = ?", [target.id]);
  await audit(actor, "ADMIN_USER_DISABLE", "disable", target);
  return { ok: true };
}

export async function enableUser(actor: AdminActor, id: string): Promise<UserActionResult> {
  const target = await findUser(id);
  if (!target) return NOT_FOUND;
  // Enabling a pending user is an approval: the open request closes as approved
  // by this admin, in the same transaction as the status change.
  // Typed loosely: TS does not see the assignment inside the callback.
  let approvedId = null as string | null;
  await db.transaction(async (tx) => {
    await setUserStatus(target.id, "active", {}, tx);
    const open = await pendingRequestFor(ACCOUNT_ACTIVATE, target.id, target.id, tx);
    const closed = await closeOpenForSubject(tx, ACCOUNT_ACTIVATE, target.id, "approved", actor.userId, null);
    if (closed > 0 && open) approvedId = open.id;
  });
  // After the commit, and only when a request was really approved here: the
  // same ping an approval from the Approvals queue sends.
  if (approvedId) {
    notify({
      type: "approval.decided",
      requestId: approvedId,
      kind: ACCOUNT_ACTIVATE,
      subject: target.id,
      requesterId: target.id,
      actorId: actor.userId,
      outcome: "approved",
    });
  }
  await audit(actor, "ADMIN_USER_ENABLE", "enable", target);
  return { ok: true };
}

export async function revokeUserKey(actor: AdminActor, id: string): Promise<UserActionResult> {
  const target = await findUser(id);
  if (!target) return NOT_FOUND;
  await clearApiKey(target.id);
  await audit(actor, "ADMIN_KEY_REVOKE", "revoke-key", target);
  return { ok: true };
}
