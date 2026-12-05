import { config } from "../config";
import { listAttributeDefs, checkAttributeValue, isValidAttrValueString, isValidGroupName, ATTR_LIST_MAX, GROUP_LIST_MAX } from "./attributes";
import { replaceIdpIdentity } from "./store";

/** Follow a dot path through own properties only. Undefined when any step is missing. */
export function claimAt(claims: unknown, path: string): unknown {
  let cur: unknown = claims;
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * Group names from the claim: strings only, one leading "/" stripped, invalid
 * names ignored. More than GROUP_LIST_MAX valid, distinct groups throws (the
 * caller keeps the old rows): a silent cut could drop the group that grants
 * or denies access.
 */
export function groupsFromClaim(claims: unknown, claimName: string): string[] {
  const raw = claimAt(claims, claimName);
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const name = entry.startsWith("/") ? entry.slice(1) : entry;
    if (isValidGroupName(name)) out.add(name);
    if (out.size > GROUP_LIST_MAX) throw new Error(`the groups claim holds more than ${GROUP_LIST_MAX} groups`);
  }
  return [...out];
}

/**
 * Provider sync at sign-in (space actions design, "Provider sync"): replace the
 * user's provider groups and provider attributes from the verified ID token
 * claims, in one transaction, and stamp users.identity_synced_at. An absent
 * claim removes the value. Admin rows are never touched.
 */
export async function syncIdpIdentity(userId: string, claims: unknown, now = Date.now()): Promise<void> {
  const groups = groupsFromClaim(claims, config.KEYCLOAK_GROUPS_CLAIM ?? "groups");
  const attributes: Record<string, string | string[]> = {};
  for (const def of await listAttributeDefs()) {
    if (!def.idpClaim) continue;
    let raw = claimAt(claims, def.idpClaim);
    // A single string for a list attribute is a one-element list. A list for a
    // string attribute is ignored.
    if (def.type === "string[]" && typeof raw === "string") raw = [raw];
    if (raw === undefined || raw === null) continue;
    if (def.type === "string[]" && Array.isArray(raw) && raw.every(isValidAttrValueString)) {
      const distinct = new Set(raw as string[]);
      const kept = def.allowedValues ? [...distinct].filter((v) => def.allowedValues!.includes(v)) : [...distinct];
      if (kept.length > ATTR_LIST_MAX) throw new Error(`the claim for attribute '${def.key}' holds more than ${ATTR_LIST_MAX} values`);
      raw = [...distinct];
    }
    const checked = checkAttributeValue(def, raw, { drop: true });
    if (checked.ok) attributes[def.key] = checked.value;
  }
  await replaceIdpIdentity(userId, groups, attributes, now);
}
