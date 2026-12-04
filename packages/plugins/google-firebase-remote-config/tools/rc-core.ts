// Pure Remote Config template logic: no network, no ctx. The tools in
// firebase.ts fetch templates; everything that reads one lives here so it can
// be unit tested.
//
// A template keeps its parameters in two places: top-level `parameters`, and
// `parameterGroups[name].parameters`. A key is unique across both (the API
// refuses a template that repeats one), so a parameter is identified by its key
// alone and its group is a property that can change between versions.

export interface RcCondition {
  name: string;
  expression?: string;
  tagColor?: string;
}

export interface RcTemplate {
  conditions?: RcCondition[];
  parameters?: Record<string, any>;
  parameterGroups?: Record<string, { description?: string; parameters?: Record<string, any> }>;
  version?: Record<string, any>;
}

export interface FlatParam {
  key: string;
  /** Group name, or null for a top-level parameter. */
  group: string | null;
  param: Record<string, any>;
}

export function flattenParameters(t: RcTemplate): FlatParam[] {
  const out: FlatParam[] = [];
  for (const [key, param] of Object.entries(t.parameters ?? {})) out.push({ key, group: null, param });
  for (const [group, g] of Object.entries(t.parameterGroups ?? {})) {
    for (const [key, param] of Object.entries(g?.parameters ?? {})) out.push({ key, group, param });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export interface ParamFilter {
  keys?: string[];
  prefix?: string;
  group?: string;
}

/** Filters combine with AND. `group: ""` selects top-level parameters only. */
export function selectParameters(t: RcTemplate, f: ParamFilter): FlatParam[] {
  const keys = f.keys?.length ? new Set(f.keys) : null;
  return flattenParameters(t).filter(
    (p) =>
      (!keys || keys.has(p.key)) &&
      (!f.prefix || p.key.startsWith(f.prefix)) &&
      (f.group === undefined || (f.group === "" ? p.group === null : p.group === f.group)),
  );
}

/** The keys a filter selects in either template, so a parameter that moved
 * group or was renamed into the filter still shows on both sides of a diff. */
export function keysMatching(f: ParamFilter, ...templates: RcTemplate[]): Set<string> {
  return new Set(templates.flatMap((t) => selectParameters(t, f).map((p) => p.key)));
}

/** A copy of the template holding only the given parameter keys (conditions kept). */
export function restrictTemplate(t: RcTemplate, keys: Set<string>): RcTemplate {
  const pick = (ps: Record<string, any> = {}) => Object.fromEntries(Object.entries(ps).filter(([k]) => keys.has(k)));
  return {
    ...t,
    parameters: pick(t.parameters),
    parameterGroups: Object.fromEntries(
      Object.entries(t.parameterGroups ?? {}).map(([name, g]) => [name, { ...g, parameters: pick(g?.parameters) }]),
    ),
  };
}

export function groupSummary(t: RcTemplate) {
  return Object.entries(t.parameterGroups ?? {})
    .map(([name, g]) => ({
      name,
      description: g?.description ?? null,
      parameterCount: Object.keys(g?.parameters ?? {}).length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The version block, without fields the API leaves empty. */
export function versionInfo(t: RcTemplate) {
  const v = t.version ?? {};
  const out: Record<string, unknown> = {};
  for (const k of ["versionNumber", "updateTime", "updateUser", "updateOrigin", "updateType", "description", "rollbackSource"]) {
    if (v[k] !== undefined) out[k] = v[k];
  }
  return out;
}

/** JSON with object keys sorted, so two equal values compare equal as text. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export interface ParamChange {
  key: string;
  /** Which parts differ: "group", "defaultValue", "conditionalValues", "valueType", "description". */
  fields: string[];
  from: { group: string | null; param: Record<string, any> };
  to: { group: string | null; param: Record<string, any> };
}

const PARAM_FIELDS = ["defaultValue", "conditionalValues", "valueType", "description"];

export function diffTemplates(from: RcTemplate, to: RcTemplate) {
  const a = new Map(flattenParameters(from).map((p) => [p.key, p]));
  const b = new Map(flattenParameters(to).map((p) => [p.key, p]));

  const added: FlatParam[] = [];
  const removed: FlatParam[] = [];
  const changed: ParamChange[] = [];

  for (const [key, p] of b) if (!a.has(key)) added.push(p);
  for (const [key, p] of a) if (!b.has(key)) removed.push(p);
  for (const [key, before] of a) {
    const after = b.get(key);
    if (!after) continue;
    const fields: string[] = [];
    if (before.group !== after.group) fields.push("group");
    for (const f of PARAM_FIELDS) {
      if (stableStringify(before.param[f]) !== stableStringify(after.param[f])) fields.push(f);
    }
    // Anything else on the parameter (a field this list does not name yet).
    const rest = (p: Record<string, any>) =>
      stableStringify(Object.fromEntries(Object.entries(p).filter(([k]) => !PARAM_FIELDS.includes(k))));
    if (rest(before.param) !== rest(after.param)) fields.push("other");
    if (fields.length) {
      changed.push({ key, fields, from: { group: before.group, param: before.param }, to: { group: after.group, param: after.param } });
    }
  }

  const ca = new Map((from.conditions ?? []).map((c) => [c.name, c]));
  const cb = new Map((to.conditions ?? []).map((c) => [c.name, c]));
  const conditions = {
    added: [...cb.values()].filter((c) => !ca.has(c.name)),
    removed: [...ca.values()].filter((c) => !cb.has(c.name)),
    changed: [...cb.values()]
      .filter((c) => ca.has(c.name) && stableStringify(ca.get(c.name)) !== stableStringify(c))
      .map((c) => ({ name: c.name, from: ca.get(c.name)!, to: c })),
    // Conditions are evaluated in list order, so a reorder alone changes behaviour.
    reordered:
      (from.conditions ?? []).map((c) => c.name).filter((n) => cb.has(n)).join("\n") !==
      (to.conditions ?? []).map((c) => c.name).filter((n) => ca.has(n)).join("\n"),
  };

  const byKey = (x: { key: string }, y: { key: string }) => x.key.localeCompare(y.key);
  return {
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      conditionsAdded: conditions.added.length,
      conditionsRemoved: conditions.removed.length,
      conditionsChanged: conditions.changed.length,
      conditionsReordered: conditions.reordered,
    },
    added: added.sort(byKey),
    removed: removed.sort(byKey),
    changed: changed.sort(byKey),
    conditions,
  };
}
