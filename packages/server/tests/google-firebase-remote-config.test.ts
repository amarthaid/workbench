import { describe, it, expect, vi } from "vitest";
import { loadPlugins } from "../src/plugins/loader";
import { registry } from "../src/plugins/registry";
import {
  listProjects,
  getRemoteConfig,
  listRemoteConfigVersions,
  diffRemoteConfig,
  firebaseApiError,
} from "../../plugins/google-firebase-remote-config/tools/firebase";
import {
  flattenParameters,
  selectParameters,
  diffTemplates,
  keysMatching,
  restrictTemplate,
  stableStringify,
  type RcTemplate,
} from "../../plugins/google-firebase-remote-config/tools/rc-core";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function recordingCtx(reply: (url: string) => Response) {
  const urls: string[] = [];
  const http = vi.fn(async (url: string) => {
    urls.push(url);
    return reply(url);
  });
  return { ctx: { userId: "u1", getConfig: () => ({}), http } as any, urls };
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
  it("every Remote Config call goes through ctx.http (the user's own grant), GET only", async () => {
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

describe("manifest", () => {
  it("every tool is read-only, viewer-only and belongs to google-firebase-remote-config", () => {
    for (const t of [listProjects, getRemoteConfig, listRemoteConfigVersions, diffRemoteConfig]) {
      expect(t.effect).toBe("read");
      // A Space never lends its owner's access to these: each viewer reads with their own.
      expect(t.delegable).toBe(false);
      expect(t.integration).toBe("google-firebase-remote-config");
      expect(t.name.startsWith("google_firebase_rc_")).toBe(true);
    }
  });

  it("the loaded registry carries delegable: false, which is what a delegated Space call checks", async () => {
    await loadPlugins();
    const tools = registry.listToolsByIntegration("google-firebase-remote-config");
    expect(tools.map((t) => t.name).sort()).toEqual([
      "google_firebase_rc_diff",
      "google_firebase_rc_get",
      "google_firebase_rc_list_projects",
      "google_firebase_rc_list_versions",
    ]);
    for (const t of tools) expect(t.delegable).toBe(false);
  });
});
