import { randomBytes, randomUUID } from "node:crypto";
import { currentAuditContext, runWithAuditContext } from "../../audit/context";
import { listAttributeDefs } from "../../identity/attributes";
import { executeSingle } from "../../mcp/meta-tools";
import { effectOf } from "@a-workbench/shared";
import { registry } from "../../plugins/registry";
import { viewerAccountFor } from "../pins";
import type { Space } from "../store";
import { canonicalJson } from "./canonical";
import { runAction } from "./run";
import { LIMITS, type ActionDef, type ActionViewer, type Executor, type ParamDef } from "./types";

// The canary (spec section 4, "Enabling delegation"): every `scope: "query"`
// read action runs as a viewer who does not exist, once for every combination
// of its enum and boolean param values (at most 16 runs) and once with every
// optional param omitted. If any run returns rows, its query does not restrict
// rows to the viewer, so delegation is not enabled.

export interface CanaryReport {
  checked: string[];
  unchecked: { action: string; reason: string }[];
  failed: { action: string; rows: number }[];
}

export const MAX_CANARY_RUNS = 16;

let timeoutMs = 20_000;
/** Test hook: shorten the per-call bound. */
export function _setCanaryTimeoutForTest(ms: number | null): void {
  timeoutMs = ms ?? 20_000;
}

let deadlineMs = 60_000;
/** Test hook: shorten the overall bound across all actions. */
export function _setCanaryDeadlineForTest(ms: number | null): void {
  deadlineMs = ms ?? 60_000;
}

const hex = (n = 8) => randomBytes(n).toString("hex");

/** The attribute keys an action references anywhere (when, arguments, slots, where). */
export function referencedAttributeKeys(def: ActionDef): string[] {
  const keys = new Set<string>();
  for (const m of canonicalJson(def).matchAll(/"\$viewer":"attrs\.([^"]+)"/g)) keys.add(m[1]);
  return [...keys];
}

/** Sample value of a declared param type. */
export function sampleParam(def: ParamDef, canaryEmail: string): unknown {
  switch (def.type) {
    case "enum":
      return def.values[0];
    case "integer":
    case "number":
      return def.min ?? 0;
    case "boolean":
      return true;
    case "uuid":
      return randomUUID();
    case "date":
      return new Date().toISOString().slice(0, 10);
    case "datetime":
      return new Date().toISOString();
    case "id":
      return "canary";
    case "email":
      return canaryEmail;
    case "string":
      return "canary".slice(0, Math.max(1, def.maxLength));
  }
}

/**
 * The param sets one action is run with, in a deterministic order: first the
 * run with every optional param omitted (when there is one), then the product
 * of the enum and boolean values in the canonical (sorted) param order (the
 * last param varies fastest), every other param sampled once. Optional params are present in the
 * product runs. `total` is the full count; `runs` holds the first 16.
 */
export function canaryVariants(params: Record<string, ParamDef>, email: string): { runs: Record<string, unknown>[]; total: number } {
  const names = Object.keys(params);
  const choices = names.map((n) => {
    const d = params[n];
    if (d.type === "enum") return d.values;
    if (d.type === "boolean") return [true, false];
    return [sampleParam(d, email)];
  });
  const runs: Record<string, unknown>[] = [];
  if (names.some((n) => params[n].optional)) {
    // One run with every optional param omitted, the required ones at their first value.
    const o: Record<string, unknown> = {};
    names.forEach((n, i) => {
      if (!params[n].optional) o[n] = choices[i][0];
    });
    runs.push(o);
  }
  const idx = names.map(() => 0);
  for (;;) {
    const run: Record<string, unknown> = {};
    names.forEach((n, i) => (run[n] = choices[i][idx[i]]));
    runs.push(run);
    let k = names.length - 1;
    while (k >= 0 && ++idx[k] >= choices[k].length) idx[k--] = 0;
    if (k < 0) break;
    if (runs.length > MAX_CANARY_RUNS * 4) break;
  }
  return { runs: runs.slice(0, MAX_CANARY_RUNS), total: runs.length };
}

export async function runCanary(space: Space, ownerId: string): Promise<CanaryReport> {
  const report: CanaryReport = { checked: [], unchecked: [], failed: [] };
  const actions = space.actions ?? {};
  const attrDefs = new Map((await listAttributeDefs()).map((d) => [d.key, d.type] as const));
  const started = Date.now();
  const remaining = () => deadlineMs - (Date.now() - started);

  for (const [name, def] of Object.entries(actions).slice(0, LIMITS.maxActions)) {
    const tool = registry.getTool(def.steps[0].tool);
    if (def.scope !== "query" || !tool || effectOf(tool) !== "read") {
      if (def.scope === "query" && !tool) report.unchecked.push({ action: name, reason: "TOOL_UNAVAILABLE" });
      continue;
    }
    // The overall budget is spent: this action is not reached.
    if (remaining() <= 0) {
      report.unchecked.push({ action: name, reason: "TIMEOUT" });
      continue;
    }

    const email = `canary-${hex()}@canary.invalid`;
    const attrs: Record<string, string | string[]> = {};
    for (const key of referencedAttributeKeys(def)) {
      const v = `canary_${hex()}`;
      attrs[key] = attrDefs.get(key) === "string[]" ? [v] : v;
    }
    const viewer: ActionViewer = { id: `canary_${hex()}`, email, domain: "canary.invalid", groups: [], attrs, syncedAt: null };

    const acct = await viewerAccountFor(ownerId, tool.integration);
    if (acct.kind === "ambiguous") {
      report.unchecked.push({ action: name, reason: "ACCOUNT_REQUIRED" });
      continue;
    }
    const account = acct.kind === "default" ? acct.account : undefined;

    const { runs, total } = canaryVariants(def.params ?? {}, email);
    let unchecked: string | undefined;
    let empty = 0;
    let failedRows = 0;
    for (const params of runs) {
      const left = remaining();
      if (left <= 0) {
        unchecked ??= "TIMEOUT";
        break;
      }
      const execute: Executor = (toolName, args) =>
        runWithAuditContext({ ...(currentAuditContext() ?? {}), client_name: `space:${space.name}`, space_action: `${name} (canary)` }, () =>
          executeSingle(ownerId, toolName, args, new Map(), { ...(account !== undefined ? { account } : {}), strictHttp: true, auditArgs: params })
        );

      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        runAction(def, { viewer, params, skipWhen: true, tool, execute }),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), Math.min(timeoutMs, left));
        }),
      ]).finally(() => clearTimeout(timer));

      if (outcome === "timeout") unchecked ??= "TIMEOUT";
      else if (!outcome.ok) unchecked ??= outcome.code;
      else if ("rows" in outcome.body) {
        if (outcome.body.rows.length > 0) {
          failedRows = outcome.body.rows.length;
          break;
        }
        empty++;
      } else if ("result" in outcome.body) {
        unchecked ??= "returns a single result, not rows";
        break;
      } else {
        unchecked ??= "returns no rows";
        break;
      }
    }

    if (failedRows > 0) report.failed.push({ action: name, rows: failedRows });
    else if (unchecked) report.unchecked.push({ action: name, reason: unchecked });
    else if (total > runs.length) report.unchecked.push({ action: name, reason: "TOO_MANY_VARIANTS" });
    else if (empty > 0) report.checked.push(name);
  }
  return report;
}
