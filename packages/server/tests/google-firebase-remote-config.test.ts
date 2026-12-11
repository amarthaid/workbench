import { describe, it, expect, vi } from "vitest";
import { loadPlugins } from "../src/plugins/loader";
import { registry } from "../src/plugins/registry";
import * as tools from "../../plugins/google-firebase-remote-config/tools/index";
import {
  listProjects,
  getRemoteConfig,
  listRemoteConfigVersions,
  diffRemoteConfig,
  firebaseApiError,
  previewUpdate,
  updateRemoteConfig,
  publishTemplate,
  rollbackRemoteConfig,
  downloadDefaults,
  listExperiments,
  listRollouts,
  deleteExperiment,
  deleteRollout,
  operationSchema,
  DryRunNotConfirmedError,
} from "../../plugins/google-firebase-remote-config/tools/firebase";
import {
  flattenParameters,
  selectParameters,
  diffTemplates,
  keysMatching,
  restrictTemplate,
  stableStringify,
  applyOperations,
  protectedViolations,
  validateTemplate,
  valueTypeError,
  stampDescription,
  publishBody,
  isEmptyDiff,
  LIMITS,
  type RcTemplate,
} from "../../plugins/google-firebase-remote-config/tools/rc-core";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

function recordingCtx(reply: (url: string, init?: RequestInit) => Response) {
  const urls: string[] = [];
  const calls: Call[] = [];
  const http = vi.fn(async (url: string, init?: RequestInit) => {
    urls.push(url);
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body as string | undefined });
    return reply(url, init);
  });
  return { ctx: { userId: "u1", getConfig: () => ({}), http } as any, urls, calls };
}

const template = (over: Partial<RcTemplate> = {}): RcTemplate => ({
  conditions: [
    { name: "android", expression: "device.os == 'android'" },
    { name: "beta", expression: "app.userProperty['beta'] == 'true'" },
  ],
  parameters: {
    welcome_text: { defaultValue: { value: "Hi" }, valueType: "STRING" },
    max_items: { defaultValue: { value: "10" }, conditionalValues: { android: { value: "5" } }, valueType: "NUMBER" },
  },
  parameterGroups: {
    checkout: {
      description: "Checkout flow",
      parameters: {
        checkout_enabled: { defaultValue: { value: "true" }, valueType: "BOOLEAN" },
        checkout_fee: { defaultValue: { value: "0" }, valueType: "NUMBER" },
      },
    },
  },
  version: { versionNumber: "7", updateTime: "2026-12-01T00:00:00Z", updateUser: { email: "dev@example.com" }, updateOrigin: "REST_API" },
  ...over,
});

describe("rc-core: parameters across top level and groups", () => {
  it("flattens both places, sorted by key, with the group named", () => {
    expect(flattenParameters(template()).map((p) => [p.key, p.group])).toEqual([
      ["checkout_enabled", "checkout"],
      ["checkout_fee", "checkout"],
      ["max_items", null],
      ["welcome_text", null],
    ]);
  });

  it("filters by keys, prefix and group, combined with AND", () => {
    const t = template();
    expect(selectParameters(t, { keys: ["max_items", "checkout_fee"] }).map((p) => p.key)).toEqual(["checkout_fee", "max_items"]);
    expect(selectParameters(t, { prefix: "checkout_" }).map((p) => p.key)).toEqual(["checkout_enabled", "checkout_fee"]);
    expect(selectParameters(t, { group: "checkout", keys: ["checkout_fee", "max_items"] }).map((p) => p.key)).toEqual(["checkout_fee"]);
  });

  it('group "" selects only parameters outside any group', () => {
    expect(selectParameters(template(), { group: "" }).map((p) => p.key)).toEqual(["max_items", "welcome_text"]);
  });

  it("a template with no parameters at all is empty, not an error", () => {
    expect(flattenParameters({})).toEqual([]);
  });
});

describe("rc-core: diff", () => {
  it("reports nothing for equal templates, whatever their key order", () => {
    const a = template();
    const b = template({
      parameters: {
        max_items: { valueType: "NUMBER", conditionalValues: { android: { value: "5" } }, defaultValue: { value: "10" } },
        welcome_text: { valueType: "STRING", defaultValue: { value: "Hi" } },
      },
    });
    const d = diffTemplates(a, b);
    expect(d.summary).toMatchObject({ added: 0, removed: 0, changed: 0, conditionsReordered: false });
  });

  it("finds added, removed and changed parameters, naming the fields that changed", () => {
    const b = template({
      parameters: {
        welcome_text: { defaultValue: { value: "Hello" }, valueType: "STRING" },
        new_flag: { defaultValue: { value: "false" }, valueType: "BOOLEAN" },
      },
    });
    const d = diffTemplates(template(), b);
    expect(d.added.map((p) => p.key)).toEqual(["new_flag"]);
    expect(d.removed.map((p) => p.key)).toEqual(["max_items"]);
    expect(d.changed).toHaveLength(1);
    expect(d.changed[0]).toMatchObject({ key: "welcome_text", fields: ["defaultValue"] });
    expect(d.changed[0].from.param.defaultValue).toEqual({ value: "Hi" });
    expect(d.changed[0].to.param.defaultValue).toEqual({ value: "Hello" });
  });

  it("a parameter that moved group is changed, not removed and added", () => {
    const a = template();
    const b = template({
      parameters: { ...a.parameters, checkout_fee: a.parameterGroups!.checkout.parameters!.checkout_fee },
      parameterGroups: { checkout: { parameters: { checkout_enabled: a.parameterGroups!.checkout.parameters!.checkout_enabled } } },
    });
    const d = diffTemplates(a, b);
    expect(d.summary).toMatchObject({ added: 0, removed: 0, changed: 1 });
    expect(d.changed[0]).toMatchObject({ key: "checkout_fee", fields: ["group"], from: { group: "checkout" }, to: { group: null } });
  });

  it("a conditional value change is named as such", () => {
    const a = template();
    const b = template({
      parameters: { ...a.parameters, max_items: { ...a.parameters!.max_items, conditionalValues: { android: { value: "3" } } } },
    });
    expect(diffTemplates(a, b).changed[0]).toMatchObject({ key: "max_items", fields: ["conditionalValues"] });
  });

  it("an unknown parameter field still counts as a change", () => {
    const a = template();
    const b = template({ parameters: { ...a.parameters, welcome_text: { ...a.parameters!.welcome_text, futureField: 1 } } });
    expect(diffTemplates(a, b).changed[0].fields).toEqual(["other"]);
  });

  it("conditions: added, removed, changed, and a reorder alone (order decides which wins)", () => {
    const a = template();
    expect(diffTemplates(a, template({ conditions: [...a.conditions!].reverse() })).summary.conditionsReordered).toBe(true);
    const d = diffTemplates(
      a,
      template({ conditions: [{ name: "android", expression: "device.os == 'ios'" }, { name: "ios", expression: "device.os == 'ios'" }] }),
    );
    expect(d.conditions.added.map((c) => c.name)).toEqual(["ios"]);
    expect(d.conditions.removed.map((c) => c.name)).toEqual(["beta"]);
    expect(d.conditions.changed.map((c) => c.name)).toEqual(["android"]);
    expect(d.conditions.reordered).toBe(false);
  });

  it("a filter keeps a key matched on either side, so a group move is not a phantom removal", () => {
    const a = template();
    const b = template({
      parameters: { ...a.parameters, checkout_fee: a.parameterGroups!.checkout.parameters!.checkout_fee },
      parameterGroups: { checkout: { parameters: { checkout_enabled: a.parameterGroups!.checkout.parameters!.checkout_enabled } } },
    });
    const keys = keysMatching({ group: "checkout" }, a, b);
    expect([...keys].sort()).toEqual(["checkout_enabled", "checkout_fee"]);
    const d = diffTemplates(restrictTemplate(a, keys), restrictTemplate(b, keys));
    expect(d.summary).toMatchObject({ added: 0, removed: 0, changed: 1 });
  });

  it("stableStringify ignores key order and undefined fields", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: undefined } })).toBe(stableStringify({ a: { d: 2 }, b: 1 }));
  });
});

describe("google_firebase_rc_list_projects", () => {
  it("maps the Management API results and passes the page token", async () => {
    const { ctx, urls } = recordingCtx(() =>
      json({
        results: [{ projectId: "acme-prod", displayName: "Acme", projectNumber: "123", state: "ACTIVE", resources: { locationId: "x" } }],
        nextPageToken: "n2",
      }),
    );
    const out = await listProjects.handler(ctx, { pageToken: "p1" });
    expect(urls[0]).toBe("https://firebase.googleapis.com/v1beta1/projects?pageSize=100&pageToken=p1");
    expect(out).toEqual({
      projects: [{ projectId: "acme-prod", displayName: "Acme", projectNumber: "123", state: "ACTIVE" }],
      nextPageToken: "n2",
    });
  });

  it("an empty account lists no projects", async () => {
    const { ctx } = recordingCtx(() => json({}));
    expect(await listProjects.handler(ctx, {})).toEqual({ projects: [], nextPageToken: null });
  });
});

const RC_BASE = "https://firebaseremoteconfig.googleapis.com/v1/projects/";

describe("Remote Config reads run as the connected user", () => {
  it("every Remote Config read goes through ctx.http (the user's own grant), GET only", async () => {
    const { ctx, urls } = recordingCtx(() => json(template()));
    await getRemoteConfig.handler(ctx, { projectId: "acme-prod", namesOnly: true });
    expect(urls).toEqual([`${RC_BASE}acme-prod/remoteConfig`]);
    for (const call of (ctx.http as any).mock.calls) expect(call[1]?.method ?? "GET").toBe("GET");
  });

  it("refuses a project ID that is not one, and encodes a domain-scoped one", async () => {
    expect(getRemoteConfig.inputSchema.safeParse({ projectId: "../../evil" }).success).toBe(false);
    expect(getRemoteConfig.inputSchema.safeParse({ projectId: "Acme" }).success).toBe(false);
    expect(getRemoteConfig.inputSchema.safeParse({ projectId: "example.com:acme" }).success).toBe(true);
    const { ctx, urls } = recordingCtx(() => json(template()));
    await getRemoteConfig.handler(ctx, { projectId: "example.com:acme" });
    expect(urls[0]).toBe(`${RC_BASE}example.com%3Aacme/remoteConfig`);
  });
});

describe("google_firebase_rc_get", () => {
  it("returns version, groups, conditions and parameters", async () => {
    const { ctx } = recordingCtx(() => json(template()));
    const out = await getRemoteConfig.handler(ctx, { projectId: "acme-prod" });
    expect(out.version).toEqual({ versionNumber: "7", updateTime: "2026-12-01T00:00:00Z", updateUser: { email: "dev@example.com" }, updateOrigin: "REST_API" });
    expect(out.parameterCount).toBe(4);
    expect(out.matched).toBe(4);
    expect(out.groups).toEqual([{ name: "checkout", description: "Checkout flow", parameterCount: 2 }]);
    expect(out.conditions.map((c: any) => c.name)).toEqual(["android", "beta"]);
    expect(out.parameters.find((p: any) => p.key === "max_items")).toEqual({
      key: "max_items",
      group: null,
      defaultValue: { value: "10" },
      conditionalValues: { android: { value: "5" } },
      valueType: "NUMBER",
    });
  });

  it("namesOnly drops the values; a version number reads that version", async () => {
    const { ctx, urls } = recordingCtx(() => json(template()));
    const out = await getRemoteConfig.handler(ctx, { projectId: "acme-prod", versionNumber: 3, namesOnly: true, group: "checkout" });
    expect(urls[0]).toBe(`${RC_BASE}acme-prod/remoteConfig?versionNumber=3`);
    expect(out.parameterCount).toBe(4);
    expect(out.parameters).toEqual([
      { key: "checkout_enabled", group: "checkout", valueType: "BOOLEAN" },
      { key: "checkout_fee", group: "checkout", valueType: "NUMBER" },
    ]);
  });

  it("a project that never published Remote Config is an empty template, not an error", async () => {
    const { ctx } = recordingCtx(() => json({}));
    const out = await getRemoteConfig.handler(ctx, { projectId: "acme-prod" });
    expect(out).toMatchObject({ version: {}, parameterCount: 0, matched: 0, parameters: [] });
  });
});

describe("google_firebase_rc_list_versions", () => {
  it("passes the filters through and returns the API's versions", async () => {
    const versions = [{ versionNumber: "7", updateType: "INCREMENTAL_UPDATE" }];
    const { ctx, urls } = recordingCtx(() => json({ versions }));
    const out = await listRemoteConfigVersions.handler(ctx, { projectId: "acme-prod", endVersionNumber: 7, startTime: "2026-11-01T00:00:00Z" });
    expect(urls[0]).toBe(`${RC_BASE}acme-prod/remoteConfig:listVersions?pageSize=20&endVersionNumber=7&startTime=2026-11-01T00%3A00%3A00Z`);
    expect(out).toEqual({ versions, nextPageToken: null });
  });
});

describe("version numbers round-trip between tools", () => {
  it("a versionNumber from rc_list_versions (a string, as the API types it) is accepted by rc_get and rc_diff", async () => {
    const { ctx: listCtx } = recordingCtx(() => json({ versions: [{ versionNumber: "53" }] }));
    const listed = (await listRemoteConfigVersions.handler(listCtx, { projectId: "acme-prod" })).versions[0].versionNumber;
    expect(getRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", versionNumber: listed }).success).toBe(true);
    expect(diffRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", fromVersion: listed, toVersion: 54 }).success).toBe(true);
    const { ctx, urls } = recordingCtx(() => json(template()));
    await getRemoteConfig.handler(ctx, { projectId: "acme-prod", versionNumber: listed });
    expect(urls[0]).toMatch(/\?versionNumber=53$/);
  });

  it("refuses a version that is not a positive whole number", () => {
    for (const v of ["0", "-1", "7.5", "latest", 0, 2.5]) {
      expect(getRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", versionNumber: v }).success).toBe(false);
    }
  });
});

describe("google_firebase_rc_diff", () => {
  it("fetches both versions and diffs them; toVersion defaults to the live template", async () => {
    const older = template({ version: { versionNumber: "5" } });
    const live = template({
      parameters: { ...older.parameters, welcome_text: { defaultValue: { value: "Hello" }, valueType: "STRING" } },
      version: { versionNumber: "7" },
    });
    const { ctx, urls } = recordingCtx((url) => json(url.includes("versionNumber=5") ? older : live));
    const out = await diffRemoteConfig.handler(ctx, { projectId: "acme-prod", fromVersion: 5 });
    expect([...urls].sort()).toEqual([`${RC_BASE}acme-prod/remoteConfig`, `${RC_BASE}acme-prod/remoteConfig?versionNumber=5`]);
    expect(out.from).toEqual({ versionNumber: "5" });
    expect(out.to).toEqual({ versionNumber: "7" });
    expect(out.changed.map((c: any) => c.key)).toEqual(["welcome_text"]);
  });

  it("a filter narrows the diff", async () => {
    const older = template();
    const live = template({ parameters: { welcome_text: { defaultValue: { value: "Hello" }, valueType: "STRING" } } });
    const { ctx } = recordingCtx((url) => json(url.includes("versionNumber=") ? older : live));
    const out = await diffRemoteConfig.handler(ctx, { projectId: "acme-prod", fromVersion: 5, prefix: "checkout_" });
    expect(out.summary).toMatchObject({ added: 0, removed: 0, changed: 0 });
  });
});

describe("errors", () => {
  it("a disabled API names the OAuth client's project", async () => {
    const body = {
      error: {
        code: 403,
        status: "PERMISSION_DENIED",
        message: "Firebase Remote Config API has not been used in project 999 before or it is disabled.",
        details: [{ reason: "SERVICE_DISABLED" }],
      },
    };
    const { ctx } = recordingCtx(() => json(body, 403));
    await expect(getRemoteConfig.handler(ctx, { projectId: "acme-prod" })).rejects.toThrow(
      /Firebase API error 403 PERMISSION_DENIED: .*disabled\. The API must be enabled in the Google Cloud project that owns this server's google-firebase-remote-config OAuth client/,
    );
  });

  it("a missing scope says reconnect; a plain 403 names the role to ask for; a 404 points at the IDs", () => {
    // The body Google returned live to a grant without the needed scope.
    const scope = {
      error: {
        code: 403,
        status: "PERMISSION_DENIED",
        message: "Request had insufficient authentication scopes.",
        details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
      },
    };
    expect(firebaseApiError(403, scope, "")).toMatch(/without the scope.*reconnect Firebase/);
    expect(firebaseApiError(403, { error: { message: "denied", status: "PERMISSION_DENIED" } }, "")).toMatch(/Remote Config Viewer.*ask a project owner/);
    expect(firebaseApiError(404, { error: { message: "not found", status: "NOT_FOUND" } }, "")).toMatch(/Check the project ID/);
  });

  it("a non-JSON error body still yields a message", async () => {
    const { ctx } = recordingCtx(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(listProjects.handler(ctx, {})).rejects.toThrow("Firebase API error 502: <html>bad gateway</html>.");
  });
});

const ALL_TOOLS = [
  "google_firebase_rc_delete_experiment",
  "google_firebase_rc_delete_rollout",
  "google_firebase_rc_diff",
  "google_firebase_rc_download_defaults",
  "google_firebase_rc_get",
  "google_firebase_rc_list_experiments",
  "google_firebase_rc_list_projects",
  "google_firebase_rc_list_rollouts",
  "google_firebase_rc_list_versions",
  "google_firebase_rc_preview_update",
  "google_firebase_rc_publish_template",
  "google_firebase_rc_rollback",
  "google_firebase_rc_update",
];

// Every tool that changes Remote Config, experiments or rollouts.
const WRITE_TOOLS = new Set([
  "google_firebase_rc_update",
  "google_firebase_rc_publish_template",
  "google_firebase_rc_rollback",
  "google_firebase_rc_delete_experiment",
  "google_firebase_rc_delete_rollout",
]);

describe("manifest", () => {
  it("every tool is viewer-only and belongs to google-firebase-remote-config; writes are destructive, the rest read", () => {
    const all = Object.values(tools) as any[];
    expect(all.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const t of all) {
      expect(t.effect, t.name).toBe(WRITE_TOOLS.has(t.name) ? "destructive" : "read");
      // A Space never lends its owner's access to these: each viewer acts with their own.
      expect(t.delegable, t.name).toBe(false);
      expect(t.integration).toBe("google-firebase-remote-config");
      expect(t.name.startsWith("google_firebase_rc_")).toBe(true);
    }
  });

  it("declares no curl proxy, so no raw request can skip the write tools' guards", async () => {
    const manifest = (await import("../../plugins/google-firebase-remote-config/manifest")).default as any;
    expect(manifest.proxy).toBeUndefined();
    expect(manifest.description).not.toMatch(/read-only/i);
  });

  it("the loaded registry lists all 13 tools with delegable: false, which is what a delegated Space call checks", async () => {
    await loadPlugins();
    const loaded = registry.listToolsByIntegration("google-firebase-remote-config");
    expect(loaded.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const t of loaded) {
      expect(t.delegable).toBe(false);
      expect((t as any).effect).toBe(WRITE_TOOLS.has(t.name) ? "destructive" : "read");
    }
  });
});

// ---------------------------------------------------------------------------
// Writes: pure operations and checks
// ---------------------------------------------------------------------------

const keysOf = (t: RcTemplate) => flattenParameters(t).map((p) => [p.key, p.group]);

describe("rc-core: edit operations", () => {
  it("never mutates the template it is given", () => {
    const live = template();
    const before = JSON.stringify(live);
    applyOperations(live, [
      { op: "set_parameter", key: "welcome_text", defaultValue: "Hello" },
      { op: "delete_parameter", key: "max_items" },
      { op: "set_condition", name: "ios", expression: "device.os == 'ios'" },
      { op: "set_group", name: "checkout", description: "New" },
    ]);
    expect(JSON.stringify(live)).toBe(before);
  });

  it("drops the version block: an edit result carries content only", () => {
    expect(applyOperations(template(), []).template.version).toBeUndefined();
  });

  it("set_parameter on an existing key changes only the fields given and keeps its group", () => {
    const { template: t, errors } = applyOperations(template(), [{ op: "set_parameter", key: "checkout_fee", defaultValue: "2" }]);
    expect(errors).toEqual([]);
    expect(t.parameterGroups!.checkout.parameters!.checkout_fee).toEqual({ defaultValue: { value: "2" }, valueType: "NUMBER" });
  });

  it("set_parameter creates a parameter: STRING by default, top level unless a group is named, group created if missing", () => {
    const { template: t, errors } = applyOperations(template(), [
      { op: "set_parameter", key: "banner", defaultValue: "hi" },
      { op: "set_parameter", key: "promo_on", defaultValue: { value: "true" }, valueType: "BOOLEAN", group: "promo", description: "Promo switch" },
    ]);
    expect(errors).toEqual([]);
    expect(t.parameters!.banner).toEqual({ defaultValue: { value: "hi" }, valueType: "STRING" });
    expect(t.parameterGroups!.promo.parameters!.promo_on).toEqual({
      defaultValue: { value: "true" },
      valueType: "BOOLEAN",
      description: "Promo switch",
    });
  });

  it("set_parameter replaces the conditional value map, {} removes it, \"\" removes the description; useInAppDefault is a value", () => {
    const { template: t } = applyOperations(template(), [
      { op: "set_parameter", key: "max_items", conditionalValues: { beta: "20", android: { useInAppDefault: true } } },
      { op: "set_parameter", key: "welcome_text", description: "x" },
      { op: "set_parameter", key: "welcome_text", description: "" },
    ]);
    expect(t.parameters!.max_items.conditionalValues).toEqual({ beta: { value: "20" }, android: { useInAppDefault: true } });
    expect(t.parameters!.welcome_text.description).toBeUndefined();
    const { template: t2 } = applyOperations(template(), [{ op: "set_parameter", key: "max_items", conditionalValues: {} }]);
    expect(t2.parameters!.max_items.conditionalValues).toBeUndefined();
  });

  it("set_parameter with a group moves the parameter; group null moves it to top level", () => {
    const { template: t } = applyOperations(template(), [
      { op: "set_parameter", key: "welcome_text", defaultValue: "Yo", group: "checkout" },
      { op: "set_parameter", key: "checkout_fee", defaultValue: "1", group: null },
    ]);
    expect(keysOf(t)).toEqual([
      ["checkout_enabled", "checkout"],
      ["checkout_fee", null],
      ["max_items", null],
      ["welcome_text", "checkout"],
    ]);
  });

  it("a new parameter without defaultValue is an error, not a guess", () => {
    const { errors } = applyOperations(template(), [{ op: "set_parameter", key: "nope", valueType: "STRING" }]);
    expect(errors).toEqual([expect.stringMatching(/^operations\[0\] set_parameter: "nope" is a new parameter and needs defaultValue/)]);
  });

  it("delete_parameter removes from top level or a group; a missing key is an error", () => {
    const { template: t, errors } = applyOperations(template(), [
      { op: "delete_parameter", key: "checkout_fee" },
      { op: "delete_parameter", key: "welcome_text" },
      { op: "delete_parameter", key: "ghost" },
    ]);
    expect(keysOf(t)).toEqual([["checkout_enabled", "checkout"], ["max_items", null]]);
    expect(errors).toEqual(['operations[2] delete_parameter: no parameter "ghost"']);
  });

  it("move_parameter moves between groups and to top level; a missing key is an error", () => {
    const { template: t, errors } = applyOperations(template(), [
      { op: "move_parameter", key: "max_items", group: "limits" },
      { op: "move_parameter", key: "checkout_enabled", group: null },
      { op: "move_parameter", key: "ghost", group: null },
    ]);
    expect(keysOf(t)).toEqual([
      ["checkout_enabled", null],
      ["checkout_fee", "checkout"],
      ["max_items", "limits"],
      ["welcome_text", null],
    ]);
    expect(t.parameters!.checkout_enabled).toEqual({ defaultValue: { value: "true" }, valueType: "BOOLEAN" });
    expect(errors).toEqual(['operations[2] move_parameter: no parameter "ghost"']);
  });

  it("set_group sets or creates a group's description and keeps its parameters", () => {
    const { template: t } = applyOperations(template(), [
      { op: "set_group", name: "checkout", description: "Pay flow" },
      { op: "set_group", name: "empty", description: "Later" },
    ]);
    expect(t.parameterGroups!.checkout.description).toBe("Pay flow");
    expect(Object.keys(t.parameterGroups!.checkout.parameters!)).toEqual(["checkout_enabled", "checkout_fee"]);
    expect(t.parameterGroups!.empty).toEqual({ parameters: {}, description: "Later" });
  });

  it("set_condition adds at the end or at a position, updates in place, and can move one (order decides which wins)", () => {
    const { template: t, errors } = applyOperations(template(), [
      { op: "set_condition", name: "ios", expression: "device.os == 'ios'", tagColor: "BLUE" },
      { op: "set_condition", name: "vip", expression: "app.userProperty['vip'] == 'true'", position: 0 },
      { op: "set_condition", name: "android", expression: "device.os == 'android' && app.version > '2'" },
      { op: "set_condition", name: "beta", position: 99 },
    ]);
    expect(errors).toEqual([]);
    expect(t.conditions!.map((c) => c.name)).toEqual(["vip", "android", "ios", "beta"]);
    expect(t.conditions![1].expression).toBe("device.os == 'android' && app.version > '2'");
    expect(t.conditions![2]).toEqual({ name: "ios", expression: "device.os == 'ios'", tagColor: "BLUE" });
  });

  it("a new condition needs an expression; server-template conditions are structured, so set_condition is refused there", () => {
    expect(applyOperations(template(), [{ op: "set_condition", name: "new" }]).errors[0]).toMatch(/needs an expression/);
    expect(
      applyOperations(template(), [{ op: "set_condition", name: "x", expression: "true" }], { structuredConditions: true }).errors[0],
    ).toMatch(/server-template conditions are structured/);
  });

  it("delete_condition refuses a condition still in use, unless the same call removes the uses first", () => {
    const used = applyOperations(template(), [{ op: "delete_condition", name: "android" }]);
    expect(used.errors).toEqual([expect.stringMatching(/"android" is still used by max_items/)]);
    expect(used.template.conditions!.map((c) => c.name)).toEqual(["android", "beta"]);
    const freed = applyOperations(template(), [
      { op: "set_parameter", key: "max_items", conditionalValues: {} },
      { op: "delete_condition", name: "android" },
      { op: "delete_condition", name: "ghost" },
    ]);
    expect(freed.template.conditions!.map((c) => c.name)).toEqual(["beta"]);
    expect(freed.errors).toEqual(['operations[2] delete_condition: no condition "ghost"']);
  });

  it("the operation schema accepts only writable values and known operations", () => {
    const ok = (o: unknown) => operationSchema.safeParse(o).success;
    expect(ok({ op: "set_parameter", key: "k", defaultValue: "v" })).toBe(true);
    expect(ok({ op: "set_parameter", key: "k", defaultValue: { useInAppDefault: true } })).toBe(true);
    expect(ok({ op: "set_parameter", key: "k", defaultValue: { experimentValue: { experimentId: "1" } } })).toBe(false);
    expect(ok({ op: "set_parameter", key: "k", defaultValue: { rolloutValue: {} } })).toBe(false);
    expect(ok({ op: "set_parameter", key: "k", defaultValue: { value: "v", useInAppDefault: true } })).toBe(false);
    expect(ok({ op: "set_parameter", key: "k", valueType: "DATE" })).toBe(false);
    expect(ok({ op: "set_condition", name: "c", tagColor: "RED" })).toBe(false);
    expect(ok({ op: "rename_parameter", key: "k" })).toBe(false);
    expect(ok({ op: "delete_parameter", key: "k", extra: 1 })).toBe(false);
  });
});

const withExperiment = (): RcTemplate =>
  template({
    parameters: {
      welcome_text: { defaultValue: { value: "Hi" }, valueType: "STRING" },
      max_items: {
        defaultValue: { value: "10" },
        conditionalValues: {
          android: { value: "5" },
          beta: { experimentValue: { experimentId: "12", variantValue: [{ variantId: "A", value: "7" }] } },
        },
        valueType: "NUMBER",
      },
      promo: { defaultValue: { rolloutValue: { rolloutId: "rollout_1", value: "on", percent: 10 } }, valueType: "STRING" },
      feed: { defaultValue: { personalizationValue: { personalizationId: "p1" } }, valueType: "JSON" },
    },
  });

describe("rc-core: protected values (experiments, rollouts, personalizations)", () => {
  it("allows edits that leave every protected value as it is", () => {
    const live = withExperiment();
    const { template: next } = applyOperations(live, [
      { op: "set_parameter", key: "max_items", defaultValue: "12" },
      { op: "set_parameter", key: "max_items", conditionalValues: { android: "4", beta: live.parameters!.max_items.conditionalValues.beta } },
      { op: "move_parameter", key: "promo", group: "checkout" },
      { op: "set_parameter", key: "feed", description: "Feed layout" },
    ]);
    expect(protectedViolations(live, next)).toEqual([]);
  });

  it("refuses overwriting an experiment, rollout or personalization value", () => {
    const live = withExperiment();
    const { template: next } = applyOperations(live, [
      { op: "set_parameter", key: "promo", defaultValue: "off" },
      { op: "set_parameter", key: "feed", defaultValue: "{}" },
      { op: "set_parameter", key: "max_items", conditionalValues: { android: "5" } },
    ]);
    const v = protectedViolations(live, next);
    expect(v).toHaveLength(3);
    expect(v[0]).toMatch(/^feed: its default value belongs to a running experiment, rollout or personalization \(personalizationValue\); change it in the Firebase console/);
    expect(v[1]).toMatch(/^max_items: its value for condition "beta" belongs to .*\(experimentValue\)/);
    expect(v[2]).toMatch(/^promo: its default value belongs to .*\(rolloutValue\)/);
  });

  it("refuses deleting a parameter that holds one", () => {
    const live = withExperiment();
    const { template: next } = applyOperations(live, [{ op: "delete_parameter", key: "promo" }]);
    expect(protectedViolations(live, next)).toEqual([expect.stringMatching(/^promo: .*rolloutValue.*delete the parameter in the Firebase console/)]);
  });

  it("refuses a value type change on a parameter that holds one", () => {
    const live = withExperiment();
    const { template: next } = applyOperations(live, [{ op: "set_parameter", key: "max_items", valueType: "STRING" }]);
    expect(protectedViolations(live, next)).toEqual([expect.stringMatching(/^max_items: .*valueType cannot change here/)]);
  });

  it("refuses adding one, which the API cannot create (a whole-template publish)", () => {
    const live = template();
    const next = template({
      parameters: { ...live.parameters, sneaky: { defaultValue: { experimentValue: { experimentId: "9" } }, valueType: "STRING" } },
    });
    expect(protectedViolations(live, next)).toEqual([expect.stringMatching(/^sneaky: the default value would be set to experimentValue, which the API cannot create/)]);
  });
});

describe("rc-core: local validation", () => {
  const changed = (over: Record<string, any>) => template({ parameters: { ...template().parameters, ...over } });

  it("a valid edit has no errors", () => {
    expect(validateTemplate(changed({ welcome_text: { defaultValue: { value: "Yo" }, valueType: "STRING" } }), template())).toEqual([]);
  });

  it("values must match the parameter's valueType", () => {
    expect(valueTypeError("NUMBER", "3.5")).toBeNull();
    expect(valueTypeError("NUMBER", "-2e3")).toBeNull();
    expect(valueTypeError("NUMBER", "abc")).toMatch(/not a number/);
    expect(valueTypeError("NUMBER", "")).toMatch(/not a number/);
    expect(valueTypeError("NUMBER", "Infinity")).toMatch(/not a number/);
    expect(valueTypeError("BOOLEAN", "true")).toBeNull();
    expect(valueTypeError("BOOLEAN", "yes")).toMatch(/not true or false/);
    expect(valueTypeError("JSON", '{"a":1}')).toBeNull();
    expect(valueTypeError("JSON", "{a:1}")).toMatch(/not valid JSON/);
    expect(valueTypeError("STRING", "anything")).toBeNull();
    expect(valueTypeError(undefined, "anything")).toBeNull();
    const errs = validateTemplate(
      changed({ max_items: { defaultValue: { value: "ten" }, conditionalValues: { android: { value: "x" } }, valueType: "NUMBER" } }),
      template(),
    );
    expect(errs).toEqual([
      expect.stringMatching(/^max_items: defaultValue "ten" is not a number/),
      expect.stringMatching(/^max_items: conditionalValues\["android"\] "x" is not a number/),
    ]);
  });

  it("only parameters that changed are type-checked, so an old odd value never blocks an unrelated edit", () => {
    const odd = changed({ legacy: { defaultValue: { value: "1" }, valueType: "BOOLEAN" } });
    expect(validateTemplate(odd, odd)).toEqual([]);
    expect(validateTemplate(odd, template())).toEqual([expect.stringMatching(/^legacy: defaultValue "1" is not true or false/)]);
  });

  it("every conditional value must name an existing condition (checked everywhere)", () => {
    const t = changed({ welcome_text: { defaultValue: { value: "Hi" }, conditionalValues: { gone: { value: "x" } } } });
    expect(validateTemplate(t, t)).toEqual(['welcome_text: conditionalValues names condition "gone", which does not exist']);
  });

  it("new keys start with a letter or _, and are at most 256 characters", () => {
    expect(validateTemplate(changed({ "1bad": { defaultValue: { value: "x" } } }), template())).toEqual([
      "1bad: a key must start with a letter or _",
    ]);
    expect(validateTemplate(changed({ _ok: { defaultValue: { value: "x" } } }), template())).toEqual([]);
    const long = "k".repeat(LIMITS.keyLength + 1);
    expect(validateTemplate(changed({ [long]: { defaultValue: { value: "x" } } }), template())[0]).toMatch(/keys are limited to 256/);
  });

  it("each value sets exactly one kind; unknown valueTypes and long descriptions are refused", () => {
    const errs = validateTemplate(
      changed({
        a: { defaultValue: { value: "x", useInAppDefault: true } },
        b: { defaultValue: {} },
        c: { defaultValue: { value: "x" }, valueType: "DATE" },
        d: { defaultValue: { value: "x" }, description: "d".repeat(257) },
      }),
      template(),
    );
    expect(errs).toEqual([
      expect.stringMatching(/^a: defaultValue must set exactly one of/),
      expect.stringMatching(/^b: defaultValue must set exactly one of/),
      expect.stringMatching(/^c: valueType must be one of/),
      expect.stringMatching(/^d: description is limited to 256/),
    ]);
  });

  it("limits: parameter count, condition count, condition and group names, group descriptions, total value length", () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.parameters + 1 }, (_, i) => [`p${i}`, { defaultValue: { value: "" } }]));
    expect(validateTemplate({ parameters: many }, { parameters: many })).toEqual([`3001 parameters: the limit is 3000`]);
    const conds = Array.from({ length: LIMITS.conditions + 1 }, (_, i) => ({ name: `c${i}`, expression: "true" }));
    expect(validateTemplate({ conditions: conds })).toEqual(["2001 conditions: the limit is 2000"]);
    expect(validateTemplate({ conditions: [{ name: "n".repeat(257), expression: "true" }] })[0]).toMatch(/names are limited to 256/);
    expect(validateTemplate({ parameterGroups: { ["g".repeat(257)]: {} } })[0]).toMatch(/names are limited to 256/);
    expect(validateTemplate({ parameterGroups: { g: { description: "d".repeat(257) } } })[0]).toMatch(/description is limited to 256/);
    const big = { parameters: { a: { defaultValue: { value: "x".repeat(600_000) } }, b: { defaultValue: { value: "y".repeat(400_001) } } } };
    expect(validateTemplate(big, big)).toEqual(["values total 1000001 characters: the limit is 1000000"]);
  });

  it("duplicate keys across groups and duplicate condition names are refused", () => {
    const t = template({
      parameters: { ...template().parameters, checkout_fee: { defaultValue: { value: "1" } } },
      conditions: [...template().conditions!, { name: "beta", expression: "true" }],
    });
    expect(validateTemplate(t, t)).toEqual([
      "checkout_fee: appears more than once (a key is unique across groups)",
      'condition "beta" appears more than once',
    ]);
  });
});

describe("rc-core: publish body and description", () => {
  it("stamps the version description, trimmed to 1,024 characters", () => {
    expect(stampDescription("  raise limit  ")).toBe("workbench: raise limit");
    expect(stampDescription()).toBe("workbench");
    expect(stampDescription("   ")).toBe("workbench");
    expect(stampDescription("x".repeat(2000))).toHaveLength(LIMITS.versionDescriptionLength);
  });

  it("sends the content and only the description of the version block", () => {
    const body = publishBody(template(), "note");
    expect(Object.keys(body).sort()).toEqual(["conditions", "parameterGroups", "parameters", "version"]);
    expect(body.version).toEqual({ description: "workbench: note" });
    expect(publishBody({})).toEqual({ conditions: [], parameters: {}, parameterGroups: {}, version: { description: "workbench" } });
  });

  it("the diff reports group description changes, and isEmptyDiff sees any change", () => {
    const a = template();
    const b = template({ parameterGroups: { ...a.parameterGroups, checkout: { ...a.parameterGroups!.checkout, description: "Pay" }, extra: {} } });
    const d = diffTemplates(a, b);
    expect(d.groups).toEqual({ added: ["extra"], removed: [], changed: [{ name: "checkout", from: "Checkout flow", to: "Pay" }] });
    expect(isEmptyDiff(d)).toBe(false);
    expect(isEmptyDiff(diffTemplates(a, template()))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Writes: handlers against a mocked Google
// ---------------------------------------------------------------------------

const ETAG = "etag-123456-7";
const live7 = () => template();

/** A fake Remote Config API: GET returns `live` with an ETag, PUT echoes a published version. */
function fakeRc(opts: { live?: RcTemplate; etag?: string | null; put?: (c: Call) => Response; validate?: (c: Call) => Response; post?: (c: Call) => Response; versions?: Record<string, RcTemplate> } = {}) {
  const live = opts.live ?? live7();
  return recordingCtx((url, init) => {
    const method = init?.method ?? "GET";
    const call: Call = { url, method, headers: new Headers(init?.headers), body: init?.body as string | undefined };
    if (method === "GET") {
      const m = url.match(/[?&]versionNumber=(\d+)/);
      if (m) return json(opts.versions?.[m[1]] ?? template({ version: { versionNumber: m[1] } }));
      const headers: Record<string, string> = {};
      if (opts.etag !== null) headers.ETag = opts.etag ?? ETAG;
      return json(live, 200, headers);
    }
    if (method === "PUT" && /validate_only=true/.test(url)) {
      return opts.validate ? opts.validate(call) : json(JSON.parse(init!.body as string), 200, { ETag: "etag-123456-0" });
    }
    if (method === "PUT") {
      if (opts.put) return opts.put(call);
      const sent = JSON.parse(init!.body as string);
      return json({ ...sent, version: { versionNumber: "8", description: sent.version.description, updateOrigin: "REST_API" } }, 200, { ETag: "etag-123456-8" });
    }
    if (method === "POST") return opts.post ? opts.post(call) : json({ ...live, version: { versionNumber: "8", rollbackSource: "5" } });
    return json({});
  });
}

const setWelcome = [{ op: "set_parameter", key: "welcome_text", defaultValue: "Hello" }];

describe("google_firebase_rc_preview_update", () => {
  it("reads the live template, returns the diff and baseVersion, and only ever sends a validate-only PUT", async () => {
    const { ctx, calls } = fakeRc();
    const out = await previewUpdate.handler(ctx, { projectId: "acme-prod", operations: setWelcome });
    expect(out).toMatchObject({ baseVersion: "7", valid: true, nothingToChange: false, errors: [], googleValidation: { ok: true } });
    expect(out.diff.changed.map((c: any) => c.key)).toEqual(["welcome_text"]);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT"]);
    for (const c of calls.filter((c) => c.method !== "GET")) {
      expect(c.url).toBe(`${RC_BASE}acme-prod/remoteConfig?validate_only=true`);
    }
    expect(calls[1].headers.get("If-Match")).toBe(ETAG);
    expect(calls[0].headers.get("Accept-Encoding")).toBe("gzip");
  });

  it("reports local errors and protected values without asking Google", async () => {
    const { ctx, calls } = fakeRc({ live: withExperiment() });
    const out = await previewUpdate.handler(ctx, {
      projectId: "acme-prod",
      operations: [
        { op: "set_parameter", key: "max_items", defaultValue: "lots" },
        { op: "set_parameter", key: "promo", defaultValue: "off" },
        { op: "delete_parameter", key: "ghost" },
      ],
    });
    expect(out.valid).toBe(false);
    expect(out.errors).toEqual([
      'operations[2] delete_parameter: no parameter "ghost"',
      expect.stringMatching(/^promo: its default value belongs to .*\(rolloutValue\)/),
      expect.stringMatching(/^max_items: defaultValue "lots" is not a number/),
    ]);
    expect(out.googleValidation).toEqual({ ok: null, skipped: "fix the errors first" });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("a Viewer refused by Google's dry run still gets the diff, with the refusal as a field", async () => {
    const { ctx } = fakeRc({ validate: () => json({ error: { code: 403, status: "PERMISSION_DENIED", message: "denied" } }, 403) });
    const out = await previewUpdate.handler(ctx, { projectId: "acme-prod", operations: setWelcome });
    expect(out.valid).toBe(false);
    expect(out.googleValidation.ok).toBe(false);
    expect(out.googleValidation.error).toMatch(/Firebase Remote Config Admin role/);
    expect(out.diff.summary.changed).toBe(1);
  });

  it("an edit that changes nothing is reported, and Google is not asked", async () => {
    const { ctx, calls } = fakeRc();
    const out = await previewUpdate.handler(ctx, { projectId: "acme-prod", operations: [{ op: "set_parameter", key: "welcome_text", defaultValue: "Hi" }] });
    expect(out).toMatchObject({ nothingToChange: true, valid: false });
    expect(calls).toHaveLength(1);
  });

  it("a project that never published starts from baseVersion 0", async () => {
    const { ctx } = fakeRc({ live: {} });
    const out = await previewUpdate.handler(ctx, { projectId: "acme-prod", operations: setWelcome });
    expect(out.baseVersion).toBe("0");
    expect(out.diff.added.map((p: any) => p.key)).toEqual(["welcome_text"]);
  });

  it("the server template uses the firebase-server namespace path", async () => {
    const { ctx, calls } = fakeRc();
    await previewUpdate.handler(ctx, { projectId: "acme-prod", template: "server", operations: setWelcome });
    expect(calls.map((c) => c.url)).toEqual([
      `${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig`,
      `${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig?validate_only=true`,
    ]);
  });
});

describe("dry-run tripwire", () => {
  // Google answers a real dry run with an ETag ending in "-0". Any other reply may
  // mean the request was taken as a publish, so nothing carries on as if valid.
  const notADryRun = () => json({}, 200, { ETag: "etag-123456-8" });

  it("preview stops loudly instead of reporting the template as valid", async () => {
    const { ctx, calls } = fakeRc({ validate: notADryRun });
    const err = await previewUpdate.handler(ctx, { projectId: "acme-prod", operations: setWelcome }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DryRunNotConfirmedError);
    expect((err as Error).message).toMatch(/may have published.*google_firebase_rc_rollback/);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT"]);
  });

  it("a reply with no ETag at all is not taken as a dry run either", async () => {
    const { ctx } = fakeRc({ validate: () => json({}, 200) });
    await expect(previewUpdate.handler(ctx, { projectId: "acme-prod", operations: setWelcome })).rejects.toBeInstanceOf(DryRunNotConfirmedError);
  });

  it("update stops before its real publish", async () => {
    const { ctx, calls } = fakeRc({ validate: notADryRun });
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: "7" })).rejects.toBeInstanceOf(
      DryRunNotConfirmedError,
    );
    expect(calls.filter((c) => c.method === "PUT" && !c.url.includes("validate_only=true"))).toEqual([]);
  });
});

describe("google_firebase_rc_update", () => {
  it("re-reads, validates, then publishes once with the read's ETag and the stamped description", async () => {
    const { ctx, calls } = fakeRc();
    const out = await updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: "7", description: "greet louder" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${RC_BASE}acme-prod/remoteConfig`,
      `PUT ${RC_BASE}acme-prod/remoteConfig?validate_only=true`,
      `PUT ${RC_BASE}acme-prod/remoteConfig`,
    ]);
    const publish = calls[2];
    // The ETag of the GET, never the validate response's "-0" ETag, never "*".
    expect(publish.headers.get("If-Match")).toBe(ETAG);
    expect(publish.headers.get("Content-Type")).toBe("application/json; UTF-8");
    const body = JSON.parse(publish.body!);
    expect(body.version).toEqual({ description: "workbench: greet louder" });
    expect(body.parameters.welcome_text.defaultValue).toEqual({ value: "Hello" });
    expect(body.parameterGroups.checkout.parameters.checkout_fee).toBeDefined();
    expect(body.conditions.map((c: any) => c.name)).toEqual(["android", "beta"]);
    expect(out).toMatchObject({ published: true, previousVersion: "7", version: { versionNumber: "8", description: "workbench: greet louder" } });
    expect((out as any).changed).toEqual([{ key: "welcome_text", fields: ["defaultValue"] }]);
  });

  it("strips the output-only version fields from what it publishes", async () => {
    const { ctx, calls } = fakeRc();
    await updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 });
    for (const c of calls.filter((c) => c.method === "PUT")) {
      expect(JSON.parse(c.body!).version).toEqual({ description: "workbench" });
    }
  });

  it("refuses when the live version moved since the preview, and sends nothing", async () => {
    const { ctx, calls } = fakeRc();
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 6 })).rejects.toThrow(
      /live Remote Config template is version 7, not 6.*preview_update again.*Nothing was changed/,
    );
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("refuses without an ETag rather than publishing unguarded", async () => {
    const { ctx, calls } = fakeRc({ etag: null });
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(/no ETag/);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("refuses local errors and protected values before any PUT", async () => {
    const { ctx, calls } = fakeRc({ live: withExperiment() });
    await expect(
      updateRemoteConfig.handler(ctx, {
        projectId: "acme-prod",
        operations: [{ op: "delete_parameter", key: "max_items" }],
        baseVersion: 7,
      }),
    ).rejects.toThrow(/Nothing was published\. Fix these first:\n- max_items: its value for condition "beta" belongs to .*\(experimentValue\)/);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("does not publish an edit that changes nothing", async () => {
    const { ctx, calls } = fakeRc();
    const out = await updateRemoteConfig.handler(ctx, {
      projectId: "acme-prod",
      operations: [{ op: "move_parameter", key: "welcome_text", group: null }],
      baseVersion: 7,
    });
    expect(out).toMatchObject({ published: false, version: "7" });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("a failed dry run stops before the publish", async () => {
    const { ctx, calls } = fakeRc({ validate: () => json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "bad expression" } }, 400) });
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(
      "Firebase API error 400 INVALID_ARGUMENT: bad expression.",
    );
    // The re-read finds the same version, so Google's own message stands.
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "GET"]);
  });

  it("a publish that collides with a newer publish says the template moved, not Google's message", async () => {
    // Live 2026-12-11: two racing updates adding the same key. Both dry runs
    // passed; the loser's publish got "400 DUPLICATE_KEY", not a stale-ETag
    // status. (Different keys: the loser got "412 [VERSION_MISMATCH]".)
    let reads = 0;
    const { ctx, calls } = recordingCtx((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        reads += 1;
        return reads === 1 ? json(live7(), 200, { ETag: ETAG }) : json(template({ version: { versionNumber: "8" } }), 200, { ETag: "etag-123456-8" });
      }
      if (/validate_only=true/.test(url)) return json(JSON.parse(init!.body as string), 200, { ETag: "etag-123456-0" });
      return json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "[VALIDATION_ERROR]: DUPLICATE_KEY Duplicate parameter key: welcome_text" } }, 400);
    });
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(
      /Nothing was published: the live template moved from version 7 to 8 during this call\. Remote Config changed since you read it/,
    );
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "PUT", "GET"]);
  });

  it("a dry run that fails after someone published says the same", async () => {
    let reads = 0;
    const { ctx, calls } = recordingCtx((_url, init) => {
      if ((init?.method ?? "GET") === "GET") {
        reads += 1;
        return reads === 1 ? json(live7(), 200, { ETag: ETAG }) : json(template({ version: { versionNumber: "8" } }), 200, { ETag: "etag-123456-8" });
      }
      return json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "[VALIDATION_ERROR]: DUPLICATE_KEY" } }, 400);
    });
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(/moved from version 7 to 8/);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "GET"]);
  });

  it("a stale ETag (409, or a 400 naming the version) says to preview again", async () => {
    const conflict = fakeRc({ put: () => json({ error: { code: 409, status: "ABORTED", message: "Conflict" } }, 409) });
    await expect(updateRemoteConfig.handler(conflict.ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(
      /409 ABORTED: Conflict\. Remote Config changed since you read it: run google_firebase_rc_preview_update again/,
    );
    const mismatch = fakeRc({
      put: () => json({ error: { code: 400, status: "FAILED_PRECONDITION", message: "Version mismatch: ETag is stale" } }, 400),
    });
    await expect(updateRemoteConfig.handler(mismatch.ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(
      /preview_update again/,
    );
    // What Google actually sent for a stale ETag on publish (live 2026-12-11).
    const live412 = fakeRc({
      put: () =>
        json({ error: { code: 412, status: "FAILED_PRECONDITION", message: "[VERSION_MISMATCH]: Expected version 4, found 5 for project: ProjectKey{projectNumber=1, namespace=firebase}" } }, 412),
    });
    await expect(updateRemoteConfig.handler(live412.ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(
      /412 FAILED_PRECONDITION: \[VERSION_MISMATCH\].*Remote Config changed since you read it/,
    );
  });

  it("a 403 on publish names the Admin role", async () => {
    const { ctx } = fakeRc({ put: () => json({ error: { code: 403, status: "PERMISSION_DENIED", message: "denied" } }, 403) });
    await expect(updateRemoteConfig.handler(ctx, { projectId: "acme-prod", operations: setWelcome, baseVersion: 7 })).rejects.toThrow(
      /publishing, rolling back and deleting need the Firebase Remote Config Admin role/,
    );
  });

  it("requires baseVersion", () => {
    expect(updateRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", operations: setWelcome }).success).toBe(false);
    expect(updateRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", operations: setWelcome, baseVersion: "0" }).success).toBe(true);
    expect(updateRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", operations: [], baseVersion: 7 }).success).toBe(false);
  });

  it("publishes the server template on its own path", async () => {
    const { ctx, calls } = fakeRc();
    await updateRemoteConfig.handler(ctx, { projectId: "acme-prod", template: "server", operations: setWelcome, baseVersion: 7 });
    expect(calls[2].url).toBe(`${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig`);
  });
});

describe("firebaseApiError: write hints", () => {
  it("a write 403 names the Admin role; a read 403 still names Viewer; a scope 403 still says reconnect", () => {
    const denied = { error: { message: "denied", status: "PERMISSION_DENIED" } };
    expect(firebaseApiError(403, denied, "", "write")).toMatch(/Firebase Remote Config Admin role/);
    expect(firebaseApiError(403, denied, "")).toMatch(/Remote Config Viewer/);
    expect(firebaseApiError(403, { error: { message: "Request had insufficient authentication scopes." } }, "", "write")).toMatch(/reconnect Firebase/);
  });

  it("only writes map a conflict to 'preview again'; an unrelated 400 does not", () => {
    expect(firebaseApiError(409, { error: { message: "x" } }, "", "write")).toMatch(/preview_update again/);
    expect(firebaseApiError(412, { error: { message: "x" } }, "", "write")).toMatch(/preview_update again/);
    expect(firebaseApiError(400, { error: { message: "Invalid If-Match header" } }, "", "write")).toMatch(/preview_update again/);
    expect(firebaseApiError(400, { error: { message: "Precondition check failed.", status: "FAILED_PRECONDITION" } }, "", "write")).toMatch(
      /preview_update again/,
    );
    expect(firebaseApiError(400, { error: { message: "Parameter key is invalid", status: "INVALID_ARGUMENT" } }, "", "write")).not.toMatch(
      /preview_update again/,
    );
    // "etag" only as a word: a parameter named budgetag_x is not a stale-ETag error.
    expect(firebaseApiError(400, { error: { message: "budgetag_x is invalid" } }, "", "write")).not.toMatch(/preview_update again/);
    expect(firebaseApiError(409, { error: { message: "x" } }, "")).not.toMatch(/preview_update again/);
  });
});

describe("google_firebase_rc_publish_template", () => {
  const next = () => template({ parameters: { welcome_text: { defaultValue: { value: "Hello" }, valueType: "STRING" } } });

  it("checks the version, validates, then publishes the whole template with If-Match", async () => {
    const { ctx, calls } = fakeRc();
    const out = await publishTemplate.handler(ctx, {
      projectId: "acme-prod",
      remoteConfig: { ...next(), version: { versionNumber: "3", updateUser: { email: "dev@example.com" } } },
      baseVersion: 7,
      description: "import",
    });
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "PUT"]);
    expect(calls[2].headers.get("If-Match")).toBe(ETAG);
    const body = JSON.parse(calls[2].body!);
    expect(body.version).toEqual({ description: "workbench: import" });
    expect(Object.keys(body.parameters)).toEqual(["welcome_text"]);
    expect(out).toMatchObject({ published: true, removed: ["max_items"], changed: [{ key: "welcome_text", fields: ["defaultValue"] }] });
  });

  it("refuses a moved version", async () => {
    const { ctx, calls } = fakeRc();
    await expect(publishTemplate.handler(ctx, { projectId: "acme-prod", remoteConfig: next(), baseVersion: "8" })).rejects.toThrow(/version 7, not 8/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a template that drops an experiment value or has a bad value", async () => {
    const { ctx, calls } = fakeRc({ live: withExperiment() });
    await expect(
      publishTemplate.handler(ctx, {
        projectId: "acme-prod",
        remoteConfig: { conditions: template().conditions, parameters: { n: { defaultValue: { value: "x" }, valueType: "NUMBER" } } },
        baseVersion: 7,
      }),
    ).rejects.toThrow(/max_items: .*experimentValue[\s\S]*n: defaultValue "x" is not a number/);
    expect(calls).toHaveLength(1);
  });
});

describe("google_firebase_rc_rollback", () => {
  it("checks the live version, then POSTs :rollback with the version number as a string", async () => {
    const { ctx, calls } = fakeRc();
    const out = await rollbackRemoteConfig.handler(ctx, { projectId: "acme-prod", versionNumber: 5, expectedCurrentVersion: "7" });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe(`${RC_BASE}acme-prod/remoteConfig:rollback`);
    expect(JSON.parse(post.body!)).toEqual({ versionNumber: "5" });
    expect(out).toMatchObject({ rolledBack: true, previousVersion: "7", version: { versionNumber: "8", rollbackSource: "5" } });
  });

  it("refuses when the live version is not the expected one, and when the target is already live", async () => {
    const moved = fakeRc();
    await expect(rollbackRemoteConfig.handler(moved.ctx, { projectId: "acme-prod", versionNumber: 5, expectedCurrentVersion: 6 })).rejects.toThrow(
      /version 7, not 6/,
    );
    expect(moved.calls.every((c) => c.method === "GET")).toBe(true);
    const same = fakeRc();
    await expect(rollbackRemoteConfig.handler(same.ctx, { projectId: "acme-prod", versionNumber: 7, expectedCurrentVersion: 7 })).rejects.toThrow(
      /already live/,
    );
    expect(same.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("refuses a rollback that would change an experiment, rollout or personalization value", async () => {
    const { ctx, calls } = fakeRc({ live: withExperiment(), versions: { "5": template({ version: { versionNumber: "5" } }) } });
    await expect(rollbackRemoteConfig.handler(ctx, { projectId: "acme-prod", versionNumber: 5, expectedCurrentVersion: 7 })).rejects.toThrow(
      /Not rolled back\. Fix these first:[\s\S]*experimentValue/,
    );
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("a 403 names the Admin role; the server template rolls back on its own path", async () => {
    const denied = fakeRc({ post: () => json({ error: { code: 403, message: "denied" } }, 403) });
    await expect(rollbackRemoteConfig.handler(denied.ctx, { projectId: "acme-prod", versionNumber: 5, expectedCurrentVersion: 7 })).rejects.toThrow(
      /Firebase Remote Config Admin role/,
    );
    const server = fakeRc();
    await rollbackRemoteConfig.handler(server.ctx, { projectId: "acme-prod", template: "server", versionNumber: 5, expectedCurrentVersion: 7 });
    expect(server.calls.find((c) => c.method === "POST")!.url).toBe(`${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig:rollback`);
  });
});

describe("google_firebase_rc_download_defaults", () => {
  it("asks for the format and returns the file text", async () => {
    const xml = '<?xml version="1.0"?><defaultsMap><entry><key>welcome_text</key><value>Hi</value></entry></defaultsMap>';
    const { ctx, calls } = recordingCtx(() => new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } }));
    const out = await downloadDefaults.handler(ctx, { projectId: "acme-prod", format: "XML" });
    expect(calls[0]).toMatchObject({ url: `${RC_BASE}acme-prod/remoteConfig:downloadDefaults?format=XML`, method: "GET" });
    expect(out).toEqual({ projectId: "acme-prod", format: "XML", content: xml });
    expect(downloadDefaults.inputSchema.safeParse({ projectId: "acme-prod", format: "YAML" }).success).toBe(false);
    const server = recordingCtx(() => new Response("{}", { status: 200 }));
    await downloadDefaults.handler(server.ctx, { projectId: "acme-prod", format: "JSON", template: "server" });
    expect(server.urls[0]).toBe(`${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig:downloadDefaults?format=JSON`);
  });
});

describe("experiments and rollouts", () => {
  const MGMT_PROJECT = "https://firebase.googleapis.com/v1beta1/projects/acme-prod";
  const withNumber = (reply: (url: string) => Response) =>
    recordingCtx((url) => (url === MGMT_PROJECT ? json({ projectId: "acme-prod", projectNumber: "123456" }) : reply(url)));

  it("list in the firebase namespace by project number (rollouts refuse a project ID)", async () => {
    const { ctx, calls } = withNumber((url) => json(url.includes("/experiments") ? { experiments: [{ name: "e1" }], nextPageToken: "n" } : { rollouts: [] }));
    expect(await listExperiments.handler(ctx, { projectId: "acme-prod" })).toEqual({ projectId: "acme-prod", experiments: [{ name: "e1" }], nextPageToken: "n" });
    expect(await listRollouts.handler(ctx, { projectId: "acme-prod", pageToken: "p" })).toEqual({
      projectId: "acme-prod",
      rollouts: [],
      nextPageToken: null,
    });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${MGMT_PROJECT}`,
      `GET ${RC_BASE}123456/namespaces/firebase/experiments?pageSize=50`,
      `GET ${MGMT_PROJECT}`,
      `GET ${RC_BASE}123456/namespaces/firebase/rollouts?pageSize=50&pageToken=p`,
    ]);
  });

  it("a project number is used as given, and there is no server-template option", async () => {
    const { ctx, calls } = recordingCtx(() => json({ rollouts: [] }));
    await listRollouts.handler(ctx, { projectId: "123456" });
    expect(calls.map((c) => c.url)).toEqual([`${RC_BASE}123456/namespaces/firebase/rollouts?pageSize=50`]);
    // Google: "Invalid namespace: firebase-server. Expected namespace: firebase."
    for (const t of [listExperiments, listRollouts, deleteExperiment, deleteRollout]) {
      expect((t.inputSchema as any).shape.template).toBeUndefined();
    }
  });

  it("delete sends DELETE to the item, and refuses an ID that is not one", async () => {
    const { ctx, calls } = withNumber(() => json({}));
    expect(await deleteExperiment.handler(ctx, { projectId: "acme-prod", experimentId: 12 })).toEqual({ projectId: "acme-prod", deleted: true, experimentId: "12" });
    expect(await deleteRollout.handler(ctx, { projectId: "acme-prod", rolloutId: "rollout_3" })).toEqual({ projectId: "acme-prod", deleted: true, rolloutId: "rollout_3" });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => `${c.method} ${c.url}`)).toEqual([
      `DELETE ${RC_BASE}123456/namespaces/firebase/experiments/12`,
      `DELETE ${RC_BASE}123456/namespaces/firebase/rollouts/rollout_3`,
    ]);
    for (const bad of ["../x", "a/b", "", "x".repeat(101)]) {
      expect(deleteRollout.inputSchema.safeParse({ projectId: "acme-prod", rolloutId: bad }).success).toBe(false);
    }
  });

  it("a 403 on rollout delete names the Remote Config Admin role", async () => {
    const { ctx } = withNumber(() => json({ error: { code: 403, message: "denied" } }, 403));
    await expect(deleteRollout.handler(ctx, { projectId: "acme-prod", rolloutId: "r1" })).rejects.toThrow(/Firebase Remote Config Admin role/);
  });

  it("a 403 on experiments names A/B Testing, not a Remote Config role", async () => {
    // Live: a Remote-Config-Viewer-only account got this on the list while every
    // Remote Config read worked.
    const { ctx } = withNumber(() => json({ error: { code: 403, status: "PERMISSION_DENIED", message: "The caller does not have permission" } }, 403));
    for (const call of [
      () => listExperiments.handler(ctx, { projectId: "acme-prod" }),
      () => deleteExperiment.handler(ctx, { projectId: "acme-prod", experimentId: "1" }),
    ]) {
      const err = await call().then(() => null, (e: Error) => e.message);
      expect(err).toMatch(/Experiments belong to Firebase A\/B Testing, which Remote Config roles do not cover/);
      expect(err).not.toMatch(/Remote Config Viewer on the project|Remote Config Admin role/);
    }
  });
});

describe("template: client | server on the read tools", () => {
  it("get, list_versions and diff use the server namespace path when asked", async () => {
    const { ctx, urls } = recordingCtx(() => json(template()));
    await getRemoteConfig.handler(ctx, { projectId: "acme-prod", template: "server" });
    await listRemoteConfigVersions.handler(ctx, { projectId: "acme-prod", template: "server" });
    await diffRemoteConfig.handler(ctx, { projectId: "acme-prod", template: "server", fromVersion: 5 });
    expect(urls.slice(0, 2)).toEqual([
      `${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig`,
      `${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig:listVersions?pageSize=20`,
    ]);
    for (const u of urls) expect(u.startsWith(`${RC_BASE}acme-prod/namespaces/firebase-server/remoteConfig`)).toBe(true);
    expect(getRemoteConfig.inputSchema.safeParse({ projectId: "acme-prod", template: "edge" }).success).toBe(false);
  });

  it("every read tool sends GET only", async () => {
    const { ctx, calls } = recordingCtx((url) =>
      url.includes("downloadDefaults") ? new Response("{}") : url.includes("/v1beta1/projects/acme-prod") ? json({ projectNumber: "123456" }) : json(template()),
    );
    await getRemoteConfig.handler(ctx, { projectId: "acme-prod" });
    await listRemoteConfigVersions.handler(ctx, { projectId: "acme-prod" });
    await diffRemoteConfig.handler(ctx, { projectId: "acme-prod", fromVersion: 5 });
    await downloadDefaults.handler(ctx, { projectId: "acme-prod", format: "JSON" });
    await listExperiments.handler(ctx, { projectId: "acme-prod" });
    await listRollouts.handler(ctx, { projectId: "acme-prod" });
    await listProjects.handler(ctx, {});
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["GET"]));
  });
});
