import type { ParamDef } from "./types";

export type ParamsResult =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; param: string; message: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EMAIL_RE = /^[a-z0-9._+-]+@[a-z0-9.-]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;

export function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** trim, lowercase, NFC: the one email normal form. */
export function normaliseEmail(s: string): string {
  return s.trim().toLowerCase().normalize("NFC");
}

function check(def: ParamDef, v: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  const bad = (message: string) => ({ ok: false as const, message });
  switch (def.type) {
    case "string":
      if (typeof v !== "string") return bad("must be a string");
      if (v.length > def.maxLength) return bad(`must be at most ${def.maxLength} characters`);
      return { ok: true, value: v };
    case "integer":
    case "number": {
      if (typeof v !== "number") return bad(`must be a ${def.type}`);
      if (def.type === "integer" ? !Number.isSafeInteger(v) : !Number.isFinite(v)) return bad(`must be a ${def.type}`);
      if (def.min !== undefined && v < def.min) return bad(`must be at least ${def.min}`);
      if (def.max !== undefined && v > def.max) return bad(`must be at most ${def.max}`);
      return { ok: true, value: v };
    }
    case "boolean":
      return typeof v === "boolean" ? { ok: true, value: v } : bad("must be a boolean");
    case "enum":
      return typeof v === "string" && def.values.includes(v) ? { ok: true, value: v } : bad("is not one of the allowed values");
    case "uuid":
      return typeof v === "string" && UUID_RE.test(v) ? { ok: true, value: v.toLowerCase() } : bad("must be a UUID");
    case "date": {
      const m = typeof v === "string" ? DATE_RE.exec(v) : null;
      return m && isRealDate(+m[1], +m[2], +m[3]) ? { ok: true, value: v } : bad("must be a date as YYYY-MM-DD");
    }
    case "datetime": {
      const m = typeof v === "string" ? DATETIME_RE.exec(v) : null;
      if (!m) return bad("must be an RFC 3339 date and time with an offset or Z");
      const [h, mi, s] = [+m[4], +m[5], +m[6]];
      const offOk = m[8] === "Z" || (+m[10] <= 23 && +m[11] <= 59);
      if (!isRealDate(+m[1], +m[2], +m[3]) || h > 23 || mi > 59 || s > 59 || !offOk) {
        return bad("must be an RFC 3339 date and time with an offset or Z");
      }
      return { ok: true, value: v };
    }
    case "id":
      return typeof v === "string" && ID_RE.test(v) ? { ok: true, value: v } : bad("must be 1 to 64 letters, digits, underscores or hyphens");
    case "email": {
      if (typeof v !== "string") return bad("must be an email address");
      const e = normaliseEmail(v);
      return e.length <= 254 && EMAIL_RE.test(e) ? { ok: true, value: e } : bad("must be an email address");
    }
  }
}

/**
 * Validate and normalise page-supplied params against the declaration.
 * Unknown, missing (non-optional) or ill-typed params fail; the error names
 * the param but never echoes its value.
 */
export function normaliseParams(defs: Record<string, ParamDef> | undefined, input: unknown): ParamsResult {
  const decl = defs ?? {};
  let raw: Record<string, unknown> = {};
  if (input !== undefined && input !== null) {
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, param: "", message: "params must be an object" };
    }
    raw = input as Record<string, unknown>;
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(decl, key)) return { ok: false, param: key, message: `Unknown param '${key}'.` };
  }
  const values: Record<string, unknown> = {};
  for (const name of Object.keys(decl)) {
    const def = decl[name];
    if (!Object.hasOwn(raw, name) || raw[name] === undefined) {
      if (def.optional) continue;
      return { ok: false, param: name, message: `Param '${name}' is required.` };
    }
    const r = check(def, raw[name]);
    if (!r.ok) return { ok: false, param: name, message: `Param '${name}' ${r.message}.` };
    values[name] = r.value;
  }
  return { ok: true, values };
}

