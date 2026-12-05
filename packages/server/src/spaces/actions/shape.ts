import { evalCond, evalCondFailClosed, getPath, parseDotPath, viewerValue, type CondEnv } from "./conditions";
import { LIMITS, type Cond, type ColType, type PickResult, type ResultDef, type RowsResult, type CheckResult } from "./types";

export type ShapeOutcome =
  | { ok: true; body: { rows: Record<string, unknown>[] } | { result: Record<string, unknown> } | { ok: true }; stats?: { scanned: number; returned: number }; compared?: Compared[] }
  | { ok: false; status: number; code: string; message: string };

/** Debug output for the owner preview: one viewer comparison of one scanned row. */
export interface Compared {
  field: string;
  row_value: string;
  viewer_value: string;
  /** Whether the filter's own typed comparison of the two values matched. */
  matches: boolean;
}
const COMPARED_ROWS = 5;
const COMPARED_CUT = 200;

function cut(v: unknown): string {
  const s = Array.isArray(v) ? v.join(", ") : v === null || v === undefined ? "" : typeof v === "object" ? "" : String(v);
  return s.length > COMPARED_CUT ? s.slice(0, COMPARED_CUT) : s;
}

/** The leaves of a top-level where that compare a $field with a $viewer reference. */
function viewerComparisons(where: Cond): { field: string; viewer: string; leaf: Cond }[] {
  const leaves: Cond[] = "all" in where ? where.all : "any" in where ? where.any : [where];
  const out: { field: string; viewer: string; leaf: Cond }[] = [];
  for (const l of leaves) {
    if (!("left" in l)) continue;
    const sides = [l.left, l.right];
    const f = sides.find((x) => x !== null && typeof x === "object" && !Array.isArray(x) && "$field" in x) as { $field: string } | undefined;
    const v = sides.find((x) => x !== null && typeof x === "object" && !Array.isArray(x) && "$viewer" in x) as { $viewer: string } | undefined;
    if (f && v) out.push({ field: f.$field, viewer: v.$viewer, leaf: l });
  }
  return out;
}

/** Fixed messages: nothing from the tool result is ever placed in one. */
const fail = (code: string, message: string): ShapeOutcome => ({ ok: false, status: 502, code, message });
const SHAPE = (m: string) => fail("RESULT_SHAPE", m);
const BIG = (m: string) => fail("RESULT_TOO_LARGE", m);

export function isPick(r: ResultDef): r is PickResult {
  return "pick" in r;
}
export function isRows(r: ResultDef): r is RowsResult {
  return "rows" in r;
}
export function isCheck(r: ResultDef): r is CheckResult {
  return !isPick(r) && !isRows(r);
}

function isScalarOrNull(v: unknown): boolean {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

export interface ShapeEnv extends Omit<CondEnv, "field" | "result"> {}

/** Column list of a rows result: name, type, and the path (object mode). */
export function columnsOf(def: RowsResult): { name: string; type: ColType; path?: string[] }[] {
  if (def.header) {
    return def.header.map((h) => (typeof h === "string" ? { name: h, type: "string" as ColType } : { name: h.name, type: h.type ?? "string" }));
  }
  return Object.entries(def.fields ?? {}).map(([name, f]) => {
    const path = typeof f === "string" ? f : f.path;
    return { name, type: (typeof f === "string" ? "string" : f.type ?? "string") as ColType, path: parseDotPath(path) ?? [] };
  });
}

/** True when any `fail_if` condition matches the raw result. */
export function failIfMatches(def: ResultDef, raw: unknown, env: ShapeEnv): boolean {
  for (const c of def.fail_if ?? []) {
    if (evalCondFailClosed(c, { ...env, result: raw })) return true;
  }
  return false;
}

/**
 * Turn a raw tool result into the response body. Fails closed: anything that
 * does not match the declaration is an error, never a partial answer. Error
 * messages are fixed strings.
 */
export function shapeResult(
  def: ResultDef,
  raw: unknown,
  env: ShapeEnv,
  args: Record<string, unknown>,
  opts: { explain?: boolean } = {}
): ShapeOutcome {
  if (failIfMatches(def, raw, env)) {
    return { ok: false, status: 502, code: "UPSTREAM_ERROR", message: "The integration returned an error." };
  }
  if (isCheck(def)) return { ok: true, body: { ok: true } };

  if (isPick(def)) {
    const out: [string, unknown][] = [];
    for (const [name, p] of Object.entries(def.pick)) {
      const segs = parseDotPath(p);
      if (!segs) return SHAPE("The result did not have the expected shape.");
      const v = getPath(raw, segs);
      if (v === undefined || !isScalarOrNull(v)) return SHAPE("The result did not have the expected shape.");
      out.push([name, v]);
    }
    return { ok: true, body: { result: Object.fromEntries(out) } };
  }

  // rows
  const rowsSegs = parseDotPath(def.rows);
  if (!rowsSegs) return SHAPE("The result did not have the expected shape.");
  const arr = getPath(raw, rowsSegs);
  if (!Array.isArray(arr)) return SHAPE("The result did not have the expected shape.");
  if (arr.length > LIMITS.maxScannedRows) return BIG("The result has too many rows.");

  const cols = columnsOf(def);
  const colType = new Map(cols.map((c) => [c.name, c.type] as const));
  let data: unknown[];
  // The tool's own page size counts every element it returned, header included.
  let rawCount = arr.length;
  let toRecord: (row: unknown) => Record<string, unknown> | null;

  if (def.header) {
    if (arr.length === 0) return SHAPE("The result did not have the expected shape.");
    const first = arr[0];
    if (!Array.isArray(first) || first.length < cols.length) return SHAPE("The result columns did not match the action definition.");
    // Exact, in order. Extra trailing header cells are a mismatch too: a moved column must not pass.
    if (first.length !== cols.length || cols.some((c, i) => first[i] !== c.name)) {
      return SHAPE("The result columns did not match the action definition.");
    }
    data = arr.slice(1);
    rawCount = arr.length;
    toRecord = (row) => {
      if (!Array.isArray(row)) return null;
      const rec: Record<string, unknown> = {};
      cols.forEach((c, i) => {
        Object.defineProperty(rec, c.name, { value: i < row.length ? row[i] : "", enumerable: true, writable: true, configurable: true });
      });
      return rec;
    };
  } else {
    data = arr;
    toRecord = (row) => {
      if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
      const rec: Record<string, unknown> = {};
      for (const c of cols) {
        const v = getPath(row, c.path ?? []);
        Object.defineProperty(rec, c.name, { value: v === undefined ? null : v, enumerable: true, writable: true, configurable: true });
      }
      return rec;
    };
  }

  // Truncation: the call may have hit the tool's own page size.
  if (def.limit_arg !== undefined) {
    const lim = Object.hasOwn(args, def.limit_arg) ? args[def.limit_arg] : undefined;
    if (typeof lim !== "number" || !Number.isSafeInteger(lim) || lim < 1) {
      return SHAPE("The result did not have the expected shape.");
    }
    if (rawCount >= lim) return fail("RESULT_TRUNCATED", "The result may be incomplete.");
  }

  const maxRows = def.max_rows ?? LIMITS.maxRowsDefault;
  const out: Record<string, unknown>[] = [];
  const compares = opts.explain && def.where ? viewerComparisons(def.where) : [];
  const compared: Compared[] = [];
  let seen = 0;
  for (const row of data) {
    const rec = toRecord(row);
    if (!rec) return SHAPE("The result did not have the expected shape.");
    if (compares.length > 0 && seen < COMPARED_ROWS) {
      for (const c of compares) {
        const matches = evalCond(c.leaf, {
          ...env,
          field: { get: (n) => (Object.hasOwn(rec, n) ? rec[n] : undefined), type: (n) => colType.get(n) ?? "string" },
        });
        compared.push({
          field: c.field,
          row_value: cut(Object.hasOwn(rec, c.field) ? rec[c.field] : undefined),
          viewer_value: cut(viewerValue(env as CondEnv, c.viewer)),
          matches,
        });
      }
    }
    seen++;
    if (def.where) {
      const keep = evalCond(def.where, {
        ...env,
        field: { get: (n) => (Object.hasOwn(rec, n) ? rec[n] : undefined), type: (n) => colType.get(n) ?? "string" },
      });
      if (!keep) continue;
    }
    const sel: [string, unknown][] = [];
    for (const name of def.select) {
      const v = Object.hasOwn(rec, name) ? rec[name] : undefined;
      if (v !== undefined && !isScalarOrNull(v)) return SHAPE("The result did not have the expected shape.");
      sel.push([name, v === undefined ? null : v]);
    }
    out.push(Object.fromEntries(sel));
    if (out.length > maxRows) return BIG("The result has too many rows.");
  }
  return { ok: true, body: { rows: out }, stats: { scanned: data.length, returned: out.length }, ...(opts.explain ? { compared } : {}) };
}
