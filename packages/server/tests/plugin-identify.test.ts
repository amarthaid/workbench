import { describe, it, expect, vi } from "vitest";
import slack from "../../plugins/slack/manifest";
import github from "../../plugins/github/manifest";
import gmail from "../../plugins/google-gmail/manifest";
import drive from "../../plugins/google-drive/manifest";
import calendar from "../../plugins/google-calendar/manifest";
import docs from "../../plugins/google-docs/manifest";
import sheets from "../../plugins/google-sheets/manifest";
import slides from "../../plugins/google-slides/manifest";
import gemini from "../../plugins/google-gemini/manifest";
import firebase from "../../plugins/google-firebase-remote-config/manifest";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ctx = (res: Response | Error) =>
  ({
    userId: "u1",
    getToken: async () => "tok",
    getConfig: () => ({}),
    http: vi.fn(async () => {
      if (res instanceof Error) throw res;
      return res;
    }),
  }) as never;

describe("slack identify", () => {
  const info = { tokenResponse: { team: { id: "T1", name: "Acme" }, authed_user: { id: "U1" } } };

  it("identifies by workspace and user, naming them from auth.test", async () => {
    const out = await slack.identify(ctx(json({ ok: true, team: "Acme", user: "alice", team_id: "T1", user_id: "U1" })), info);
    expect(out).toEqual({ remoteId: "T1:U1", label: "Acme / alice" });
  });

  it("still identifies from the token response when auth.test fails", async () => {
    expect(await slack.identify(ctx(new Error("net")), info)).toEqual({ remoteId: "T1:U1", label: "Acme / U1" });
  });

  it("answers null when neither source names the user", async () => {
    expect(await slack.identify(ctx(json({ ok: false })), { tokenResponse: {} })).toBeNull();
  });
});

describe("github identify", () => {
  it("uses the numeric account id as the identity and the login only as the label", async () => {
    expect(await github.identify(ctx(json({ login: "Octo-Cat", id: 583231 })))).toEqual({ remoteId: "583231", label: "Octo-Cat" });
  });
  it("a renamed login keeps the same identity", async () => {
    const a = await github.identify(ctx(json({ login: "old-name", id: 7 })));
    const b = await github.identify(ctx(json({ login: "new-name", id: 7 })));
    expect(a?.remoteId).toBe(b?.remoteId);
  });
  it("answers null without an id", async () => {
    expect(await github.identify(ctx(json({ login: "octo" })))).toBeNull();
  });
  it("answers null on an error response", async () => {
    expect(await github.identify(ctx(json({}, 401)))).toBeNull();
  });
});

describe("google identify (all eight integrations)", () => {
  for (const [name, m] of Object.entries({ gmail, drive, calendar, docs, sheets, slides, gemini, firebase })) {
    it(`${name}: the subject is the identity, the email only the label`, async () => {
      expect(await m.identify(ctx(json({ sub: "1098765", email: "Dev@Example.com" })))).toEqual({ remoteId: "1098765", label: "Dev@Example.com" });
    });
  }
  it("null without an email (grant lacks the scope)", async () => {
    expect(await gmail.identify(ctx(json({ error: "forbidden" }, 403)))).toBeNull();
    expect(await gmail.identify(ctx(json({})))).toBeNull();
    // An email with no subject is no identity: addresses can be reassigned.
    expect(await gmail.identify(ctx(json({ email: "dev@example.com" })))).toBeNull();
  });
});
