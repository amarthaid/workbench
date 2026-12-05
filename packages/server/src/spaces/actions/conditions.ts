import { BLOCKED_SEGMENTS, LIMITS, type ColType, type Cond, type CondOp, type Leaf, type Operand, type ParamDef } from "./types";
import { normaliseEmail } from "./params";

export interface ValidationError {
  path: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Paths (own properties only, never the prototype chain)
// ---------------------------------------------------------------------------

/** Split a dot path. "" is the root (empty list). null when a segment is empty or blocked. */
export function parseDotPath(path: string): string[] | null {
  if (typeof path !== "string") return null;
  if (path === "") return [];
  const segs = path.split(".");
  if (segs.length > 10) return null;
  for (const s of segs) {
    if (s === "" || s.length > 100 || BLOCKED_SEGMENTS.has(s) || /[\u0000-\u001f\u007f]/.test(s)) return null;
  }
  return segs;
}

export function getPath(obj: unknown, segs: readonly string[]): unknown {
  let cur = obj;
  for (const key of segs) {
    if (BLOCKED_SEGMENTS.has(key)) return undefined;
    if (cur == null || typeof cur !== "object" || !Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export interface CondEnv {
  viewer: {
    id: string;
    email: string | null;
    domain: string | null;
    groups: string[];
    attrs: Record<string, string | string[]>;
  };
  params: Record<string, unknown>;
  paramDefs?: Record<string, ParamDef>;
  /** where: the current row. */
  field?: { get(name: string): unknown; type(name: string): ColType };
  /** fail_if: the raw tool result. */
  result?: unknown;
}

type Tri = boolean | null; // null: unknown (a missing or unusable operand)

export function viewerValue(env: CondEnv, path: string): unknown {
  switch (path) {
    case "id":
      return env.viewer.id;
    case "email":
      return env.viewer.email;
    case "domain":
      return env.viewer.domain;
    case "groups":
      return env.viewer.groups;
  }
  if (path.startsWith("attrs.")) {
    const key = path.slice(6);
    return Object.hasOwn(env.viewer.attrs, key) ? env.viewer.attrs[key] : undefined;
  }
  return undefined;
}

function rawOperand(op: Operand, env: CondEnv): unknown {
  if (op !== null && typeof op === "object" && !Array.isArray(op)) {
    if ("$viewer" in op) return viewerValue(env, op.$viewer);
    if ("$param" in op) return Object.hasOwn(env.params, op.$param) ? env.params[op.$param] : undefined;
    if ("$field" in op) return env.field?.get(op.$field);
    if ("$result" in op) {
      const segs = parseDotPath(op.$result);
      return segs ? getPath(env.result, segs) : undefined;
    }
    return undefined;
  }
  return op;
}

const TYPE_RANK: ColType[] = ["email", "number", "boolean"];

function typeOf(op: Operand, env: CondEnv): ColType {
  if (op !== null && typeof op === "object" && !Array.isArray(op)) {
    if ("$viewer" in op) return op.$viewer === "email" ? "email" : "string";
    if ("$param" in op) {
      const def = env.paramDefs && Object.hasOwn(env.paramDefs, op.$param) ? env.paramDefs[op.$param] : undefined;
      if (!def) return "string";
      if (def.type === "email") return "email";
      if (def.type === "integer" || def.type === "number") return "number";
      if (def.type === "boolean") return "boolean";
      return "string";
    }
    if ("$field" in op) return env.field?.type(op.$field) ?? "string";
  }
  return "string";
}

function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

const NUM_RE = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** Comparable form of a scalar under a type; undefined when it does not parse. */
function norm(v: unknown, t: ColType): string | number | boolean | undefined {
  if (!isScalar(v)) return undefined;
  switch (t) {
    case "email":
      return typeof v === "string" ? normaliseEmail(v) : undefined;
    case "number": {
      if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
      if (typeof v === "string" && NUM_RE.test(v)) return Number(v);
      return undefined;
    }
    case "boolean": {
      if (typeof v === "boolean") return v;
      if (typeof v === "string") {
        const s = v.toLowerCase();
        if (s === "true") return true;
        if (s === "false") return false;
      }
      return undefined;
    }
    default:
      return String(v);
  }
}

function present(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v !== "";
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

function evalLeaf(leaf: Leaf, env: CondEnv): Tri {
  const lv = rawOperand(leaf.left, env);
  if (leaf.op === "exists") return present(lv); // presence is the question: missing is a definite false
  const rv = leaf.right === undefined ? undefined : rawOperand(leaf.right, env);
  if (lv === undefined || lv === null || rv === undefined || rv === null) return null;

  const tl = typeOf(leaf.left, env);
  const tr = typeOf(leaf.right as Operand, env);
  let t: ColType = "string";
  if (tl !== "string" && tr !== "string" && tl !== tr) return null;
  for (const c of TYPE_RANK) if (tl === c || tr === c) { t = c; break; }

  switch (leaf.op) {
    case "eq":
    case "ne": {
      if (!isScalar(lv) || !isScalar(rv)) return null;
      const a = norm(lv, t);
      const b = norm(rv, t);
      if (a === undefined || b === undefined) return null;
      return leaf.op === "eq" ? a === b : a !== b;
    }
    case "in": {
      if (!isScalar(lv) || !Array.isArray(rv)) return null;
      const a = norm(lv, t);
      if (a === undefined) return null;
      return rv.some((x) => norm(x, t) === a);
    }
    case "contains": {
      if (!Array.isArray(lv) || !isScalar(rv)) return null;
      const b = norm(rv, t);
      if (b === undefined) return null;
      return lv.some((x) => norm(x, t) === b);
    }
    case "intersects": {
      if (!Array.isArray(lv) || !Array.isArray(rv)) return null;
      const set = new Set(lv.map((x) => norm(x, t)).filter((x) => x !== undefined));
      return rv.some((x) => {
        const n = norm(x, t);
        return n !== undefined && set.has(n);
      });
    }
  }
  return null;
}

function isLeaf(c: Cond): c is Leaf {
  return "left" in c;
}

function evalTri(c: Cond, env: CondEnv, top: boolean): Tri {
  if (isLeaf(c)) return evalLeaf(c, env);
  if ("not" in c) {
    const r = evalTri(c.not, env, false);
    return r === null ? null : !r;
  }
  if ("all" in c) {
    let unknown = false;
    for (const child of c.all) {
      // An optional leaf whose param is absent is removed (top-level all only).
      if (top && isLeaf(child) && child.optional && leafHasAbsentParam(child, env)) continue;
      const r = evalTri(child, env, false);
      if (r === false) return false;
      if (r === null) unknown = true;
    }
    return unknown ? null : true;
  }
  if ("any" in c) {
    let unknown = false;
    for (const child of c.any) {
      const r = evalTri(child, env, false);
      if (r === true) return true;
      if (r === null) unknown = true;
    }
    return unknown ? null : false;
  }
  return null;
}

function leafParams(leaf: Leaf): string[] {
  const out: string[] = [];
  for (const o of [leaf.left, leaf.right]) {
    if (o !== null && typeof o === "object" && !Array.isArray(o) && "$param" in o) out.push(o.$param);
  }
  return out;
}

function leafHasAbsentParam(leaf: Leaf, env: CondEnv): boolean {
  return leafParams(leaf).some((p) => !Object.hasOwn(env.params, p) || env.params[p] === undefined);
}

/**
 * True only when the condition is definitely true. A leaf with a missing,
 * null or unparseable operand is unknown, and unknown stays unknown through
 * `not`, `all` and `any`, so absence never turns into a match.
 */
export function evalCond(cond: Cond, env: CondEnv): boolean {
  return evalTri(cond, env, true) === true;
}

/**
 * fail_if: true unless the condition is definitely false. A missing, null or
 * unparseable operand is unknown and counts as a match, so a result that does
 * not look the way the definition expects fails the call instead of passing.
 * `exists` keeps its definite true/false.
 */
export function evalCondFailClosed(cond: Cond, env: CondEnv): boolean {
  return evalTri(cond, env, true) !== false;
}

// ---------------------------------------------------------------------------
// Validation (deploy time)
// ---------------------------------------------------------------------------

export type CondContext = "when" | "where" | "fail_if";

export interface CondValidateCtx {
  context: CondContext;
  params: Record<string, ParamDef>;
  attributes: ReadonlyMap<string, { type: "string" | "string[]" }>;
  /** where: column name to type. */
  columns?: ReadonlyMap<string, ColType>;
}

interface OperandInfo {
  kind: "scalar" | "list" | "any";
  viewerGroups: boolean;
  viewerRef: boolean;
  fieldRef: boolean;
  optionalParam: boolean;
  literalStrings: string[];
}

const OPS: ReadonlySet<string> = new Set<CondOp>(["eq", "ne", "in", "contains", "intersects", "exists"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Validate a viewer path; returns the kind or an error message. */
export function viewerPathKind(
  path: unknown,
  attributes: ReadonlyMap<string, { type: "string" | "string[]" }>
): { kind: "scalar" | "list" } | { error: string } {
  if (typeof path !== "string") return { error: "$viewer must be a string path" };
  if (path === "id" || path === "email" || path === "domain") return { kind: "scalar" };
  if (path === "groups") return { kind: "list" };
  if (path.startsWith("attrs.")) {
    const key = path.slice(6);
    const def = attributes.has(key) ? attributes.get(key) : undefined;
    if (!def) return { error: `Unknown viewer attribute '${key}'. Declare it in Admin > Identity first.` };
    return { kind: def.type === "string[]" ? "list" : "scalar" };
  }
  return { error: `Unknown viewer path '${path}'. Use id, email, domain, groups or attrs.<declared key>.` };
}

function validateOperand(
  op: unknown,
  path: string,
  ctx: CondValidateCtx,
  errors: ValidationError[]
): OperandInfo | null {
  const info: OperandInfo = { kind: "scalar", viewerGroups: false, viewerRef: false, fieldRef: false, optionalParam: false, literalStrings: [] };
  if (typeof op === "string") {
    if (op.length > 256) { errors.push({ path, message: "A literal string may be at most 256 characters." }); return null; }
    info.literalStrings = [op];
    return info;
  }
  if (typeof op === "number") {
    if (!Number.isFinite(op)) { errors.push({ path, message: "A literal number must be finite." }); return null; }
    return info;
  }
  if (typeof op === "boolean") return info;
  if (Array.isArray(op)) {
    if (op.length === 0 || op.length > 50 || op.some((x) => typeof x !== "string" || x.length > 256)) {
      errors.push({ path, message: "A literal list holds 1 to 50 strings of at most 256 characters." });
      return null;
    }
    info.kind = "list";
    info.literalStrings = op as string[];
    return info;
  }
  if (!isPlainObject(op)) {
    errors.push({ path, message: "An operand is a literal (string, number, boolean, list of strings) or one of {$viewer}, {$param}, {$field}, {$result}." });
    return null;
  }
  const keys = Object.keys(op);
  if (keys.length !== 1 || !["$viewer", "$param", "$field", "$result"].includes(keys[0])) {
    errors.push({ path, message: "An operand object has exactly one key: $viewer, $param, $field or $result." });
    return null;
  }
  const key = keys[0];
  const v = op[key];
  const allowed: Record<CondContext, string[]> = {
    when: ["$viewer", "$param"],
    where: ["$viewer", "$param", "$field"],
    fail_if: ["$viewer", "$param", "$result"],
  };
  if (!allowed[ctx.context].includes(key)) {
    errors.push({ path, message: `${key} is not allowed in ${ctx.context}. Allowed here: ${allowed[ctx.context].join(", ")} and literals.` });
    return null;
  }
  if (key === "$viewer") {
    const r = viewerPathKind(v, ctx.attributes);
    if ("error" in r) { errors.push({ path: `${path}.$viewer`, message: r.error }); return null; }
    info.kind = r.kind;
    info.viewerRef = true;
    info.viewerGroups = v === "groups";
    return info;
  }
  if (key === "$param") {
    if (typeof v !== "string" || !Object.hasOwn(ctx.params, v)) {
      errors.push({ path: `${path}.$param`, message: `Unknown param '${String(v)}'. Declare it under params first.` });
      return null;
    }
    info.optionalParam = ctx.params[v].optional === true;
    return info;
  }
  if (key === "$field") {
    if (typeof v !== "string" || !ctx.columns || !ctx.columns.has(v)) {
      errors.push({ path: `${path}.$field`, message: `Unknown field '${String(v)}'. It must be a name listed in header or fields.` });
      return null;
    }
    info.fieldRef = true;
    return info;
  }
  // $result
  if (typeof v !== "string" || parseDotPath(v) === null || v === "") {
    errors.push({ path: `${path}.$result`, message: "$result needs a dot path into the tool result (no empty, __proto__, constructor or prototype segments)." });
    return null;
  }
  info.kind = "any";
  return info;
}

interface Counter {
  leaves: number;
}

function validateNode(
  node: unknown,
  path: string,
  ctx: CondValidateCtx,
  errors: ValidationError[],
  depth: number,
  counter: Counter,
  allowOptional: boolean
): void {
  if (!isPlainObject(node)) {
    errors.push({ path, message: "A condition is an object: { all }, { any }, { not } or a leaf { left, op, right }." });
    return;
  }
  const keys = Object.keys(node);
  const comb = keys.filter((k) => k === "all" || k === "any" || k === "not");
  if (comb.length > 0) {
    if (keys.length !== 1) {
      errors.push({ path, message: "A combinator object has exactly one key: all, any or not." });
      return;
    }
    if (depth + 1 > LIMITS.maxCondDepth) {
      errors.push({ path, message: `Conditions may nest at most ${LIMITS.maxCondDepth} levels.` });
      return;
    }
    const k = comb[0];
    if (k === "not") {
      validateNode(node.not, `${path}.not`, ctx, errors, depth + 1, counter, false);
      return;
    }
    const list = node[k];
    if (!Array.isArray(list) || list.length === 0 || list.length > LIMITS.maxCondLeaves) {
      errors.push({ path: `${path}.${k}`, message: `${k} is a list of 1 to ${LIMITS.maxCondLeaves} conditions.` });
      return;
    }
    list.forEach((child, i) =>
      validateNode(child, `${path}.${k}[${i}]`, ctx, errors, depth + 1, counter, k === "all" && depth === 0)
    );
    return;
  }

  // leaf
  counter.leaves += 1;
  if (counter.leaves === LIMITS.maxCondLeaves + 1) {
    errors.push({ path, message: `A condition may have at most ${LIMITS.maxCondLeaves} leaves.` });
  }
  for (const k of keys) {
    if (!["left", "op", "right", "optional"].includes(k)) {
      errors.push({ path: `${path}.${k}`, message: `Unknown key '${k}' in a condition leaf. Allowed: left, op, right, optional.` });
    }
  }
  if (typeof node.op !== "string" || !OPS.has(node.op)) {
    errors.push({ path: `${path}.op`, message: "op must be one of eq, ne, in, contains, intersects, exists." });
    return;
  }
  if (!("left" in node)) {
    errors.push({ path: `${path}.left`, message: "A leaf needs a left operand." });
    return;
  }
  const op = node.op as CondOp;
  const left = validateOperand(node.left, `${path}.left`, ctx, errors);
  let right: OperandInfo | null = null;
  if (op === "exists") {
    if ("right" in node) errors.push({ path: `${path}.right`, message: "exists takes no right operand." });
  } else if (!("right" in node)) {
    errors.push({ path: `${path}.right`, message: `${op} needs a right operand.` });
  } else {
    right = validateOperand(node.right, `${path}.right`, ctx, errors);
  }
  if (!left || (op !== "exists" && !right)) return;

  const want: Record<string, ["scalar" | "list", "scalar" | "list"]> = {
    eq: ["scalar", "scalar"],
    ne: ["scalar", "scalar"],
    in: ["scalar", "list"],
    contains: ["list", "scalar"],
    intersects: ["list", "list"],
  };
  if (op !== "exists") {
    const [wl, wr] = want[op];
    if (left.kind !== "any" && left.kind !== wl) {
      errors.push({ path: `${path}.left`, message: `${op} needs a ${wl} on the left, this is a ${left.kind}.` });
    }
    if (right && right.kind !== "any" && right.kind !== wr) {
      errors.push({ path: `${path}.right`, message: `${op} needs a ${wr} on the right, this is a ${right.kind}.` });
    }
    // A literal compared with viewer.groups must carry its source prefix.
    for (const [a, b, bp] of [[left, right, "right"], [right, left, "left"]] as const) {
      if (a && b && a.viewerGroups) {
        for (const s of b.literalStrings) {
          if (!s.startsWith("idp:") && !s.startsWith("wb:")) {
            errors.push({ path: `${path}.${bp}`, message: `A literal compared with viewer groups must start with 'idp:' or 'wb:' (got a value without a prefix).` });
            break;
          }
        }
      }
    }
  }

  // optional leaves
  const optionalParams = [left, right].filter((x): x is OperandInfo => !!x && x.optionalParam);
  const hasViewer = !!left.viewerRef || !!right?.viewerRef;
  if (node.optional !== undefined && typeof node.optional !== "boolean") {
    errors.push({ path: `${path}.optional`, message: "optional must be true or false." });
  } else if (node.optional === true) {
    if (!allowOptional) {
      errors.push({ path: `${path}.optional`, message: "optional is allowed only directly inside a top-level 'all', never under 'any' or 'not'." });
    } else if (hasViewer) {
      errors.push({ path: `${path}.optional`, message: "An optional leaf may not reference $viewer." });
    } else if (optionalParams.length === 0) {
      errors.push({ path: `${path}.optional`, message: "optional is only for a leaf that references a param declared optional." });
    }
  } else if (optionalParams.length > 0) {
    errors.push({ path, message: "A param declared optional may be used only in a leaf marked \"optional\": true." });
  }
}

/** Validate a condition tree. Errors are appended to `errors`. */
export function validateCond(cond: unknown, path: string, ctx: CondValidateCtx, errors: ValidationError[]): void {
  validateNode(cond, path, ctx, errors, 0, { leaves: 0 }, false);
}

