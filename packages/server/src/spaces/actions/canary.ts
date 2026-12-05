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
// read action runs once as a viewer who does not exist. If it returns rows, its
// query does not restrict rows to the viewer, so delegation is not enabled.

export interface CanaryReport {
  checked: string[];
  unchecked: { action: string; reason: string }[];
  failed: { action: string; rows: number }[];
}

let timeoutMs = 20_000;
/** Test hook: shorten the per-call bound. */
export function _setCanaryTimeoutForTest(ms: number | null): void {
  timeoutMs = ms ?? 20_000;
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

export async function runCanary(space: Space, ownerId: string): Promise<CanaryReport> {
  const report: CanaryReport = { checked: [], unchecked: [], failed: [] };
  const actions = space.actions ?? {};
  const attrDefs = new Map((await listAttributeDefs()).map((d) => [d.key, d.type] as const));

  for (const [name, def] of Object.entries(actions).slice(0, LIMITS.maxActions)) {
    const tool = registry.getTool(def.steps[0].tool);
    if (def.scope !== "query" || !tool || effectOf(tool) !== "read") {
      if (def.scope === "query" && !tool) report.unchecked.push({ action: name, reason: "TOOL_UNAVAILABLE" });
      continue;
    }

    const email = `canary-${hex()}@canary.invalid`;
    const attrs: Record<string, string | string[]> = {};
    for (const key of referencedAttributeKeys(def)) {
      const v = `canary_${hex()}`;
      attrs[key] = attrDefs.get(key) === "string[]" ? [v] : v;
    }
    const viewer: ActionViewer = { id: `canary_${hex()}`, email, domain: "canary.invalid", groups: [], attrs, syncedAt: null };
    const params: Record<string, unknown> = {};
    for (const [p, pd] of Object.entries(def.params ?? {})) if (!pd.optional) params[p] = sampleParam(pd, email);

    const acct = await viewerAccountFor(ownerId, tool.integration);
    if (acct.kind === "ambiguous") {
      report.unchecked.push({ action: name, reason: "ACCOUNT_REQUIRED" });
      continue;
    }
    const account = acct.kind === "default" ? acct.account : undefined;
    const execute: Executor = (toolName, args) =>
      runWithAuditContext({ ...(currentAuditContext() ?? {}), client_name: `space:${space.name}`, space_action: `${name} (canary)` }, () =>
        executeSingle(ownerId, toolName, args, new Map(), { ...(account !== undefined ? { account } : {}), strictHttp: true, auditArgs: params })
      );

    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      runAction(def, { viewer, params, skipWhen: true, tool, execute }),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));

    if (outcome === "timeout") report.unchecked.push({ action: name, reason: "TIMEOUT" });
    else if (!outcome.ok) report.unchecked.push({ action: name, reason: outcome.code });
    else if ("rows" in outcome.body) {
      if (outcome.body.rows.length > 0) report.failed.push({ action: name, rows: outcome.body.rows.length });
      else report.checked.push(name);
    } else if ("result" in outcome.body) report.unchecked.push({ action: name, reason: "returns a single result, not rows" });
    else report.unchecked.push({ action: name, reason: "returns no rows" });
  }
  return report;
}
