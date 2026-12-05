import { createHash } from "node:crypto";
import type { Actions } from "./types";

/**
 * JSON with object keys sorted recursively (code unit order). Array order is
 * kept. `undefined` members are dropped like JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => sortKeys(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      // defineProperty: a stored "__proto__" key must stay an own property.
      Object.defineProperty(out, key, { value: sortKeys(v), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

/** sha256 hex of canonicalJson({ tools: sorted unique, actions }). */
export function contractHash(tools: readonly string[], actions: Actions): string {
  const uniq = [...new Set(tools)].sort();
  return createHash("sha256").update(canonicalJson({ tools: uniq, actions })).digest("hex");
}
