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

/**
 * The viewer paths (`email`, `groups`, `attrs.<key>`, ...) the action
 * references anywhere (when, arguments, template slots, where), sorted and
 * without duplicates. Same canonical-JSON reading as above.
 */
export function referencedViewerPaths(def: ActionDef): string[] {
  const paths = new Set<string>();
  for (const m of canonicalJson(def).matchAll(/"\$viewer":"([^"]+)"/g)) paths.add(m[1]);
  return [...paths].sort();
}
