import { db } from "../db";
import { auditLogger } from "../audit/logger";
import type { AdminActor } from "../api/admin-scope";
import {
  GROUP_LIST_MAX,
  attributeHasValues,
  checkAttributeValue,
  deleteAttributeDef,
  getAttributeDef,
  isValidGroupName,
  listAttributeDefs,
  parseDefInput,
  spacesReferencingAttribute,
  upsertAttributeDef,
  type AttributeDef,
  type DefInputError,
} from "../identity/attributes";
import { readStoredIdentity, replaceAdminIdentity, type IdentitySource } from "../identity/store";

// Admin handlers for viewer identity (space actions design, section 1). The
// admin gate (portal session, admin only) is applied by the route scope.

type Fail<S extends number, E extends string> = { ok: false; status: S; error: E; [k: string]: unknown };

export type AttributesResult = { ok: true; attributes: AttributeView[] };
export type AttributeView = {
  key: string;
  label: string;
  type: "string" | "string[]";
  allowed_values: string[] | null;
  idp_claim: string | null;
  created_by: string;
  created_at: number;
};

function view(d: AttributeDef): AttributeView {
  return {
    key: d.key,
    label: d.label,
    type: d.type,
    allowed_values: d.allowedValues,
    idp_claim: d.idpClaim,
    created_by: d.createdBy,
    created_at: d.createdAt,
  };
}

export async function listAttributes(): Promise<AttributesResult> {
  return { ok: true, attributes: (await listAttributeDefs()).map(view) };
}

export type PutAttributeResult =
  | { ok: true; attribute: AttributeView }
  | Fail<400, DefInputError>
  | Fail<409, "ATTRIBUTE_TYPE_LOCKED">;

export async function putAttribute(actor: AdminActor, key: string, body: unknown): Promise<PutAttributeResult> {
  const parsed = parseDefInput(key, body);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const existing = await getAttributeDef(key);
  // A value stored under one type would be misread under the other.
  if (existing && existing.type !== parsed.def.type && (await attributeHasValues(key))) {
    return { ok: false, status: 409, error: "ATTRIBUTE_TYPE_LOCKED" };
  }
  await upsertAttributeDef(key, parsed.def, actor.userId);
  await auditLogger.log({
    user_id: actor.userId,
    action: "ADMIN_IDENTITY_ATTR_SET",
    tool: `admin.identity.attribute.set → ${key}`,
    success: true,
  });
  const saved = await getAttributeDef(key);
  return { ok: true, attribute: view(saved!) };
}

export type DeleteAttributeResult =
  | { ok: true }
  | Fail<404, "attribute_not_found">
  | Fail<409, "ATTRIBUTE_IN_USE">;

export async function removeAttribute(actor: AdminActor, key: string): Promise<DeleteAttributeResult> {
  if (!(await getAttributeDef(key))) return { ok: false, status: 404, error: "attribute_not_found" };
  const spaces = await spacesReferencingAttribute(key);
  if (spaces.length) return { ok: false, status: 409, error: "ATTRIBUTE_IN_USE", spaces };
  await deleteAttributeDef(key);
  await auditLogger.log({
    user_id: actor.userId,
    action: "ADMIN_IDENTITY_ATTR_DELETE",
    tool: `admin.identity.attribute.delete → ${key}`,
    success: true,
  });
  return { ok: true };
}

export interface UserIdentityView {
  groups: { name: string; source: IdentitySource }[];
  attributes: { key: string; value: string | string[]; source: IdentitySource }[];
  definitions: AttributeView[];
  synced_at: number | null;
}

type Target = { id: string; email: string | null };
const NOT_FOUND: Fail<404, "user_not_found"> = { ok: false, status: 404, error: "user_not_found" };

async function findUser(id: string): Promise<Target | undefined> {
  return db.get<Target>("SELECT id, email FROM users WHERE id = ?", [id]);
}

export async function getUserIdentity(id: string): Promise<{ ok: true; view: UserIdentityView } | Fail<404, "user_not_found">> {
  const target = await findUser(id);
  if (!target) return NOT_FOUND;
  const [stored, defs] = await Promise.all([readStoredIdentity(target.id), listAttributeDefs()]);
  return {
    ok: true,
    view: {
      groups: stored.groups,
      attributes: stored.attributes,
      definitions: defs.map(view),
      synced_at: stored.syncedAt,
    },
  };
}

export type PutUserIdentityResult =
  | { ok: true }
  | Fail<404, "user_not_found">
  | Fail<400, "invalid_body" | "invalid_group" | "unknown_attribute" | "invalid_attribute_value">;

/** Replace the user's admin-sourced groups and attributes. Nothing is written unless every entry is valid. */
export async function putUserIdentity(actor: AdminActor, id: string, body: unknown): Promise<PutUserIdentityResult> {
  const target = await findUser(id);
  if (!target) return NOT_FOUND;
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!b) return { ok: false, status: 400, error: "invalid_body" };
  const rawGroups = b.groups ?? [];
  const rawAttrs = b.attributes ?? {};
  if (!Array.isArray(rawGroups) || !rawAttrs || typeof rawAttrs !== "object" || Array.isArray(rawAttrs)) {
    return { ok: false, status: 400, error: "invalid_body" };
  }
  if (rawGroups.length > GROUP_LIST_MAX || !rawGroups.every(isValidGroupName)) {
    return { ok: false, status: 400, error: "invalid_group" };
  }
  const groups = [...new Set(rawGroups as string[])];

  const defs = new Map((await listAttributeDefs()).map((d) => [d.key, d]));
  const attributes: Record<string, string | string[]> = {};
  for (const [key, raw] of Object.entries(rawAttrs as Record<string, unknown>)) {
    const def = defs.get(key);
    if (!def) return { ok: false, status: 400, error: "unknown_attribute", key };
    // An empty list clears the attribute.
    if (def.type === "string[]" && Array.isArray(raw) && raw.length === 0) continue;
    const checked = checkAttributeValue(def, raw);
    if (!checked.ok) return { ok: false, status: 400, error: "invalid_attribute_value", key };
    attributes[key] = checked.value;
  }

  await replaceAdminIdentity(target.id, groups, attributes);
  await auditLogger.log({
    user_id: actor.userId,
    action: "ADMIN_IDENTITY_SET",
    tool: `admin.identity.set → ${target.email ?? target.id} groups=${groups.length} attributes=${Object.keys(attributes).length}`,
    success: true,
  });
  return { ok: true };
}
