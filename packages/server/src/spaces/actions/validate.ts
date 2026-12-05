import type { z } from "zod";
import { canonicalJson } from "./canonical";
import { parseDotPath, validateCond, viewerPathKind, type ValidationError } from "./conditions";
import { ENUM_SLOT_RE, SLOT_RE } from "./resolve";
import {
  BLOCKED_SEGMENTS,
  LIMITS,
  NAME_RE,
  type ActionDef,
  type Actions,
  type ColType,
  type Cond,
  type EscapeKind,
  type ParamDef,
  type ResultDef,
  type ToolEffectLike,
} from "./types";

export interface ValidateDeps {
  getTool(name: string):
    | {
        name: string;
        integration: string;
        inputSchema: z.ZodTypeAny;
        effect?: ToolEffectLike;
        delegable?: boolean;
        textSink?: EscapeKind;
      }
    | undefined;
  isInternalIntegration(name: string): boolean;
  attributes: ReadonlyMap<string, { type: "string" | "string[]" }>;
}

export type ValidateResult =
  | { ok: true; actions: Actions; tools: string[]; flags: Record<string, string[]> }
  | { ok: false; errors: { path: string; message: string }[] };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SAMPLE_UUID = "00000000-0000-4000-8000-000000000000";

function unknownKeys(o: Obj, allowed: string[], path: string, errors: ValidationError[]): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) {
      errors.push({ path: path ? `${path}.${k}` : k, message: `Unknown key '${k}'. Allowed here: ${allowed.join(", ")}.` });
    }
  }
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

// ---------------------------------------------------------------------------
// params
// ---------------------------------------------------------------------------

function validateParams(raw: unknown, path: string, errors: ValidationError[]): Record<string, ParamDef> {
  const out: Record<string, ParamDef> = {};
  if (raw === undefined) return out;
  if (!isObj(raw)) {
    errors.push({ path, message: "params is an object of name to definition." });
    return out;
  }
  const names = Object.keys(raw);
  if (names.length > LIMITS.maxParams) {
    errors.push({ path, message: `At most ${LIMITS.maxParams} params per action.` });
  }
  for (const name of names) {
    const p = `${path}.${name}`;
    if (!NAME_RE.test(name)) {
      errors.push({ path: p, message: "Param names match [a-z][a-z0-9_]{0,39}." });
      continue;
    }
    const d = raw[name];
    if (!isObj(d)) {
      errors.push({ path: p, message: "A param is an object with a type." });
      continue;
    }
    const type = d.type;
    const common = ["type", "optional"];
    const before = errors.length;
    if (d.optional !== undefined && typeof d.optional !== "boolean") {
      errors.push({ path: `${p}.optional`, message: "optional must be true or false." });
    }
    let def: ParamDef | undefined;
    switch (type) {
      case "string": {
        unknownKeys(d, [...common, "maxLength"], p, errors);
        if (!isInt(d.maxLength) || d.maxLength < 1 || d.maxLength > LIMITS.maxStringParam) {
          errors.push({ path: `${p}.maxLength`, message: `A string param needs maxLength, an integer from 1 to ${LIMITS.maxStringParam}.` });
        } else def = { type, maxLength: d.maxLength };
        break;
      }
      case "integer":
      case "number": {
        unknownKeys(d, [...common, "min", "max"], p, errors);
        const ok = (v: unknown) => (type === "integer" ? isInt(v) : typeof v === "number" && Number.isFinite(v));
        for (const k of ["min", "max"] as const) {
          if (d[k] !== undefined && !ok(d[k])) errors.push({ path: `${p}.${k}`, message: `${k} must be ${type === "integer" ? "an integer" : "a finite number"}.` });
        }
        if (typeof d.min === "number" && typeof d.max === "number" && d.min > d.max) {
          errors.push({ path: `${p}.min`, message: "min must not be greater than max." });
        }
        if (errors.length === before) {
          def = { type, ...(d.min !== undefined ? { min: d.min as number } : {}), ...(d.max !== undefined ? { max: d.max as number } : {}) };
        }
        break;
      }
      case "boolean":
      case "uuid":
      case "date":
      case "datetime":
      case "id":
      case "email":
        unknownKeys(d, common, p, errors);
        if (errors.length === before) def = { type };
        break;
      case "enum": {
        unknownKeys(d, [...common, "values"], p, errors);
        const v = d.values;
        if (!Array.isArray(v) || v.length < 1 || v.length > LIMITS.maxEnumValues || v.some((x) => typeof x !== "string" || x === "" || x.length > 200 || CONTROL_RE.test(x))) {
          errors.push({ path: `${p}.values`, message: `An enum param needs values: 1 to ${LIMITS.maxEnumValues} non-empty strings without control characters.` });
        } else if (new Set(v).size !== v.length) {
          errors.push({ path: `${p}.values`, message: "enum values must be distinct." });
        } else if (errors.length === before) def = { type, values: [...(v as string[])] };
        break;
      }
      default:
        errors.push({ path: `${p}.type`, message: "type must be one of string, integer, number, boolean, enum, uuid, date, datetime, id, email." });
    }
    if (def) {
      if (d.optional === true) def.optional = true;
      out[name] = def;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------

interface ArgCtx {
  params: Record<string, ParamDef>;
  attributes: ValidateDeps["attributes"];
  errors: ValidationError[];
  usesViewer: boolean;
}

function checkEscape(v: Obj, path: string, c: ArgCtx): void {
  if (v.escape !== undefined && v.escape !== "formula" && v.escape !== "slack") {
    c.errors.push({ path: `${path}.escape`, message: "escape must be 'formula' or 'slack'." });
  }
}

function validateRef(v: Obj, path: string, c: ArgCtx): void {
  const keys = Object.keys(v);
  const primary = keys.filter((k) => ["$viewer", "$param", "$gen", "$template"].includes(k));
  const dollar = keys.filter((k) => k.startsWith("$"));
  if (primary.length !== 1 || dollar.length !== 1) {
    c.errors.push({ path, message: "An object with a $-prefixed key must be exactly one reference: {$viewer}, {$param}, {$gen} or {$template}. A literal object may not have keys starting with $." });
    return;
  }
  const kind = primary[0];
  if (kind === "$gen") {
    unknownKeys(v, ["$gen"], path, c.errors);
    if (v.$gen !== "uuid" && v.$gen !== "now") c.errors.push({ path: `${path}.$gen`, message: "$gen is 'uuid' or 'now'." });
    return;
  }
  if (kind === "$viewer") {
    unknownKeys(v, ["$viewer", "escape"], path, c.errors);
    checkEscape(v, path, c);
    const r = viewerPathKind(v.$viewer, c.attributes);
    if ("error" in r) c.errors.push({ path: `${path}.$viewer`, message: r.error });
    c.usesViewer = true;
    return;
  }
  if (kind === "$param") {
    unknownKeys(v, ["$param", "escape"], path, c.errors);
    checkEscape(v, path, c);
    const name = v.$param;
    if (typeof name !== "string" || !Object.hasOwn(c.params, name)) {
      c.errors.push({ path: `${path}.$param`, message: `Unknown param '${String(name)}'. Declare it under params first.` });
    } else if (c.params[name].optional) {
      c.errors.push({ path: `${path}.$param`, message: `Param '${name}' is optional and may be absent. An optional param can be used only in an optional condition leaf, not in arguments.` });
    }
    return;
  }
  validateTemplate(v, path, c);
}

function validateTemplate(v: Obj, path: string, c: ArgCtx): void {
  unknownKeys(v, ["$template", "slots"], path, c.errors);
  const text = v.$template;
  if (typeof text !== "string" || text === "" || text.length > 2000) {
    c.errors.push({ path: `${path}.$template`, message: "$template is a string of 1 to 2000 characters." });
    return;
  }
  if (text.includes("{{vault:")) c.errors.push({ path: `${path}.$template`, message: "Vault references are not allowed in actions." });
  const slots = v.slots;
  if (!isObj(slots)) {
    c.errors.push({ path: `${path}.slots`, message: "A template needs slots: an object of slot name to { from, quote }." });
    return;
  }
  const markers = [...text.matchAll(/\{\{([a-z][a-z0-9_]{0,39})\}\}/g)].map((m) => m[1]);
  const stripped = text.replace(/\{\{([a-z][a-z0-9_]{0,39})\}\}/g, "");
  if (stripped.includes("{{") || stripped.includes("}}")) {
    c.errors.push({ path: `${path}.$template`, message: "A '{{' or '}}' is not part of a valid {{name}} marker. Slot names match [a-z][a-z0-9_]{0,39}." });
  }
  for (const m of new Set(markers)) {
    if (!Object.hasOwn(slots, m)) c.errors.push({ path: `${path}.slots`, message: `The marker {{${m}}} has no slot.` });
  }
  const names = Object.keys(slots);
  if (names.length > 16) c.errors.push({ path: `${path}.slots`, message: "At most 16 slots per template." });
  // A bare (quote none) slot is substituted as is: next to a '-' or another
  // marker it would merge into a different token ("1 -{{n}}" with -1 reads "1 --1").
  const bareAdjacent = new Set<string>();
  for (const m of text.matchAll(/\{\{([a-z][a-z0-9_]{0,39})\}\}/g)) {
    const slot = Object.hasOwn(slots, m[1]) ? slots[m[1]] : undefined;
    if (!isObj(slot) || slot.quote !== "none") continue;
    const i = m.index ?? 0;
    const before = text.slice(0, i);
    const after = text.slice(i + m[0].length);
    if (before.endsWith("-") || /\{\{[a-z][a-z0-9_]{0,39}\}\}$/.test(before) || after.startsWith("{{")) bareAdjacent.add(m[1]);
  }
  for (const name of names) {
    const sp = `${path}.slots.${name}`;
    if (bareAdjacent.has(name)) {
      c.errors.push({
        path: `${sp}.quote`,
        message: `A slot with quote 'none' may not directly follow a '-' or another {{marker}}, nor be directly followed by another {{marker}}. Put a space or other text between them, or use quote 'single' or 'double'.`,
      });
    }
    if (!markers.includes(name)) c.errors.push({ path: sp, message: `The slot '${name}' has no {{${name}}} marker in the template text.` });
    const s = slots[name];
    if (!isObj(s)) {
      c.errors.push({ path: sp, message: "A slot is { from, quote }." });
      continue;
    }
    unknownKeys(s, ["from", "quote"], sp, c.errors);
    const quote = s.quote;
    if (quote !== "single" && quote !== "double" && quote !== "none") {
      c.errors.push({ path: `${sp}.quote`, message: "quote is 'single', 'double' or 'none'." });
    }
    const from = s.from;
    if (!isObj(from) || Object.keys(from).length !== 1 || !("$viewer" in from || "$param" in from)) {
      c.errors.push({ path: `${sp}.from`, message: "from is exactly { $viewer: path } or { $param: name }." });
      continue;
    }
    if ("$viewer" in from) {
      c.usesViewer = true;
      const r = viewerPathKind(from.$viewer, c.attributes);
      if ("error" in r) c.errors.push({ path: `${sp}.from.$viewer`, message: r.error });
      else if (r.kind === "list") c.errors.push({ path: `${sp}.from.$viewer`, message: "A list (groups or a string[] attribute) cannot fill a template slot." });
      if (quote === "none") c.errors.push({ path: `${sp}.quote`, message: "quote 'none' is allowed only for integer, number, boolean and enum params." });
    } else {
      const pn = from.$param;
      const def = typeof pn === "string" && Object.hasOwn(c.params, pn) ? c.params[pn] : undefined;
      if (!def) {
        c.errors.push({ path: `${sp}.from.$param`, message: `Unknown param '${String(pn)}'. Declare it under params first.` });
        continue;
      }
      if (def.optional) c.errors.push({ path: `${sp}.from.$param`, message: `Param '${String(pn)}' is optional and may be absent. Use a required param.` });
      if (def.type === "string") {
        c.errors.push({ path: `${sp}.from.$param`, message: "A free-text string param cannot fill a template slot. Use an enum, id, integer, date or another typed param." });
      } else if (def.type === "enum") {
        if (def.values.some((x) => !ENUM_SLOT_RE.test(x))) {
          c.errors.push({ path: `${sp}.from.$param`, message: "Every enum value must match [A-Za-z0-9_.@+: -] (1 to 128 characters) to be used in a template slot." });
        }
        if (quote === "none" && def.values.some((x) => x.includes(" "))) {
          c.errors.push({ path: `${sp}.quote`, message: "quote 'none' is not allowed for an enum with a value containing a space." });
        }
      } else if (quote === "none" && def.type !== "integer" && def.type !== "number" && def.type !== "boolean") {
        c.errors.push({ path: `${sp}.quote`, message: "quote 'none' is allowed only for integer, number, boolean and enum params." });
      }
    }
  }
}

/** Walk a literal-or-reference value. Returns the canonical copy. */
function walkArg(v: unknown, path: string, c: ArgCtx): unknown {
  if (typeof v === "string") {
    if (v.includes("{{vault:")) c.errors.push({ path, message: "Vault references ({{vault:...}}) are not allowed in actions." });
    return v;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) c.errors.push({ path, message: "A literal number must be finite." });
    return v;
  }
  if (typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.map((x, i) => walkArg(x, `${path}[${i}]`, c));
  if (isObj(v)) {
    const keys = Object.keys(v);
    if (keys.some((k) => k.startsWith("$"))) {
      validateRef(v, path, c);
      return v;
    }
    const entries: [string, unknown][] = [];
    for (const k of keys) {
      if (k === "__proto__") c.errors.push({ path: `${path}.${k}`, message: "The key '__proto__' is not allowed." });
      if (k.includes("{{vault:")) c.errors.push({ path: `${path}.${k}`, message: "Vault references are not allowed in actions." });
      entries.push([k, walkArg(v[k], `${path}.${k}`, c)]);
    }
    return Object.fromEntries(entries);
  }
  c.errors.push({ path, message: "Unsupported value in arguments (use JSON values and references only)." });
  return null;
}

/** True when any $param (whole value or template slot) appears in the arguments. */
function refsParam(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(refsParam);
  if (!isObj(v)) return false;
  if ("$param" in v) return true;
  if ("$template" in v) return isObj(v.slots) && Object.values(v.slots).some((s) => isObj(s) && isObj(s.from) && "$param" in s.from);
  if ("$viewer" in v || "$gen" in v) return false;
  return Object.values(v).some(refsParam);
}

function sampleParam(def: ParamDef, stringify: boolean): unknown {
  let v: unknown;
  switch (def.type) {
    case "string":
    case "id":
      v = "x";
      break;
    case "email":
      v = "a@example.com";
      break;
    case "uuid":
      v = SAMPLE_UUID;
      break;
    case "date":
      v = "2000-01-01";
      break;
    case "datetime":
      v = "2000-01-01T00:00:00Z";
      break;
    case "integer":
    case "number":
      v = def.min ?? (def.max !== undefined && def.max < 0 ? def.max : 0);
      return stringify ? String(v) : v;
    case "boolean":
      return stringify ? "true" : true;
    case "enum":
      v = def.values[0];
      break;
  }
  return v;
}

function sampleViewer(path: string, attrs: ValidateDeps["attributes"]): unknown {
  if (path === "email") return "a@example.com";
  if (path === "domain") return "example.com";
  if (path === "groups") return ["x"];
  if (path.startsWith("attrs.")) return attrs.get(path.slice(6))?.type === "string[]" ? ["x"] : "x";
  return "x";
}

function sampleOf(v: unknown, params: Record<string, ParamDef>, attrs: ValidateDeps["attributes"], stringify: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => sampleOf(x, params, attrs, stringify));
  if (!isObj(v)) return v;
  if ("$viewer" in v) return sampleViewer(String(v.$viewer), attrs);
  if ("$param" in v) return sampleParam(params[String(v.$param)], stringify);
  if ("$gen" in v) return v.$gen === "uuid" ? SAMPLE_UUID : "2000-01-01T00:00:00.000Z";
  if ("$template" in v) return "x";
  return Object.fromEntries(Object.keys(v).map((k) => [k, sampleOf(v[k], params, attrs, stringify)]));
}

function hasScalarParamRef(v: unknown, params: Record<string, ParamDef>): boolean {
  if (Array.isArray(v)) return v.some((x) => hasScalarParamRef(x, params));
  if (!isObj(v)) return false;
  if ("$param" in v) {
    const d = params[String(v.$param)];
    return !!d && (d.type === "integer" || d.type === "number" || d.type === "boolean");
  }
  if ("$template" in v || "$viewer" in v || "$gen" in v) return false;
  return Object.values(v).some((x) => hasScalarParamRef(x, params));
}

function unwrapToObjectShape(schema: unknown): Record<string, unknown> | null {
  let cur = schema as { _def?: Record<string, unknown> } | undefined;
  for (let i = 0; i < 10 && cur && cur._def; i++) {
    const tn = cur._def.typeName;
    if (tn === "ZodObject") {
      const shape = cur._def.shape;
      return typeof shape === "function" ? (shape as () => Record<string, unknown>)() : (shape as Record<string, unknown>);
    }
    if (tn === "ZodEffects") cur = cur._def.schema as typeof cur;
    else if (tn === "ZodOptional" || tn === "ZodNullable" || tn === "ZodDefault" || tn === "ZodReadonly" || tn === "ZodCatch") cur = cur._def.innerType as typeof cur;
    else return null;
  }
  return null;
}

function jsonSafe(v: unknown): boolean {
  try {
    return JSON.stringify(v) !== undefined;
  } catch {
    return false;
  }
}

function issuePath(p: (string | number)[]): string {
  return p.map((s) => (typeof s === "number" ? `[${s}]` : `.${s}`)).join("");
}

// ---------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------

const COL_TYPES = ["string", "number", "boolean", "email"];

function validName(s: unknown): s is string {
  return typeof s === "string" && s.length >= 1 && s.length <= 100 && !CONTROL_RE.test(s) && !BLOCKED_SEGMENTS.has(s);
}

function validateResult(
  raw: unknown,
  path: string,
  ctx: { params: Record<string, ParamDef>; attributes: ValidateDeps["attributes"]; args: Obj; errors: ValidationError[] }
): ResultDef | undefined {
  const { errors } = ctx;
  if (!isObj(raw)) {
    errors.push({ path, message: "result is an object." });
    return undefined;
  }
  const failIf = (): Cond[] | undefined => {
    if (raw.fail_if === undefined) return undefined;
    if (!Array.isArray(raw.fail_if) || raw.fail_if.length === 0 || raw.fail_if.length > 16) {
      errors.push({ path: `${path}.fail_if`, message: "fail_if is a list of 1 to 16 conditions." });
      return undefined;
    }
    raw.fail_if.forEach((c, i) => validateCond(c, `${path}.fail_if[${i}]`, { context: "fail_if", params: ctx.params, attributes: ctx.attributes }, errors));
    return raw.fail_if as Cond[];
  };

  if ("pick" in raw) {
    unknownKeys(raw, ["pick", "fail_if"], path, errors);
    const pick = raw.pick;
    const out: Record<string, string> = {};
    if (!isObj(pick) || Object.keys(pick).length === 0 || Object.keys(pick).length > 32) {
      errors.push({ path: `${path}.pick`, message: "pick maps 1 to 32 output names to dot paths." });
    } else {
      for (const [k, p] of Object.entries(pick)) {
        if (!validName(k)) errors.push({ path: `${path}.pick.${k}`, message: "Output names are 1 to 100 characters without control characters, and not __proto__, constructor or prototype." });
        else if (typeof p !== "string" || p === "" || parseDotPath(p) === null) errors.push({ path: `${path}.pick.${k}`, message: "A pick path is a non-empty dot path (no empty, __proto__, constructor or prototype segment)." });
        else out[k] = p;
      }
    }
    const f = failIf();
    return { pick: out, ...(f ? { fail_if: f } : {}) };
  }

  if (!("rows" in raw)) {
    // check-only: { fail_if } with nothing else
        const extra = Object.keys(raw).filter((k) => k !== "fail_if");
    if (extra.length > 0) {
      errors.push({ path: `${path}.rows`, message: `rows is required when ${extra.map((k) => `'${k}'`).join(", ")} is given (or use 'pick' for a single object).` });
    }
    if (raw.fail_if === undefined) errors.push({ path, message: "result needs rows, pick or fail_if." });
    const f = failIf();
    return { fail_if: f ?? [] };
  }

  unknownKeys(raw, ["rows", "header", "fields", "where", "select", "limit_arg", "fail_if", "max_rows"], path, errors);
  if (typeof raw.rows !== "string" || parseDotPath(raw.rows) === null) {
    errors.push({ path: `${path}.rows`, message: "rows is a dot path to the array ('' for the root; no empty, __proto__, constructor or prototype segment)." });
  }
  if ((raw.header === undefined) === (raw.fields === undefined)) {
    errors.push({ path, message: "Give exactly one of 'header' (matrix mode) and 'fields' (object mode)." });
  }
  const columns = new Map<string, ColType>();
  let header: ({ name: string; type?: ColType } | string)[] | undefined;
  let fields: Record<string, string | { path: string; type?: ColType }> | undefined;
  const typeOk = (t: unknown, p: string) => {
    if (t !== undefined && (typeof t !== "string" || !COL_TYPES.includes(t))) {
      errors.push({ path: p, message: "type is string, number, boolean or email." });
      return false;
    }
    return true;
  };
  if (raw.header !== undefined) {
    if (!Array.isArray(raw.header) || raw.header.length === 0 || raw.header.length > 64) {
      errors.push({ path: `${path}.header`, message: "header is a list of 1 to 64 column names." });
    } else {
      header = [];
      raw.header.forEach((h, i) => {
        const hp = `${path}.header[${i}]`;
        let name: unknown;
        let type: unknown;
        if (typeof h === "string") name = h;
        else if (isObj(h)) {
          unknownKeys(h, ["name", "type"], hp, errors);
          name = h.name;
          type = h.type;
        } else {
          errors.push({ path: hp, message: "A header entry is a name or { name, type }." });
          return;
        }
        if (!validName(name)) {
          errors.push({ path: hp, message: "A column name is 1 to 100 characters without control characters, and not __proto__, constructor or prototype." });
          return;
        }
        if (!typeOk(type, `${hp}.type`)) return;
        if (columns.has(name)) {
          errors.push({ path: hp, message: `Duplicate column '${name}' in header.` });
          return;
        }
        columns.set(name, (type as ColType | undefined) ?? "string");
        header!.push(typeof h === "string" ? h : { name, ...(type ? { type: type as ColType } : {}) });
      });
    }
  }
  if (raw.fields !== undefined) {
    if (!isObj(raw.fields) || Object.keys(raw.fields).length === 0 || Object.keys(raw.fields).length > 64) {
      errors.push({ path: `${path}.fields`, message: "fields maps 1 to 64 output names to a dot path or { path, type }." });
    } else {
      fields = {};
      for (const [name, f] of Object.entries(raw.fields)) {
        const fp = `${path}.fields.${name}`;
        let p: unknown;
        let type: unknown;
        if (typeof f === "string") p = f;
        else if (isObj(f)) {
          unknownKeys(f, ["path", "type"], fp, errors);
          p = f.path;
          type = f.type;
        } else {
          errors.push({ path: fp, message: "A field is a dot path or { path, type }." });
          continue;
        }
        if (!validName(name)) errors.push({ path: fp, message: "A field name is 1 to 100 characters without control characters, and not __proto__, constructor or prototype." });
        else if (typeof p !== "string" || p === "" || parseDotPath(p) === null) errors.push({ path: fp, message: "A field path is a non-empty dot path (no empty, __proto__, constructor or prototype segment)." });
        else if (typeOk(type, `${fp}.type`)) {
          columns.set(name, (type as ColType | undefined) ?? "string");
          fields[name] = typeof f === "string" ? f : { path: p, ...(type ? { type: type as ColType } : {}) };
        }
      }
    }
  }
  let where: Cond | undefined;
  if (raw.where !== undefined) {
    validateCond(raw.where, `${path}.where`, { context: "where", params: ctx.params, attributes: ctx.attributes, columns }, errors);
    where = raw.where as Cond;
  }
  let select: string[] = [];
  if (!Array.isArray(raw.select) || raw.select.length === 0 || raw.select.length > 64) {
    errors.push({ path: `${path}.select`, message: "select is required: a list of 1 to 64 column names. Only these are returned." });
  } else {
    raw.select.forEach((s, i) => {
      if (typeof s !== "string" || !columns.has(s)) errors.push({ path: `${path}.select[${i}]`, message: "select names a column listed in header or fields." });
    });
    if (new Set(raw.select).size !== raw.select.length) errors.push({ path: `${path}.select`, message: "select names must be distinct." });
    select = raw.select as string[];
  }
  if (raw.limit_arg !== undefined) {
    const la = raw.limit_arg;
    const v = typeof la === "string" && Object.hasOwn(ctx.args, la) ? ctx.args[la] : undefined;
    if (typeof la !== "string" || !(isInt(v) && v > 0)) {
      errors.push({ path: `${path}.limit_arg`, message: "limit_arg names a top-level argument that holds a literal positive integer (not a reference)." });
    }
  }
  if (raw.max_rows !== undefined && !(isInt(raw.max_rows) && raw.max_rows >= 1 && raw.max_rows <= LIMITS.maxRowsCeiling)) {
    errors.push({ path: `${path}.max_rows`, message: `max_rows is an integer from 1 to ${LIMITS.maxRowsCeiling}.` });
  }
  const f = failIf();
  const res: Record<string, unknown> = { rows: raw.rows, select };
  if (header) res.header = header;
  if (fields) res.fields = fields;
  if (where) res.where = where;
  if (typeof raw.limit_arg === "string") res.limit_arg = raw.limit_arg;
  if (raw.max_rows !== undefined) res.max_rows = raw.max_rows;
  if (f) res.fail_if = f;
  return res as unknown as ResultDef;
}

// ---------------------------------------------------------------------------
// scope
// ---------------------------------------------------------------------------

function viewerOperand(o: unknown): boolean {
  return isObj(o) && "$viewer" in o;
}
function fieldOperand(o: unknown): boolean {
  return isObj(o) && "$field" in o;
}
function scopeLeaf(c: unknown): boolean {
  if (!isObj(c) || !("left" in c) || c.optional === true) return false;
  if (!["eq", "in", "contains", "intersects"].includes(String(c.op))) return false;
  return (fieldOperand(c.left) && viewerOperand(c.right)) || (viewerOperand(c.left) && fieldOperand(c.right));
}
function resultScopeOk(where: Cond | undefined): boolean {
  if (!where) return false;
  if (scopeLeaf(where)) return true;
  return "all" in where && where.all.some((c) => scopeLeaf(c));
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

function effectOf(t: { effect?: ToolEffectLike }): ToolEffectLike {
  return t.effect ?? "destructive";
}

export function validateActions(input: unknown, deps: ValidateDeps): ValidateResult {
  const errors: ValidationError[] = [];
  if (!isObj(input)) return { ok: false, errors: [{ path: "", message: "actions is an object of action name to definition." }] };
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(input), "utf8");
  } catch {
    return { ok: false, errors: [{ path: "", message: "actions must be plain JSON." }] };
  }
  if (size > LIMITS.maxActionsBytes) errors.push({ path: "", message: `actions is ${size} bytes; the limit is ${LIMITS.maxActionsBytes} (64 KiB).` });
  const names = Object.keys(input);
  if (names.length === 0) errors.push({ path: "", message: "Define at least one action." });
  if (names.length > LIMITS.maxActions) errors.push({ path: "", message: `At most ${LIMITS.maxActions} actions per Space.` });

  const out: Actions = {};
  const tools = new Set<string>();
  const flags: Record<string, string[]> = {};

  for (const name of names) {
    if (!NAME_RE.test(name)) {
      errors.push({ path: name, message: "Action names match [a-z][a-z0-9_]{0,39}." });
      continue;
    }
    const raw = input[name];
    if (!isObj(raw)) {
      errors.push({ path: name, message: "An action is an object with steps." });
      continue;
    }
    unknownKeys(raw, ["description", "params", "when", "steps", "scope", "result"], name, errors);

    const actionStart = errors.length;
    const built: Record<string, unknown> = {};
    if (raw.description !== undefined) {
      if (typeof raw.description !== "string" || raw.description.length > LIMITS.maxDescription || CONTROL_RE.test(raw.description)) {
        errors.push({ path: `${name}.description`, message: `description is plain text of at most ${LIMITS.maxDescription} characters.` });
      } else built.description = raw.description;
    }
    const params = validateParams(raw.params, `${name}.params`, errors);
    if (raw.params !== undefined) built.params = params;

    if (raw.when !== undefined) {
      validateCond(raw.when, `${name}.when`, { context: "when", params, attributes: deps.attributes }, errors);
      built.when = raw.when;
    }

    // steps
    let tool: NonNullable<ReturnType<ValidateDeps["getTool"]>> | undefined;
    let args: Obj = {};
    let usesViewer = false;
    const steps = raw.steps;
    if (!Array.isArray(steps) || steps.length !== 1) {
      errors.push({ path: `${name}.steps`, message: "steps is a list of exactly one { tool, args } in this version." });
    } else if (!isObj(steps[0])) {
      errors.push({ path: `${name}.steps[0]`, message: "A step is { tool, args }." });
    } else {
      const sp = `${name}.steps[0]`;
      const step = steps[0];
      unknownKeys(step, ["tool", "args"], sp, errors);
      if (typeof step.tool !== "string") {
        errors.push({ path: `${sp}.tool`, message: "tool is the name of a registry tool." });
      } else {
        tool = deps.getTool(step.tool);
        if (!tool) errors.push({ path: `${sp}.tool`, message: `Unknown tool '${step.tool}'.` });
        else if (deps.isInternalIntegration(tool.integration)) errors.push({ path: `${sp}.tool`, message: `'${step.tool}' is an internal tool and cannot be used in an action.` });
        else if (tool.delegable === false) errors.push({ path: `${sp}.tool`, message: `'${step.tool}' cannot run with delegated access (delegable: false).` });
      }
      if (step.args !== undefined && !isObj(step.args)) {
        errors.push({ path: `${sp}.args`, message: "args is an object of the tool's top-level arguments." });
      } else {
        const rawArgs = (step.args ?? {}) as Obj;
        const ac: ArgCtx = { params, attributes: deps.attributes, errors, usesViewer: false };
        const shape = tool ? unwrapToObjectShape(tool.inputSchema) : null;
        const walked: [string, unknown][] = [];
        for (const k of Object.keys(rawArgs)) {
          if (k === "account") {
            errors.push({ path: `${sp}.args.account`, message: "A top-level 'account' argument is not allowed. Actions run as the pinned account." });
            continue;
          }
          if (k === "__proto__") {
            errors.push({ path: `${sp}.args.${k}`, message: "The key '__proto__' is not allowed." });
            continue;
          }
          if (shape && !Object.hasOwn(shape, k)) {
            errors.push({ path: `${sp}.args.${k}`, message: `'${k}' is not an argument of ${tool!.name}. Known arguments: ${Object.keys(shape).join(", ")}.` });
            continue;
          }
          walked.push([k, walkArg(rawArgs[k], `${sp}.args.${k}`, ac)]);
        }
        args = Object.fromEntries(walked);
        usesViewer = ac.usesViewer;

        // Parse against the tool schema with samples; pin defaults.
        if (tool && errors.length === actionStart) {
          const attempt = (stringify: boolean) => tool!.inputSchema.safeParse(sampleOf(args, params, deps.attributes, stringify));
          let r = attempt(false);
          if (!r.success && hasScalarParamRef(args, params)) {
            const r2 = attempt(true);
            if (r2.success || r2.error.issues.length < r.error.issues.length) r = r2;
          }
          if (!r.success) {
            for (const issue of r.error.issues) {
              errors.push({ path: `${sp}.args${issuePath(issue.path)}`, message: `Does not fit the input schema of ${tool.name}: ${issue.message}.` });
            }
          } else if (isObj(r.data)) {
            for (const k of Object.keys(r.data)) {
              if (!Object.hasOwn(args, k) && r.data[k] !== undefined && jsonSafe(r.data[k])) {
                args[k] = JSON.parse(JSON.stringify(r.data[k]));
              }
            }
          }
        }
        built.steps = [{ tool: typeof step.tool === "string" ? step.tool : "", args }];
        if (tool) tools.add(tool.name);
      }
    }

    // result and scope
    const effect = tool ? effectOf(tool) : undefined;
    let result: ResultDef | undefined;
    if (raw.result !== undefined) {
      result = validateResult(raw.result, `${name}.result`, { params, attributes: deps.attributes, args, errors });
      if (result) built.result = result;
    }
    const returnsData = !!result && ("rows" in result || "pick" in result);
    const scope = raw.scope;
    if (scope !== undefined) {
      if (scope !== "result" && scope !== "query" && scope !== "all_viewers") {
        errors.push({ path: `${name}.scope`, message: "scope is 'result', 'query' or 'all_viewers'." });
      } else if (!returnsData) {
        errors.push({ path: `${name}.scope`, message: "scope applies only to an action whose result returns rows or a picked object." });
      } else built.scope = scope;
    } else if (returnsData && (effect === "read" || (!!result && "rows" in result))) {
      errors.push({ path: `${name}.scope`, message: "A read action that returns data must state its scope: 'result' (rows filtered by a viewer comparison), 'query' (the query is scoped to the viewer) or 'all_viewers' (everyone who passes `when` sees the same data)." });
    }
    if (built.scope === "result") {
      if (!result || !("rows" in result)) {
        errors.push({ path: `${name}.scope`, message: "scope 'result' needs a rows result with a where that compares a $field with a $viewer value." });
      } else if (!resultScopeOk(result.where)) {
        errors.push({ path: `${name}.result.where`, message: "scope 'result' needs where to be a leaf (or an 'all' directly containing a leaf) that compares a $field with a $viewer reference using eq, in, contains or intersects, and is not optional." });
      }
    } else if (built.scope === "query" && !usesViewer && errors.length === actionStart) {
      errors.push({ path: `${name}.steps[0].args`, message: "scope 'query' needs at least one argument that is, or has a template slot from, a $viewer reference." });
    }

    // flags
    const f: string[] = [];
    if (raw.when === undefined) f.push("no_when");
    if (built.scope === "all_viewers") f.push("all_viewers");
    if (built.scope === "query" && refsParam(args)) f.push("param_in_query");
    if (effect && effect !== "read" && !(result && result.fail_if && result.fail_if.length > 0)) f.push("write_without_fail_if");
    if (Object.values(params).some((p) => p.type === "string")) f.push("free_text");
    flags[name] = f;

    out[name] = built as unknown as ActionDef;
  }

  if (errors.length > 0) return { ok: false, errors };
  const canonicalText = canonicalJson(out);
  const canonicalSize = Buffer.byteLength(canonicalText, "utf8");
  if (canonicalSize > LIMITS.maxActionsBytes) {
    return { ok: false, errors: [{ path: "", message: `actions is ${canonicalSize} bytes once defaults are filled in; the limit is ${LIMITS.maxActionsBytes} (64 KiB).` }] };
  }
  const canonical = JSON.parse(canonicalText) as Actions;
  return { ok: true, actions: canonical, tools: [...tools].sort(), flags };
}

