# Space actions and viewer identity: implementation plan

Spec: `docs/internal/superpowers/specs/2026-12-05-space-actions-design.md`.
Read it first; it is the contract. This file fixes module boundaries,
interfaces and task order.

Abbreviations: `S` = `packages/server/src`, `T` = `packages/server/tests`,
`P` = `packages/portal/src`.

## Ground rules for every task

- Test-first. Server tests: `cd packages/server && npx vitest run tests/<file>`.
  Portal tests: `cd packages/portal && npx vitest run src/<file>`.
- Public repo: synthetic fixtures only (`dev@example.com`, `qa@example.com`,
  `admin@example.com`, `acme`, `tok-abc`). No real names, no company refs.
- No emoji, no em-dashes in any text (code comments, UI copy, docs).
- Do not commit. Leave changes in the working tree; the coordinator commits.
- Do not edit files outside your task's list without saying so in the report.
- SQL must run on SQLite and PostgreSQL: additive DDL only, a guarded ALTER in
  the SQLite array and `ADD COLUMN IF NOT EXISTS` in the PostgreSQL block,
  `BIGINT` for epoch-ms on PostgreSQL, no `?` inside string literals.
- Finish with `npm run build` at the repo root and the package's full test
  run. Report failures with output; do not hide them.

## Module map (new files)

```
S/identity/
  attributes.ts   declared attribute definitions (CRUD, validation)
  store.ts        user groups and attributes (admin writes, idp sync, reads)
  viewer.ts       buildViewerIdentity(userId) -> ViewerIdentity; freshness
  sync.ts         syncIdpIdentity(userId, claims) used by keycloak.ts
S/admin/identity.ts       admin handlers (audited)
S/spaces/actions/
  types.ts        ActionDef, Cond, ArgValue, ParamDef, ResultDef, error types
  canonical.ts    canonicalJson(value), contractHash(tools, actions)
  params.ts       normaliseParams(defs, input) -> values | INVALID_PARAMS
  conditions.ts   evalCond(cond, env) -> boolean
  resolve.ts      resolveArgs(step, env, tool) -> args | denial
  shape.ts        shapeResult(resultDef, raw, env, args) -> rows | result | error
  validate.ts     validateActions(input, deps) -> { ok, actions, tools } | { ok:false, errors }
  run.ts          runAction(...) orchestration used by the route, canary, preview
T/identity/*.test.ts, T/spaces/actions/*.test.ts
```

## Shared interfaces

```ts
// S/identity/viewer.ts
export interface ViewerIdentity {
  id: string;
  email: string | null;          // normalised; null when the user row has none
  domain: string | null;
  groups: string[];              // "idp:<name>" | "wb:<name>", sorted
  attrs: Record<string, string | string[]>;   // declared keys only; admin wins
  syncedAt: number | null;       // users.identity_synced_at
}
export async function buildViewerIdentity(userId: string): Promise<ViewerIdentity | null>;
/** True when provider-sourced identity is older than IDENTITY_MAX_AGE_HOURS (0 = never stale). */
export function identityStale(v: ViewerIdentity, now?: number): boolean;

// S/identity/attributes.ts
export interface AttributeDef {
  key: string; label: string; type: "string" | "string[]";
  allowedValues: string[] | null; idpClaim: string | null;
  createdBy: string; createdAt: number;
}
export async function listAttributeDefs(): Promise<AttributeDef[]>;

// S/spaces/actions/types.ts (shape per spec section 2)
export type Ref =
  | { $viewer: string; escape?: "formula" | "slack" }
  | { $param: string; escape?: "formula" | "slack" }
  | { $gen: "uuid" | "now" };
export interface TemplateValue { $template: string; slots: Record<string, { from: { $viewer: string } | { $param: string }; quote: "single" | "double" | "none" }>; }
export interface ActionDef {
  description?: string;
  params?: Record<string, ParamDef>;
  when?: Cond;
  steps: [{ tool: string; args: Record<string, unknown> }];
  scope?: "result" | "query" | "all_viewers";
  result?: RowsResult | PickResult;
}
export type Actions = Record<string, ActionDef>;

// S/spaces/actions/validate.ts
export interface ValidateDeps {
  getTool(name: string): { name: string; integration: string; inputSchema: z.ZodTypeAny; effect?: ToolEffect; delegable?: boolean; textSink?: "formula" | "slack" } | undefined;
  isInternalIntegration(name: string): boolean;
  attributes: ReadonlyMap<string, { type: "string" | "string[]" }>;
}
export type ValidateResult =
  | { ok: true; actions: Actions /* canonical, defaults pinned */; tools: string[]; flags: Record<string, string[]> }
  | { ok: false; errors: { path: string; message: string }[] };
export function validateActions(input: unknown, deps: ValidateDeps): ValidateResult;

// S/spaces/actions/run.ts
export type ActionOutcome =
  | { ok: true; body: { rows: Record<string, unknown>[] } | { result: Record<string, unknown> } | { ok: true }; stats?: { scanned: number; returned: number } }
  | { ok: false; status: number; code: string; message: string; param?: string };
export interface Executor { (tool: string, args: Record<string, unknown>): Promise<ExecResult>; }
export async function runAction(def: ActionDef, input: {
  viewer: ViewerIdentity; params: unknown; skipWhen?: boolean;
  tool: PluginTool; execute: Executor; now?: () => Date; uuid?: () => string;
}): Promise<ActionOutcome>;
```

`runAction` covers spec call-path steps 7, 8, 10, 12 (through `execute`) and
13. The route owns access, consent, rate limits, delegation, freshness,
confirmation and audit, and supplies `execute` (which wraps `executeSingle` or
`executeDelegated` with `strictHttp`).

## Task 1: identity (server)

Files: `S/db.ts`, `S/config.ts` (`KEYCLOAK_GROUPS_CLAIM` default `groups`,
`IDENTITY_MAX_AGE_HOURS` default 24), `S/identity/*`, `S/admin/identity.ts`,
`S/api/admin-routes.ts`, `S/auth/keycloak.ts` (keep the raw verified payload
and call `syncIdpIdentity` on every sign-in, after the user row is resolved),
`S/migrate/plan.ts` (+ its test), `packages/shared/src/types.ts`,
`S/audit/*` as needed, `.env.example`, tests under `T/identity/` and
`T/admin-identity.test.ts`, `T/keycloak-sso.test.ts`.

Also in `packages/shared/src/types.ts` (this task owns that file):
- `AuditEvent.action` gains `ADMIN_IDENTITY_ATTR_SET`,
  `ADMIN_IDENTITY_ATTR_DELETE`, `ADMIN_IDENTITY_SET`, `SPACE_ACTION_PREVIEW`.
- `AuditEvent.space_action?: string`; `audit_log.space_action TEXT` (guarded
  ALTERs), written by the DB destination and included in the Kafka/stdout
  event. `AuditInput` accepts it. Admin and user Activity reads return it.
- `ToolDefinition.textSink?: "formula" | "slack"` with a comment.

Details:
- Attribute key `[a-z][a-z0-9_]{0,39}`; values are strings of 1 to 256
  characters without control characters; a `string[]` holds at most 50.
  Group names: 1 to 128 characters, no control characters, stored without
  prefix.
- `PUT /api/admin/identity/attributes/:key` body
  `{ label, type, allowed_values?, idp_claim? }` (type cannot change once any
  value exists: 409). `DELETE` is refused with 409 `ATTRIBUTE_IN_USE` while a
  Space action references `attrs.<key>` (text search of `spaces.actions` for
  `"attrs.<key>"` is enough; the column arrives in task 3, so write the check
  against a helper `spacesReferencingAttribute(key)` in `S/identity/attributes.ts`
  that returns `[]` when the column does not exist yet, and task 3 completes it).
- `GET /api/admin/users/:id/identity` ->
  `{ groups: [{ name, source }], attributes: [{ key, value, source }], definitions: AttributeDef[], synced_at }`.
- `PUT /api/admin/users/:id/identity` body `{ groups: string[], attributes: Record<string, string | string[]> }`
  replaces admin-sourced rows in one transaction; unknown key 400; value
  outside `allowed_values` 400; wrong type 400.
- `syncIdpIdentity(userId, claims)`: per spec "Provider sync". Claim lookup by
  dot path, own properties only. A string claim for a `string[]` attribute
  becomes a one-element list; a list for a `string` attribute is ignored.
- `buildViewerIdentity`: one read of `users`, `user_groups`,
  `user_attributes`, `identity_attributes`. Undeclared keys are dropped.
  Email normalised with trim, lowercase, NFC.

## Task 2: action engine (pure modules)

Files: `S/spaces/actions/{types,canonical,params,conditions,resolve,shape,validate,run}.ts`
and `T/spaces/actions/*.test.ts`. No database, no registry import: everything
arrives through `ValidateDeps` and `runAction` input. Depends on nothing from
task 1 except the `ViewerIdentity` shape (declare it locally in `types.ts` as
`ActionViewer` with the same fields; task 3 passes the real one).

Follow spec section 2 and "Result shaping", "Scope", "Deploy-time
validation" exactly. Points that are easy to get wrong:

- Reference objects are recognised only as single-purpose objects: every key
  starts with `$` or is `escape`/`slots`. A literal object with any `$` key
  that is not a valid reference is a validation error, at any depth.
- Sample substitution for the schema parse: `string`/`id` -> `"x"`, `email` ->
  `"a@example.com"`, `uuid` -> a fixed UUID, `date` -> `"2000-01-01"`,
  `datetime` -> `"2000-01-01T00:00:00Z"`, `integer`/`number` -> `min ?? 0`,
  `boolean` -> `true`, `enum` -> first value, `viewer.groups` and `string[]`
  attributes -> `["x"]`, templates -> `"x"`. Parse with
  `tool.inputSchema.safeParse`; on success diff top-level keys to pin
  defaults. Unknown top-level argument keys: detect by unwrapping
  `ZodEffects`/`ZodOptional`/`ZodDefault` to a `ZodObject` and reading
  `.shape`; when the schema is not an object after unwrapping, skip this one
  check.
- Slot rendering: numbers via a plain-decimal formatter (reject NaN, Infinity,
  and values whose `String()` contains `e`). Character set check after
  rendering. Markers are found with one regex over the template text; the
  output is built by concatenation, never re-scanned.
- Conditions: implement `typeOf(operand)` once and use it for email
  normalisation. Missing operand -> leaf false, and `not` of a leaf with a
  missing operand is also false (track "unknown" through `not`; `all` with an
  unknown member is false; `any` is true only if a known-true member exists).
- `shapeResult` never puts row data in an error message.
- `runAction` order: `when` (skipped for the canary), params, resolve args,
  `execute`, map `ExecResult` errors (`NOT_CONNECTED` passes through as
  `{ status: 409, code: "NOT_CONNECTED" }`, an error starting with
  `Invalid arguments for` -> 502 `UPSTREAM_ERROR` because the owner pinned
  them, anything else -> 502 `UPSTREAM_ERROR` with a generic message), byte
  ceiling on `JSON.stringify(result).length`, `fail_if`, shape.
- Text-sink escaping applies to viewer- and param-derived strings only, never
  to literals, and after the value is placed (walk the resolved args with a
  parallel "derived" marker, or escape at substitution time).

Test list: spec section 5, "Validator", "Resolver", "Conditions", "Shaper".

## Task 3: wiring (server)

Depends on tasks 1 and 2.

Files: `S/db.ts` (`spaces.actions TEXT`), `S/spaces/store.ts`,
`S/spaces/approvals.ts`, `S/spaces/delegation.ts`, `S/spaces/api.ts`,
`S/spaces/sdk.ts`, `S/plugins/internal/spaces.ts`, `S/plugins/context.ts`,
`S/mcp/meta-tools.ts`, `S/config.ts` (`SPACES_DELEGATED_RAW_CALLS`),
`S/identity/attributes.ts` (finish `spacesReferencingAttribute`), built-in
plugin hints (`textSink` on `google_sheets_append`, `google_sheets_write`,
`slack_send_message`, `slack_send_dm`, `slack_update_message`), tests.

- Store: `Space.actions: Actions | null`; `contractHash(space)` =
  `actions ? sha256(canonicalJson({ tools, actions })) : toolsHash(tools)`.
  Replace `toolsHash(space.tools)` with it in `delegationSuspended`,
  `consentHash`, `updateSpaceMeta` (hash comparisons, `updatedAt` bump,
  `expectedToolsHash`), `writeSpaceMetaIfUnchanged` (SET and WHERE), and the
  detail's `tools_hash`. `upsertSpace` and `updateSpaceMeta` accept
  `actions`. Existing rows (`actions` NULL) must hash exactly as before; add a
  test that pins a known `toolsHash` value.
- Deploy tools: `actions` (object) on `deploy_space` and `update_space`.
  With actions: run `validateActions` (attributes from `listAttributeDefs`),
  return `{ error: "INVALID_ACTIONS", message, errors }` on failure, store the
  canonical form and the derived tools; a supplied `tools` that differs from
  the derived list -> `TOOLS_DERIVED`. `update_space` with `actions: null`
  removes them (then `tools` is required). `list_spaces` adds `has_actions`.
  Rewrite `HOW_TO_BUILD` to teach actions (format summary, scope rule, error
  codes, "a delegated Space must use actions").
- `strictHttp`: `CreateContextOptions.strictHttp`; wrap `ctx.http` once at the
  end of `createContext` to throw `UpstreamStatusError(status)` on `!res.ok`
  (3xx included). Thread `opts.strictHttp` through `executeSingle`,
  `executeDelegated` and `runSingle`. `runSingle`'s catch maps it to
  `{ error: "UPSTREAM_STATUS", message: "Upstream answered <status>." }`.
- Route `POST /:name/action` per spec section 3, reusing the call route's
  helpers. Extract what both routes share instead of copying 200 lines.
  Audit: `space_action` on the execute row (thread through the audit
  context: add `space_action` to `AuditRequestContext` and let the logger
  copy it, like `actor_user_id`) and on refusals. With payload capture the
  recorded args are the action params.
- `POST /:name/call`: `403 ACTIONS_ONLY` when `space.actions` is set.
- Delegation: `delegationFor` returns `off` with reason `actions_required`
  when the Space has no actions and `SPACES_DELEGATED_RAW_CALLS` is false.
  `PATCH /:name/sharing` refuses to enable with `ACTIONS_REQUIRED` in the same
  case, then runs the canary (`CANARY_FAILED`, body lists
  `{ action, rows }[]`; unverifiable actions are returned in `canary.unchecked`
  on success).
- `POST /:name/actions/preview` (owner only): `{ action, params?, as }`;
  `as` is an email of an existing user (404 otherwise); read tools only
  (400 `PREVIEW_READ_ONLY`); runs with the owner's own access (not delegated,
  `executeSingle` with `strictHttp`), returns
  `{ outcome, stats, compared?: [{ field, row_value, viewer_value }] (first 5 rows before filtering, scope result only), viewer: { email, groups, attrs } }`.
  Audited as `SPACE_ACTION_PREVIEW`.
- Detail `GET /:name`: `has_actions`, `actions: [{ name, description, params, tool, integration, integrationName, effect, scope, approval, flags }]`;
  for the owner also `definition` (the full canonical action) per entry.
- SDK: `workbench.action(name, params)` and `workbench.actions()`; request
  types `action` and `actions`.

Test list: spec section 5 "Route", "Enable", plus store/hash/deploy tests.

## Task 4: portal

Depends on task 3's API.

4a (shell): `P/spaces-api.ts` (types, `callSpaceAction`, `previewSpaceAction`),
`P/spaces/bridge.ts` (`action`, `actions` dispatch; confirmation by the
action's `approval`/`effect`; retry once on 428), `P/pages/SpaceShell.tsx`,
`P/spaces/ConfirmActionModal.tsx` (action name, description, tool beneath),
`P/spaces/ToolList.tsx` or a new `ActionList.tsx` for the consent screen and
View tools (actions listed with description, effect badge, tool). New error
codes get readable messages. Tests colocated.

4b (owner and admin): `P/spaces/SharingModal.tsx` review step for actions
(spec "Review dialog"; canary failure and unchecked list; preview-as with an
email field and a result table), `P/components/admin/UsersTab.tsx` Identity
panel, a new attribute-definitions section in Admin, `P/api.ts`. Tests
colocated.

UI rules from the owner of this repo: no left-accent-border callouts, no
default scrollbars, no text reflow on expand, reuse existing components
(`Box`, `BoxRow`, `Segmented`, `Modal`) and tokens in `P/styles.css`.

## Task 5: docs

`docs/site/_content/guides/spaces.md`, `integrations/spaces.md`,
`deploy/admin.md`, `deploy/security.md` (threat model), configuration
reference for the three new settings, `docs/findings/2026-12-05-space-actions.md`
and the index line in `CLAUDE.md`, release notes in the next version's file
under `docs/releases/` (follow how v0.35.0 notes were added; schema and auth
changed, so this is an RC release). `node docs/site/build.mjs` and
`npm run test:docs` must pass.

## Task 6: verify and ship

Full build, full server and portal test runs, typecheck of tests, a local
end-to-end run (deploy an action Space against the `acme` fixtures or a mock
upstream, enable delegation, call as a second user, check the audit row),
screenshots of the new UI states, code review, PR.
