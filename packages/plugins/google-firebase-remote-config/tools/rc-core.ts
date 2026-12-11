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

  // Parameter groups: their description is the only thing a group holds besides
  // its parameters (which the parameter diff above already covers).
  const ga = from.parameterGroups ?? {};
  const gb = to.parameterGroups ?? {};
  const groups = {
    added: Object.keys(gb).filter((n) => !(n in ga)).sort(),
    removed: Object.keys(ga).filter((n) => !(n in gb)).sort(),
    changed: Object.keys(gb)
      .filter((n) => n in ga && (ga[n]?.description ?? null) !== (gb[n]?.description ?? null))
      .sort()
      .map((name) => ({ name, from: ga[name]?.description ?? null, to: gb[name]?.description ?? null })),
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
      groupsAdded: groups.added.length,
      groupsRemoved: groups.removed.length,
      groupsChanged: groups.changed.length,
    },
    added: added.sort(byKey),
    removed: removed.sort(byKey),
    changed: changed.sort(byKey),
    conditions,
    groups,
  };
}

/** True when a diff found nothing to publish. */
export function isEmptyDiff(d: ReturnType<typeof diffTemplates>): boolean {
  const s = d.summary;
  return (
    !s.added && !s.removed && !s.changed && !s.conditionsAdded && !s.conditionsRemoved && !s.conditionsChanged &&
    !s.conditionsReordered && !s.groupsAdded && !s.groupsRemoved && !s.groupsChanged
  );
}

// ---------------------------------------------------------------------------
// Writes: edit operations, local validation, protected values, publish body.
// ---------------------------------------------------------------------------

/** Limits Google documents for a Remote Config template. */
export const LIMITS = {
  parameters: 3000,
  conditions: 2000,
  keyLength: 256,
  nameLength: 256,
  descriptionLength: 256,
  versionDescriptionLength: 1024,
  totalValueLength: 1_000_000,
} as const;

export const VALUE_TYPES = ["STRING", "NUMBER", "BOOLEAN", "JSON"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

export const TAG_COLORS = [
  "BLUE",
  "BROWN",
  "CYAN",
  "DEEP_ORANGE",
  "GREEN",
  "INDIGO",
  "LIME",
  "ORANGE",
  "PINK",
  "PURPLE",
  "TEAL",
] as const;

/** A value an operation may write. Experiment, rollout and personalization
 * values cannot be created through the API, so an operation never writes one. */
export type WritableValue = string | { value: string } | { useInAppDefault: true };

export type RcOperation =
  | {
      op: "set_parameter";
      key: string;
      defaultValue?: WritableValue;
      /** The whole map, keyed by condition name; omit to keep the current one. */
      conditionalValues?: Record<string, WritableValue>;
      valueType?: ValueType;
      /** "" removes the description. */
      description?: string;
      /** A group name, or null for top level; omit to keep the parameter where it is. */
      group?: string | null;
    }
  | { op: "delete_parameter"; key: string }
  | { op: "move_parameter"; key: string; group: string | null }
  | { op: "set_group"; name: string; description: string }
  | { op: "set_condition"; name: string; expression?: string; tagColor?: string; position?: number }
  | { op: "delete_condition"; name: string };

/** The kinds of parameter value only the Firebase console (or a running
 * experiment, rollout or personalization) manages. */
export const PROTECTED_VALUE_KINDS = ["experimentValue", "rolloutValue", "personalizationValue"] as const;

export function protectedKind(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  return PROTECTED_VALUE_KINDS.find((k) => k in (v as object)) ?? null;
}

const toValue = (v: WritableValue) => (typeof v === "string" ? { value: v } : { ...v });

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

/** Where a key lives: null = top level, a name = that group, undefined = nowhere. */
function locate(t: RcTemplate, key: string): string | null | undefined {
  if (t.parameters && key in t.parameters) return null;
  for (const [g, grp] of Object.entries(t.parameterGroups ?? {})) if (grp?.parameters && key in grp.parameters) return g;
  return undefined;
}

function container(t: RcTemplate, group: string | null): Record<string, any> {
  if (group === null) return (t.parameters ??= {});
  t.parameterGroups ??= {};
  const g = (t.parameterGroups[group] ??= {});
  return (g.parameters ??= {});
}

/** Conditions each parameter's conditional values name, as key -> names. */
export function conditionReferences(t: RcTemplate): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const p of flattenParameters(t)) {
    for (const name of Object.keys(p.param.conditionalValues ?? {})) {
      out.set(name, [...(out.get(name) ?? []), p.key]);
    }
  }
  return out;
}

/**
 * Applies edit operations, in order, to a copy of the template. An operation
 * that cannot apply is skipped and reported; the rest still apply, so one call
 * shows every problem at once. A caller must not publish when `errors` is not
 * empty. Protected values and value types are checked afterwards, on the whole
 * result, by protectedViolations and validateTemplate.
 */
export function applyOperations(
  base: RcTemplate,
  ops: RcOperation[],
  opts: { structuredConditions?: boolean } = {},
): { template: RcTemplate; errors: string[] } {
  const t: RcTemplate = {
    conditions: clone(base.conditions ?? []),
    parameters: clone(base.parameters ?? {}),
    parameterGroups: clone(base.parameterGroups ?? {}),
  };
  const errors: string[] = [];
  ops.forEach((o, i) => {
    const fail = (msg: string) => errors.push(`operations[${i}] ${o.op}: ${msg}`);
    switch (o.op) {
      case "set_parameter": {
        const where = locate(t, o.key);
        const current = where === undefined ? undefined : container(t, where)[o.key];
        if (current === undefined && o.defaultValue === undefined) {
          return fail(`"${o.key}" is a new parameter and needs defaultValue (use { useInAppDefault: true } for the in-app default)`);
        }
        const next: Record<string, any> = { ...(current ?? {}) };
        if (o.defaultValue !== undefined) next.defaultValue = toValue(o.defaultValue);
        if (o.conditionalValues !== undefined) {
          const cv = Object.fromEntries(Object.entries(o.conditionalValues).map(([k, v]) => [k, toValue(v)]));
          if (Object.keys(cv).length) next.conditionalValues = cv;
          else delete next.conditionalValues;
        }
        if (o.valueType !== undefined) next.valueType = o.valueType;
        else if (current === undefined) next.valueType = "STRING";
        if (o.description !== undefined) {
          if (o.description === "") delete next.description;
          else next.description = o.description;
        }
        const target = o.group === undefined ? (where ?? null) : o.group;
        if (where !== undefined && where !== target) delete container(t, where)[o.key];
        container(t, target)[o.key] = next;
        return;
      }
      case "delete_parameter": {
        const where = locate(t, o.key);
        if (where === undefined) return fail(`no parameter "${o.key}"`);
        delete container(t, where)[o.key];
        return;
      }
      case "move_parameter": {
        const where = locate(t, o.key);
        if (where === undefined) return fail(`no parameter "${o.key}"`);
        if (where === o.group) return;
        const p = container(t, where)[o.key];
        delete container(t, where)[o.key];
        container(t, o.group)[o.key] = p;
        return;
      }
      case "set_group": {
        t.parameterGroups ??= {};
        const g = (t.parameterGroups[o.name] ??= { parameters: {} });
        if (o.description === "") delete g.description;
        else g.description = o.description;
        return;
      }
      case "set_condition": {
        if (opts.structuredConditions) {
          return fail("server-template conditions are structured, not expressions: change them in the Firebase console");
        }
        const list = t.conditions!;
        const at = list.findIndex((c) => c.name === o.name);
        if (at === -1 && !o.expression) return fail(`"${o.name}" is a new condition and needs an expression`);
        const c: RcCondition = at === -1 ? { name: o.name } : { ...list[at] };
        if (o.expression !== undefined) c.expression = o.expression;
        if (o.tagColor !== undefined) c.tagColor = o.tagColor;
        if (at !== -1) list.splice(at, 1);
        const pos = o.position === undefined ? (at === -1 ? list.length : at) : Math.min(o.position, list.length);
        list.splice(pos, 0, c);
        return;
      }
      case "delete_condition": {
        const list = t.conditions!;
        const at = list.findIndex((c) => c.name === o.name);
        if (at === -1) return fail(`no condition "${o.name}"`);
        const users = conditionReferences(t).get(o.name);
        if (users?.length) {
          return fail(`"${o.name}" is still used by ${users.join(", ")}: remove those conditional values first (in the same call)`);
        }
        list.splice(at, 1);
        return;
      }
      default:
        return fail("unknown operation");
    }
  });
  return { template: t, errors };
}

/**
 * Every place where `next` would change or drop a value that `live` holds as an
 * experiment, rollout or personalization value, or would add one (the API
 * cannot create those). Also refuses a value type change on a parameter that
 * holds one, since the running test reads its values with that type.
 */
export function protectedViolations(live: RcTemplate, next: RcTemplate): string[] {
  const a = new Map(flattenParameters(live).map((p) => [p.key, p.param]));
  const b = new Map(flattenParameters(next).map((p) => [p.key, p.param]));
  const slots = (p: Record<string, any> | undefined) => {
    const m = new Map<string, unknown>();
    if (!p) return m;
    if (p.defaultValue !== undefined) m.set("default value", p.defaultValue);
    for (const [c, v] of Object.entries(p.conditionalValues ?? {})) m.set(`value for condition "${c}"`, v);
    return m;
  };
  const out: string[] = [];
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const before = slots(a.get(key));
    const after = slots(b.get(key));
    let holds = false;
    for (const slot of new Set([...before.keys(), ...after.keys()])) {
      const x = before.get(slot);
      const y = after.get(slot);
      const kind = protectedKind(x) ?? protectedKind(y);
      if (!kind) continue;
      if (protectedKind(x)) holds = true;
      if (stableStringify(x) === stableStringify(y)) continue;
      if (!protectedKind(x)) {
        out.push(`${key}: the ${slot} would be set to ${kind}, which the API cannot create`);
      } else if (!b.has(key)) {
        out.push(`${key}: its ${slot} belongs to a running experiment, rollout or personalization (${kind}); delete the parameter in the Firebase console`);
      } else {
        out.push(`${key}: its ${slot} belongs to a running experiment, rollout or personalization (${kind}); change it in the Firebase console`);
      }
    }
    const ta = a.get(key)?.valueType;
    const tb = b.get(key)?.valueType;
    if (holds && b.has(key) && (ta ?? "STRING") !== (tb ?? "STRING")) {
      out.push(`${key}: holds an experiment, rollout or personalization value, so its valueType cannot change here; change it in the Firebase console`);
    }
  }
  return out;
}

const KEY_START = /^[A-Za-z_]/;

/** Why a value does not fit the parameter's type, or null. */
export function valueTypeError(valueType: string | undefined, value: string): string | null {
  switch (valueType ?? "STRING") {
    case "NUMBER":
      return value.trim() !== "" && Number.isFinite(Number(value)) ? null : `"${value.slice(0, 40)}" is not a number`;
    case "BOOLEAN":
      return value === "true" || value === "false" ? null : `"${value.slice(0, 40)}" is not true or false`;
    case "JSON":
      try {
        JSON.parse(value);
        return null;
      } catch {
        return `"${value.slice(0, 40)}" is not valid JSON`;
      }
    default:
      return null;
  }
}

const ONEOF = ["value", "useInAppDefault", ...PROTECTED_VALUE_KINDS];

/**
 * Local checks before Google's own validation. Value types and key rules are
 * checked on parameters that differ from `live` (so an untouched parameter can
 * never block an unrelated edit); condition references, duplicates and the
 * size limits on the whole template.
 */
export function validateTemplate(next: RcTemplate, live: RcTemplate = {}): string[] {
  const out: string[] = [];
  const params = flattenParameters(next);
  const before = new Map(flattenParameters(live).map((p) => [p.key, p]));
  const conditions = next.conditions ?? [];
  const condNames = new Set<string>();

  if (params.length > LIMITS.parameters) out.push(`${params.length} parameters: the limit is ${LIMITS.parameters}`);
  if (conditions.length > LIMITS.conditions) out.push(`${conditions.length} conditions: the limit is ${LIMITS.conditions}`);

  const seen = new Set<string>();
  for (const p of params) {
    if (seen.has(p.key)) out.push(`${p.key}: appears more than once (a key is unique across groups)`);
    seen.add(p.key);
  }
  for (const c of conditions) {
    if (!c?.name) out.push("a condition has no name");
    else if (condNames.has(c.name)) out.push(`condition "${c.name}" appears more than once`);
    else condNames.add(c.name);
    if (c?.name && c.name.length > LIMITS.nameLength) out.push(`condition "${c.name.slice(0, 40)}...": names are limited to ${LIMITS.nameLength} characters`);
  }
  for (const [name, g] of Object.entries(next.parameterGroups ?? {})) {
    if (name.length > LIMITS.nameLength) out.push(`group "${name.slice(0, 40)}...": names are limited to ${LIMITS.nameLength} characters`);
    if ((g?.description?.length ?? 0) > LIMITS.descriptionLength) {
      out.push(`group "${name}": description is limited to ${LIMITS.descriptionLength} characters`);
    }
  }

  let total = 0;
  for (const p of params) {
    const values: [string, any][] = [];
    if (p.param.defaultValue !== undefined) values.push(["defaultValue", p.param.defaultValue]);
    for (const [c, v] of Object.entries(p.param.conditionalValues ?? {})) {
      values.push([`conditionalValues["${c}"]`, v]);
      if (!condNames.has(c)) out.push(`${p.key}: conditionalValues names condition "${c}", which does not exist`);
    }
    for (const [, v] of values) if (typeof v?.value === "string") total += v.value.length;

    const prev = before.get(p.key);
    if (prev && stableStringify(prev.param) === stableStringify(p.param)) continue;
    if (!prev) {
      if (!KEY_START.test(p.key)) out.push(`${p.key}: a key must start with a letter or _`);
      if (p.key.length > LIMITS.keyLength) out.push(`${p.key.slice(0, 40)}...: keys are limited to ${LIMITS.keyLength} characters`);
    }
    if (p.param.valueType !== undefined && !(VALUE_TYPES as readonly string[]).includes(p.param.valueType)) {
      out.push(`${p.key}: valueType must be one of ${VALUE_TYPES.join(", ")}`);
    }
    if ((p.param.description?.length ?? 0) > LIMITS.descriptionLength) {
      out.push(`${p.key}: description is limited to ${LIMITS.descriptionLength} characters`);
    }
    for (const [where, v] of values) {
      const set = v && typeof v === "object" ? ONEOF.filter((k) => k in v) : [];
      if (set.length !== 1) {
        out.push(`${p.key}: ${where} must set exactly one of ${ONEOF.join(", ")}`);
        continue;
      }
      if (set[0] === "value") {
        if (typeof v.value !== "string") out.push(`${p.key}: ${where}.value must be a string`);
        else {
          const err = valueTypeError(p.param.valueType, v.value);
          if (err) out.push(`${p.key}: ${where} ${err} (valueType ${p.param.valueType})`);
        }
      }
    }
  }
  if (total > LIMITS.totalValueLength) out.push(`values total ${total} characters: the limit is ${LIMITS.totalValueLength}`);
  return out;
}

/** The version description a publish carries: marked as coming from workbench. */
export function stampDescription(description?: string): string {
  const d = description?.trim();
  return (d ? `workbench: ${d}` : "workbench").slice(0, LIMITS.versionDescriptionLength);
}

/** The body of a publish: the template's content, and of its output-only
 * version block only the description. */
export function publishBody(t: RcTemplate, description?: string) {
  return {
    conditions: t.conditions ?? [],
    parameters: t.parameters ?? {},
    parameterGroups: t.parameterGroups ?? {},
    version: { description: stampDescription(description) },
  };
}
