import { db } from "../db";

// Declared identity attributes (space actions design, section 1). An attribute
// must be declared here before an admin can set it, an identity provider claim
// can feed it, or a Space action can reference it.

export type AttributeType = "string" | "string[]";

export interface AttributeDef {
  key: string;
  label: string;
  type: AttributeType;
  allowedValues: string[] | null;
  idpClaim: string | null;
  createdBy: string;
  createdAt: number;
}

export const ATTR_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const ATTR_VALUE_MAX = 256;
export const ATTR_LIST_MAX = 50;
export const GROUP_NAME_MAX = 128;
export const GROUP_LIST_MAX = 200;
const LABEL_MAX = 80;
const CLAIM_PATH_MAX = 200;
const ALLOWED_VALUES_MAX = 200;
// C0 and C1 control characters, DEL.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function isValidAttrValueString(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= ATTR_VALUE_MAX && !CONTROL.test(v);
}

export function isValidGroupName(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= GROUP_NAME_MAX && !CONTROL.test(v);
}

interface Row {
  key: string;
  label: string;
  type: string;
  allowed_values: string | null;
  idp_claim: string | null;
  created_by: string;
  created_at: number | string;
}

function parseAllowed(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
  } catch {
    return null;
  }
}

function toDef(r: Row): AttributeDef {
  return {
    key: r.key,
    label: r.label,
    type: r.type === "string[]" ? "string[]" : "string",
    allowedValues: parseAllowed(r.allowed_values),
    idpClaim: r.idp_claim ?? null,
    createdBy: r.created_by,
    createdAt: Number(r.created_at),
  };
}

export async function listAttributeDefs(): Promise<AttributeDef[]> {
  const rows = await db.all<Row>(
    "SELECT key, label, type, allowed_values, idp_claim, created_by, created_at FROM identity_attributes ORDER BY key"
  );
  return rows.map(toDef);
}

export async function getAttributeDef(key: string): Promise<AttributeDef | undefined> {
  const r = await db.get<Row>(
    "SELECT key, label, type, allowed_values, idp_claim, created_by, created_at FROM identity_attributes WHERE key = ?",
    [key]
  );
  return r ? toDef(r) : undefined;
}

export type DefInputError =
  | "invalid_key"
  | "invalid_label"
  | "invalid_type"
  | "invalid_allowed_values"
  | "invalid_idp_claim";

export interface DefInput {
  label: string;
  type: AttributeType;
  allowedValues: string[] | null;
  idpClaim: string | null;
}

/** Validate the body of PUT /identity/attributes/:key. */
export function parseDefInput(key: string, body: unknown): { ok: true; def: DefInput } | { ok: false; error: DefInputError } {
  if (!ATTR_KEY_RE.test(key)) return { ok: false, error: "invalid_key" };
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const label = typeof b.label === "string" ? b.label.trim() : "";
  if (!label || label.length > LABEL_MAX || CONTROL.test(label)) return { ok: false, error: "invalid_label" };
  if (b.type !== "string" && b.type !== "string[]") return { ok: false, error: "invalid_type" };
  let allowedValues: string[] | null = null;
  if (b.allowed_values !== undefined && b.allowed_values !== null) {
    const av = b.allowed_values;
    if (!Array.isArray(av) || av.length === 0 || av.length > ALLOWED_VALUES_MAX || !av.every(isValidAttrValueString)) {
      return { ok: false, error: "invalid_allowed_values" };
    }
    allowedValues = [...new Set(av as string[])];
  }
  let idpClaim: string | null = null;
  if (b.idp_claim !== undefined && b.idp_claim !== null && b.idp_claim !== "") {
    const c = b.idp_claim;
    // Dot path of plain segments: no empty segment, no control characters.
    if (
      typeof c !== "string" ||
      c.length > CLAIM_PATH_MAX ||
      CONTROL.test(c) ||
      c.split(".").some((seg) => seg === "")
    ) {
      return { ok: false, error: "invalid_idp_claim" };
    }
    idpClaim = c;
  }
  return { ok: true, def: { label, type: b.type, allowedValues, idpClaim } };
}

/** Whether any user holds a value for this attribute (either source). */
export async function attributeHasValues(key: string): Promise<boolean> {
  const r = await db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM user_attributes WHERE key = ?", [key]);
  return Number(r?.n ?? 0) > 0;
}

export async function upsertAttributeDef(key: string, input: DefInput, createdBy: string, now = Date.now()): Promise<void> {
  await db.run(
    `INSERT INTO identity_attributes (key, label, type, allowed_values, idp_claim, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       label = excluded.label, type = excluded.type,
       allowed_values = excluded.allowed_values, idp_claim = excluded.idp_claim`,
    [key, input.label, input.type, input.allowedValues ? JSON.stringify(input.allowedValues) : null, input.idpClaim, createdBy, now]
  );
}

/** Remove the declaration and every stored value for it. */
export async function deleteAttributeDef(key: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const { changes } = await tx.run("DELETE FROM identity_attributes WHERE key = ?", [key]);
    await tx.run("DELETE FROM user_attributes WHERE key = ?", [key]);
    return changes > 0;
  });
}

/**
 * Names of Spaces whose stored actions reference `attrs.<key>`. The `actions`
 * column arrives with the Space actions work; until it exists the query fails
 * and no Space can reference anything.
 */
export async function spacesReferencingAttribute(key: string): Promise<string[]> {
  let rows: { name: string; actions: string | null }[];
  try {
    rows = await db.all<{ name: string; actions: string | null }>(
      "SELECT name, actions FROM spaces WHERE actions IS NOT NULL"
    );
  } catch {
    return [];
  }
  const needle = `"attrs.${key}"`;
  return rows.filter((r) => typeof r.actions === "string" && r.actions.includes(needle)).map((r) => r.name);
}

export type ValueResult = { ok: true; value: string | string[] } | { ok: false };

/**
 * Check a value against its declaration: type, character rules, size, and
 * allowed values. Used for admin writes (reject) and, with `drop`, for provider
 * sync (a list entry outside allowed_values is dropped instead of failing).
 */
export function checkAttributeValue(def: AttributeDef, raw: unknown, opts: { drop?: boolean } = {}): ValueResult {
  const allowed = def.allowedValues ? new Set(def.allowedValues) : null;
  if (def.type === "string") {
    if (!isValidAttrValueString(raw)) return { ok: false };
    if (allowed && !allowed.has(raw)) return { ok: false };
    return { ok: true, value: raw };
  }
  if (!Array.isArray(raw) || raw.length > ATTR_LIST_MAX || !raw.every(isValidAttrValueString)) return { ok: false };
  let list = [...new Set(raw as string[])];
  if (allowed) {
    if (!opts.drop && list.some((v) => !allowed.has(v))) return { ok: false };
    list = list.filter((v) => allowed.has(v));
  }
  if (list.length === 0) return { ok: false };
  return { ok: true, value: list };
}
