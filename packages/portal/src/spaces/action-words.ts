// Turns a stored action definition into plain words for the owner's review.
// The definition is the server's canonical form (spec section 2); every
// accessor here tolerates a missing or odd shape and falls back to JSON text.

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ActionDefView {
  description?: string;
  params?: Record<string, Json>;
  when?: Json;
  steps?: Array<{ tool?: string; args?: Record<string, Json> }>;
  scope?: string;
  result?: Record<string, Json>;
}

export function asDef(definition: unknown): ActionDefView | null {
  return isObj(definition) ? (definition as ActionDefView) : null;
}

/** "attrs.region" becomes "region"; "email" stays "email". */
export function viewerKey(path: string): string {
  return path.startsWith("attrs.") ? path.slice("attrs.".length) : path;
}

function operand(o: Json): string {
  if (isObj(o)) {
    if (typeof o.$viewer === "string") return `the viewer's ${viewerKey(o.$viewer)}`;
    if (typeof o.$param === "string") return `the ${o.$param} parameter`;
    if (typeof o.$field === "string") return `the ${o.$field} column`;
    if (typeof o.$result === "string") return `the result ${o.$result || "root"}`;
    return JSON.stringify(o);
  }
  if (Array.isArray(o)) return `[${o.map((x) => JSON.stringify(x)).join(", ")}]`;
  if (typeof o === "string") return JSON.stringify(o);
  return String(o);
}

const OPS: Record<string, string> = {
  eq: "is",
  ne: "is not",
  in: "is one of",
  contains: "includes",
  intersects: "shares a value with",
  exists: "is present",
};

function words(c: Json, top = true): string {
  if (!isObj(c)) return JSON.stringify(c);
  const wrap = (s: string) => (top ? s : `(${s})`);
  if (Array.isArray(c.all)) return c.all.length === 1 ? words(c.all[0], top) : wrap(c.all.map((x) => words(x, false)).join(" and "));
  if (Array.isArray(c.any)) return c.any.length === 1 ? words(c.any[0], top) : wrap(c.any.map((x) => words(x, false)).join(" or "));
  if ("not" in c) return `not ${words(c.not, false)}`;
  if (typeof c.op === "string") {
    const verb = OPS[c.op] ?? c.op;
    const opt = c.optional === true ? " (skipped when the parameter is absent)" : "";
    return c.op === "exists" ? `${operand(c.left)} ${verb}${opt}` : `${operand(c.left)} ${verb} ${operand(c.right)}${opt}`;
  }
  return JSON.stringify(c);
}

const isGroups = (o: Json) => isObj(o) && o.$viewer === "groups";

/** Who can call the action, as one line. No condition: any viewer. */
export function describeWhen(when: Json): string {
  if (when === undefined || when === null) return "Any viewer";
  if (isObj(when) && typeof when.op === "string" && isGroups(when.left)) {
    if (when.op === "contains" && typeof when.right === "string") return `Viewers in group ${when.right}`;
    if (when.op === "intersects" && Array.isArray(when.right)) return `Viewers in any of the groups ${when.right.join(", ")}`;
  }
  return `Viewers where ${words(when)}`;
}

/** The (field, viewer key) pair of a result scope: the first non-optional $field vs $viewer leaf. */
function findScopeLeaf(where: Json): { field: string; viewer: string } | null {
  if (!isObj(where)) return null;
  if (typeof where.op === "string") {
    const pairs: Array<[Json, Json]> = [[where.left, where.right], [where.right, where.left]];
    for (const [a, b] of pairs) {
      if (isObj(a) && typeof a.$field === "string" && isObj(b) && typeof b.$viewer === "string") {
        return { field: a.$field, viewer: viewerKey(b.$viewer) };
      }
    }
    return null;
  }
  if (Array.isArray(where.all)) {
    for (const x of where.all) {
      const hit = findScopeLeaf(x);
      if (hit) return hit;
    }
  }
  return null;
}

export interface TemplateUse {
  /** Argument path, for example "jql". */
  path: string;
  text: string;
  /** Slot name to the viewer key (or parameter name) that fills it. */
  slots: Array<{ slot: string; from: string; kind: "viewer" | "param" }>;
}

/** Every `$template` in the step arguments, with what fills each slot. */
export function findTemplates(args: Json, path = ""): TemplateUse[] {
  if (Array.isArray(args)) return args.flatMap((v, i) => findTemplates(v, `${path}[${i}]`));
  if (!isObj(args)) return [];
  if (typeof args.$template === "string") {
    const slots: TemplateUse["slots"] = [];
    if (isObj(args.slots)) {
      for (const [slot, def] of Object.entries(args.slots)) {
        const from = isObj(def) && isObj(def.from) ? def.from : null;
        if (from && typeof from.$viewer === "string") slots.push({ slot, from: viewerKey(from.$viewer), kind: "viewer" });
        else if (from && typeof from.$param === "string") slots.push({ slot, from: from.$param, kind: "param" });
      }
    }
    return [{ path: path || "(argument)", text: args.$template, slots }];
  }
  return Object.entries(args).flatMap(([k, v]) => findTemplates(v, path ? `${path}.${k}` : k));
}

/** A direct $viewer reference used as a whole argument value (outside a template). */
function findDirectViewerArgs(args: Json, path = ""): Array<{ path: string; key: string }> {
  if (Array.isArray(args)) return args.flatMap((v, i) => findDirectViewerArgs(v, `${path}[${i}]`));
  if (!isObj(args)) return [];
  if (typeof args.$viewer === "string") return [{ path: path || "(argument)", key: viewerKey(args.$viewer) }];
  if (typeof args.$template === "string") return [];
  return Object.entries(args).flatMap(([k, v]) => findDirectViewerArgs(v, path ? `${path}.${k}` : k));
}

export type ScopeInfo =
  | { kind: "result"; line: string }
  | { kind: "query"; line: string; templates: TemplateUse[] }
  | { kind: "all_viewers"; line: string }
  | null;

export function describeScope(def: ActionDefView): ScopeInfo {
  if (def.scope === "all_viewers") return { kind: "all_viewers", line: "Every viewer who can call it gets the same data" };
  if (def.scope === "result") {
    const leaf = findScopeLeaf(def.result?.where);
    return {
      kind: "result",
      line: leaf
        ? `Each viewer gets only rows where ${leaf.field} matches their ${leaf.viewer}`
        : "Each viewer gets only the rows that match their identity",
    };
  }
  if (def.scope === "query") {
    const args = def.steps?.[0]?.args ?? {};
    const templates = findTemplates(args);
    const viewerSlots = templates.flatMap((t) => t.slots.filter((s) => s.kind === "viewer"));
    const direct = findDirectViewerArgs(args);
    const parts = [
      ...viewerSlots.map((s) => `the viewer's ${s.from} fills ${s.slot}`),
      ...direct.map((d) => `the viewer's ${d.key} is sent as ${d.path}`),
    ];
    return {
      kind: "query",
      line: `Restricted by the query: ${parts.length ? parts.join("; ") : "the query uses the viewer's identity"}`,
      templates,
    };
  }
  return null;
}

/** Splits template text into plain text and `{{slot}}` markers. */
export function splitTemplate(text: string): Array<{ text: string; marker: boolean }> {
  return text
    .split(/(\{\{[A-Za-z_][A-Za-z0-9_]*\}\})/)
    .filter((s) => s !== "")
    .map((s) => ({ text: s, marker: /^\{\{.*\}\}$/.test(s) }));
}

export interface ParamLine {
  name: string;
  type: string;
  bounds: string;
  optional: boolean;
}

/** What the page controls: one line per parameter with its type and bounds. */
export function describeParams(params: Record<string, Json> | undefined): ParamLine[] {
  if (!params) return [];
  return Object.entries(params).map(([name, p]) => {
    const d = isObj(p) ? p : {};
    const type = typeof d.type === "string" ? d.type : "string";
    const bits: string[] = [];
    if (Array.isArray(d.values)) bits.push(`one of ${d.values.join(", ")}`);
    if (typeof d.min === "number" && typeof d.max === "number") bits.push(`${d.min} to ${d.max}`);
    else if (typeof d.min === "number") bits.push(`at least ${d.min}`);
    else if (typeof d.max === "number") bits.push(`at most ${d.max}`);
    if (typeof d.maxLength === "number") bits.push(`up to ${d.maxLength} characters`);
    return { name, type, bounds: bits.join(", "), optional: d.optional === true };
  });
}

/** What comes back: the select columns, the picked keys, or nothing. */
export function describeReturns(result: Record<string, Json> | undefined): string[] {
  if (!result) return [];
  if (Array.isArray(result.select)) return result.select.filter((s): s is string => typeof s === "string");
  if (isObj(result.pick)) return Object.keys(result.pick);
  return [];
}

export const FLAG_NOTES: Record<string, string> = {
  param_in_query: "Viewers also control part of this query. Check that no value widens it.",
  write_without_fail_if: "No error check declared. A failed write could look like success.",
  free_text: "Accepts free text from the viewer.",
};

const UNCHECKED_REASONS: Record<string, string> = {
  UPSTREAM_ERROR: "the integration returned an error",
  TIMEOUT: "it timed out",
  TOO_MANY_VARIANTS: "too many parameter combinations",
  ACCOUNT_REQUIRED: "choose a default account",
  TOOL_UNAVAILABLE: "the tool is not available",
  NOT_CONNECTED: "the app is not connected",
  INVALID_PARAMS: "a sample value was refused",
  RESULT_SHAPE: "the result did not have the expected shape",
  RESULT_TRUNCATED: "the result may be incomplete",
  RESULT_TOO_LARGE: "the result was too large",
  "returns a single result, not rows": "it returns a single result",
  "returns no rows": "it returns no rows",
};

/** Why the canary could not check an action, in words. Unknown reasons are shown as the server sent them. */
export function describeUnchecked(reason: string): string {
  return Object.prototype.hasOwnProperty.call(UNCHECKED_REASONS, reason) ? UNCHECKED_REASONS[reason] : reason;
}

/** The tool the action runs. */
export function toolOf(def: ActionDefView | null, fallback: string): string {
  return def?.steps?.[0]?.tool ?? fallback;
}
