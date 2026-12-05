// Types for Space actions (spec: docs/internal/superpowers/specs/2026-12-05-space-actions-design.md).
// Pure module: nothing here touches a database, the registry or config.
import type { z } from "zod";

export type EscapeKind = "formula" | "slack";
export type ToolEffectLike = "read" | "write" | "destructive";

/** Same shape as the identity module's ViewerIdentity (declared locally on purpose). */
export interface ActionViewer {
  id: string;
  email: string | null;
  domain: string | null;
  groups: string[];
  attrs: Record<string, string | string[]>;
  syncedAt: number | null;
}

// ---- params ----

interface ParamBase {
  optional?: boolean;
}
export type ParamDef =
  | (ParamBase & { type: "string"; maxLength: number })
  | (ParamBase & { type: "integer"; min?: number; max?: number })
  | (ParamBase & { type: "number"; min?: number; max?: number })
  | (ParamBase & { type: "boolean" })
  | (ParamBase & { type: "enum"; values: string[] })
  | (ParamBase & { type: "uuid" })
  | (ParamBase & { type: "date" })
  | (ParamBase & { type: "datetime" })
  | (ParamBase & { type: "id" })
  | (ParamBase & { type: "email" });
export type ParamType = ParamDef["type"];

// ---- references and arguments ----

export type Ref =
  | { $viewer: string; escape?: EscapeKind }
  | { $param: string; escape?: EscapeKind }
  | { $gen: "uuid" | "now" };

export type Quote = "single" | "double" | "none";
export interface TemplateValue {
  $template: string;
  slots: Record<string, { from: { $viewer: string } | { $param: string }; quote: Quote }>;
}

// ---- conditions ----

export type CondOp = "eq" | "ne" | "in" | "contains" | "intersects" | "exists";
export type Operand =
  | { $viewer: string }
  | { $param: string }
  | { $field: string }
  | { $result: string }
  | string
  | number
  | boolean
  | string[];
export interface Leaf {
  left: Operand;
  op: CondOp;
  right?: Operand;
  optional?: boolean;
}
export type Cond = { all: Cond[] } | { any: Cond[] } | { not: Cond } | Leaf;

// ---- results ----

export type ColType = "string" | "number" | "boolean" | "email";
export type HeaderEntry = string | { name: string; type?: ColType };
export type FieldEntry = string | { path: string; type?: ColType };

export interface RowsResult {
  rows: string;
  header?: HeaderEntry[];
  fields?: Record<string, FieldEntry>;
  where?: Cond;
  select: string[];
  limit_arg?: string;
  fail_if?: Cond[];
  max_rows?: number;
}
export interface PickResult {
  pick: Record<string, string>;
  fail_if?: Cond[];
}
/** `fail_if` only: the action returns `{ ok: true }` unless one matches. */
export interface CheckResult {
  fail_if: Cond[];
}
export type ResultDef = RowsResult | PickResult | CheckResult;

export type Scope = "result" | "query" | "all_viewers";

export interface ActionDef {
  description?: string;
  params?: Record<string, ParamDef>;
  when?: Cond;
  steps: [{ tool: string; args: Record<string, unknown> }];
  scope?: Scope;
  result?: ResultDef;
}
export type Actions = Record<string, ActionDef>;

// ---- tools and execution (structural, so PluginTool fits) ----

export interface ActionTool {
  name: string;
  effect?: ToolEffectLike;
  inputSchema: z.ZodTypeAny;
  textSink?: EscapeKind;
}

/** Structural subset of the server's ExecResult. */
export type ExecResultLike =
  | { result: unknown; account?: string }
  | { error: string; message?: string };
export interface Executor {
  (tool: string, args: Record<string, unknown>): Promise<ExecResultLike>;
}

export type ActionErrorCode =
  | "ACTION_DENIED"
  | "INVALID_PARAMS"
  | "UPSTREAM_ERROR"
  | "RESULT_SHAPE"
  | "RESULT_TRUNCATED"
  | "RESULT_TOO_LARGE"
  | "NOT_CONNECTED";

export const ERROR_STATUS: Record<ActionErrorCode, number> = {
  ACTION_DENIED: 403,
  INVALID_PARAMS: 400,
  UPSTREAM_ERROR: 502,
  RESULT_SHAPE: 502,
  RESULT_TRUNCATED: 502,
  RESULT_TOO_LARGE: 502,
  NOT_CONNECTED: 409,
};

export type ActionBody =
  | { rows: Record<string, unknown>[] }
  | { result: Record<string, unknown> }
  | { ok: true };
export type ActionOutcome =
  | { ok: true; body: ActionBody; stats?: { scanned: number; returned: number }; compared?: { field: string; row_value: string; viewer_value: string }[] }
  | { ok: false; status: number; code: string; message: string; param?: string };

// ---- limits ----

export const LIMITS = {
  maxActions: 32,
  maxParams: 16,
  maxActionsBytes: 64 * 1024,
  maxDescription: 200,
  maxStringParam: 2000,
  maxEnumValues: 50,
  maxCondDepth: 4,
  maxCondLeaves: 32,
  maxRowsDefault: 500,
  maxRowsCeiling: 1000,
  maxRawBytes: 5_000_000,
  maxScannedRows: 10_000,
} as const;

export const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const BLOCKED_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
