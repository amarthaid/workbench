import { randomUUID } from "node:crypto";
import type { ActionViewer, EscapeKind, ParamDef, Quote } from "./types";

export const SLOT_RE = /^[A-Za-z0-9_.@+:-]{1,128}$/;
/** Enum values the owner pinned may also contain spaces. */
export const ENUM_SLOT_RE = /^[A-Za-z0-9_.@+: -]{1,128}$/;
const MARKER_RE = /\{\{([a-z][a-z0-9_]{0,39})\}\}/g;

export function escapeFormula(s: string): string {
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}
export function escapeSlack(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeWith(kind: EscapeKind, s: string): string {
  return kind === "formula" ? escapeFormula(s) : escapeSlack(s);
}

/** Plain decimal text for a number, or null (NaN, Infinity, exponent form). */
export function plainDecimal(n: number): string | null {
  if (!Number.isFinite(n)) return null;
  const s = String(n);
  return /e/i.test(s) ? null : s;
}

export interface ResolveEnv {
  viewer: ActionViewer;
  params: Record<string, unknown>;
  paramDefs?: Record<string, ParamDef>;
  /** The tool's `textSink` hint. */
  textSink?: EscapeKind;
  now?: () => Date;
  uuid?: () => string;
  /** Pass numbers and booleans derived from params as strings (tool schema takes strings). */
  stringifyScalars?: boolean;
}

export type ResolveResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; kind: "denied"; message: string }
  | { ok: false; kind: "params"; param: string; message: string };

class Fail extends Error {
  constructor(public readonly info: Exclude<ResolveResult, { ok: true }>) {
    super(info.message);
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function viewerRaw(viewer: ActionViewer, path: string): unknown {
  switch (path) {
    case "id":
      return viewer.id;
    case "email":
      return viewer.email;
    case "domain":
      return viewer.domain;
    case "groups":
      return viewer.groups;
  }
  if (path.startsWith("attrs.")) {
    const key = path.slice(6);
    return Object.hasOwn(viewer.attrs, key) ? viewer.attrs[key] : undefined;
  }
  return undefined;
}

function escapeValue(v: unknown, kinds: EscapeKind[]): unknown {
  if (kinds.length === 0) return v;
  if (typeof v === "string") return kinds.reduce((s, k) => escapeWith(k, s), v);
  if (Array.isArray(v)) return v.map((x) => escapeValue(x, kinds));
  return v;
}

function kindsFor(ref: Record<string, unknown>, env: ResolveEnv): EscapeKind[] {
  const out: EscapeKind[] = [];
  if (env.textSink) out.push(env.textSink);
  const e = ref.escape;
  if ((e === "formula" || e === "slack") && !out.includes(e)) out.push(e);
  return out;
}

function renderSlot(
  slot: { from: Record<string, unknown>; quote: Quote },
  name: string,
  env: ResolveEnv
): string {
  let text: string;
  if ("$viewer" in slot.from) {
    const v = viewerRaw(env.viewer, String(slot.from.$viewer));
    if (typeof v !== "string" || !SLOT_RE.test(v)) {
      throw new Fail({ ok: false, kind: "denied", message: `Viewer value for '${name}' cannot be used here.` });
    }
    text = v;
  } else {
    const pname = String(slot.from.$param);
    const raw = Object.hasOwn(env.params, pname) ? env.params[pname] : undefined;
    const def = env.paramDefs && Object.hasOwn(env.paramDefs, pname) ? env.paramDefs[pname] : undefined;
    let s: string | null = null;
    if (typeof raw === "string") s = raw;
    else if (typeof raw === "number") s = plainDecimal(raw);
    else if (typeof raw === "boolean") s = String(raw);
    const re = def?.type === "enum" ? ENUM_SLOT_RE : SLOT_RE;
    if (s === null || !re.test(s)) {
      throw new Fail({ ok: false, kind: "params", param: pname, message: `Param '${pname}' contains characters that are not allowed here.` });
    }
    text = s;
  }
  if (slot.quote === "single") return `'${text}'`;
  if (slot.quote === "double") return `"${text}"`;
  return text;
}

function resolveValue(v: unknown, env: ResolveEnv): unknown {
  if (Array.isArray(v)) return v.map((x) => resolveValue(x, env));
  if (!isObj(v)) return v;

  if ("$viewer" in v) {
    const raw = viewerRaw(env.viewer, String(v.$viewer));
    if (raw === undefined || raw === null) {
      throw new Fail({ ok: false, kind: "denied", message: `Viewer value '${String(v.$viewer)}' is not set.` });
    }
    return escapeValue(Array.isArray(raw) ? [...raw] : raw, kindsFor(v, env));
  }
  if ("$param" in v) {
    const name = String(v.$param);
    const raw = Object.hasOwn(env.params, name) ? env.params[name] : undefined;
    if (raw === undefined) {
      throw new Fail({ ok: false, kind: "params", param: name, message: `Param '${name}' is required.` });
    }
    if (typeof raw === "number" || typeof raw === "boolean") {
      if (!env.stringifyScalars) return raw;
      const s = typeof raw === "number" ? plainDecimal(raw) : String(raw);
      if (s === null) throw new Fail({ ok: false, kind: "params", param: name, message: `Param '${name}' cannot be written as plain text.` });
      return s; // never escaped: it is a number or boolean
    }
    return escapeValue(raw, kindsFor(v, env));
  }
  if ("$gen" in v) {
    if (v.$gen === "uuid") return (env.uuid ?? randomUUID)();
    if (v.$gen === "now") return (env.now ? env.now() : new Date()).toISOString();
    throw new Fail({ ok: false, kind: "denied", message: "Unsupported generator." });
  }
  if ("$template" in v) {
    const text = String(v.$template);
    const slots = isObj(v.slots) ? v.slots : {};
    // One pass: output is built by concatenation, a rendered value is never rescanned.
    let out = "";
    let last = 0;
    MARKER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MARKER_RE.exec(text)) !== null) {
      out += text.slice(last, m.index);
      const slot = Object.hasOwn(slots, m[1]) ? slots[m[1]] : undefined;
      if (!isObj(slot) || !isObj(slot.from)) {
        throw new Fail({ ok: false, kind: "denied", message: `Template slot '${m[1]}' is not defined.` });
      }
      out += renderSlot({ from: slot.from, quote: slot.quote as Quote }, m[1], env);
      last = m.index + m[0].length;
    }
    out += text.slice(last);
    // A slot value leading the string is the only way a derived value can start it.
    if (env.textSink === "formula" && text.startsWith("{{")) out = escapeFormula(out);
    return out;
  }
  // Literal object: own keys only, defined (never assigned) so "__proto__" stays data.
  const entries: [string, unknown][] = [];
  for (const key of Object.keys(v)) entries.push([key, resolveValue(v[key], env)]);
  return Object.fromEntries(entries);
}

/** Resolve a step's arguments for one call. Never throws. */
export function resolveArgs(args: Record<string, unknown>, env: ResolveEnv): ResolveResult {
  try {
    return { ok: true, args: resolveValue(args, env) as Record<string, unknown> };
  } catch (e) {
    if (e instanceof Fail) return e.info;
    throw e;
  }
}
