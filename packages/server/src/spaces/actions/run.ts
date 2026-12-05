import { evalCond } from "./conditions";
import { normaliseParams } from "./params";
import { resolveArgs } from "./resolve";
import { shapeResult } from "./shape";
import {
  ERROR_STATUS,
  LIMITS,
  type ActionDef,
  type ActionErrorCode,
  type ActionOutcome,
  type ActionTool,
  type ActionViewer,
  type Executor,
  type ParamDef,
} from "./types";

export type { ActionOutcome, Executor, ActionViewer };

function err(code: ActionErrorCode, message: string, param?: string): ActionOutcome {
  return { ok: false, status: ERROR_STATUS[code], code, message, ...(param !== undefined ? { param } : {}) };
}

const DENIED = "This action is not available.";
const UPSTREAM = "The integration returned an error.";

type PrecheckInput = {
  viewer: ActionViewer;
  params: unknown;
  skipWhen?: boolean;
  tool: ActionTool;
  now?: () => Date;
  uuid?: () => string;
  /** Owner preview only: also return the compared values. Never set by the public route. */
  explain?: boolean;
};

type Prechecked =
  | { ok: true; args: Record<string, unknown>; paramValues: Record<string, unknown>; paramDefs: Record<string, ParamDef> }
  | { ok: false; status: number; code: string; message: string; param?: string };

/**
 * The steps of runAction that run before the tool is called: `when`, params and
 * argument resolution. Nothing is executed. Returns the same failure outcomes
 * as runAction, so a route can refuse (and ask nothing of the viewer) before it
 * asks for confirmation.
 */
export function precheckAction(def: ActionDef, input: PrecheckInput): Prechecked {
  const { viewer, tool } = input;
  const paramDefs = def.params ?? {};

  // Params are normalised first but reported after `when`, so a viewer who
  // fails `when` learns nothing about the params.
  const p = normaliseParams(paramDefs, input.params);
  const condEnv = { viewer, params: p.ok ? p.values : {}, paramDefs };
  if (def.when && !input.skipWhen && !evalCond(def.when, condEnv)) return err("ACTION_DENIED", DENIED) as Prechecked;
  if (!p.ok) return err("INVALID_PARAMS", p.message, p.param) as Prechecked;

  const step = def.steps[0];
  const base = { viewer, params: p.values, paramDefs, textSink: tool.textSink, now: input.now, uuid: input.uuid };
  let r = resolveArgs(step.args, base);
  if (r.ok && !tool.inputSchema.safeParse(r.args).success) {
    // The tool may take numbers as strings; try that form before giving up.
    const alt = resolveArgs(step.args, { ...base, stringifyScalars: true });
    if (alt.ok && tool.inputSchema.safeParse(alt.args).success) r = alt;
  }
  if (!r.ok) {
    return (r.kind === "denied" ? err("ACTION_DENIED", DENIED) : err("INVALID_PARAMS", r.message, r.param)) as Prechecked;
  }
  return { ok: true, args: r.args, paramValues: p.values, paramDefs };
}

/**
 * Run one action for one viewer: `when`, params, argument resolution, the
 * tool call (through `execute`) and result shaping. Access, consent, rate
 * limits, identity freshness, confirmation and audit belong to the route.
 */
export async function runAction(def: ActionDef, input: PrecheckInput & { execute: Executor }): Promise<ActionOutcome> {
  const { viewer, tool } = input;
  const pre = precheckAction(def, input);
  if (!pre.ok) return pre;
  const { args, paramDefs } = pre;
  const pvalues = pre.paramValues;

  let res;
  try {
    res = await input.execute(tool.name, args);
  } catch {
    return err("UPSTREAM_ERROR", UPSTREAM);
  }
  if ("error" in res) {
    if (res.error === "NOT_CONNECTED") {
      return err("NOT_CONNECTED", typeof res.message === "string" && res.message ? res.message : "The integration is not connected.");
    }
    return err("UPSTREAM_ERROR", UPSTREAM);
  }

  const raw = res.result;
  let size: number;
  try {
    size = raw === undefined ? 0 : JSON.stringify(raw)?.length ?? 0;
  } catch {
    return err("RESULT_SHAPE", "The result did not have the expected shape.");
  }
  if (size > LIMITS.maxRawBytes) return err("RESULT_TOO_LARGE", "The result is too large.");

  if (!def.result) return { ok: true, body: { ok: true } };
  const shaped = shapeResult(def.result, raw, { viewer, params: pvalues, paramDefs }, args, { explain: input.explain });
  if (!shaped.ok) return { ok: false, status: shaped.status, code: shaped.code, message: shaped.message };
  return { ok: true, body: shaped.body, ...(shaped.stats ? { stats: shaped.stats } : {}), ...(shaped.compared ? { compared: shaped.compared } : {}) };
}
