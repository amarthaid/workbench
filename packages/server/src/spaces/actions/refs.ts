import { canonicalJson } from "./canonical";
import type { ActionDef } from "./types";

/**
 * True when the action reads the viewer's `groups` or any `attrs.<key>`
 * anywhere (when, arguments, template slots, where). Those values come from the
 * identity provider and can be stale; `id`, `email` and `domain` cannot. Works
 * on the canonical JSON, where a reference serialises as `{"$viewer":"..."}`
 * with `$viewer` first (it sorts before every other key).
 */
export function referencesIdentityAttributes(def: ActionDef): boolean {
  const text = canonicalJson(def);
  return text.includes('"$viewer":"groups"') || text.includes('"$viewer":"attrs.');
}
