import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "notify-recipients-"));
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../src/config";
import { db } from "../../src/db";
import { resolveDeliveries } from "../../src/notifications/recipients";
import type { NotificationEvent } from "../../src/notifications/events";
import { decideRequest, insertRequest } from "../../src/approvals/store";
import { upsertSpace, deleteSpace } from "../../src/spaces/store";
import { resetSpacesDb, seedUser } from "../spaces/helpers";

const cfg = config as unknown as { ADMIN_EMAILS: string[]; SLACK_NOTIFY_ADMIN_CHANNEL?: string; PORTAL_URL: string };
const saved = { admins: cfg.ADMIN_EMAILS, channel: cfg.SLACK_NOTIFY_ADMIN_CHANNEL, portal: cfg.PORTAL_URL };

const OWNER = "u-owner";
const ASKER = "u-asker";
const ADMIN = "u-admin";

async function setStatus(id: string, status: "pending" | "disabled") {
  await db.run("UPDATE users SET status = ?, disabled_at = ? WHERE id = ?", [status, 1, id]);
}

async function spaceRequest(message = "PLEASE <!channel> click <https://evil.example.com|here>") {
  await upsertSpace({ name: "acme", ownerId: OWNER, title: "acme", tools: ["acme_list_items"], visibility: "users" });
  const space = await db.get<{ created_at: number }>("SELECT created_at FROM spaces WHERE name = ?", ["acme"]);
  const id = await insertRequest(db, {
    kind: "space.access",
    subject: "acme",
    requesterId: ASKER,
    message,
    payload: { space_created_at: Number(space!.created_at) },
  });
  return id!;
}

async function accountRequest() {
  const id = await insertRequest(db, { kind: "account.activate", subject: ASKER, requesterId: ASKER, message: "let me in" });
  return id!;
}

const requested = (kind: string, subject: string, requestId = "r1", requesterId = ASKER): NotificationEvent => ({
  type: "approval.requested",
  requestId,
  kind,
  subject,
  requesterId,
});
const decided = (
  kind: string,
  subject: string,
  outcome: "approved" | "rejected",
  actorId = OWNER,
  requesterId = ASKER
): NotificationEvent => ({ type: "approval.decided", requestId: "r1", kind, subject, requesterId, actorId, outcome });

beforeEach(async () => {
  await resetSpacesDb();
  await seedUser(OWNER, "dev@example.com");
  await seedUser(ASKER, "Asker@Example.com");
  await seedUser(ADMIN, "admin@example.com");
  cfg.ADMIN_EMAILS = ["admin@example.com", "second-admin@example.com"];
  cfg.SLACK_NOTIFY_ADMIN_CHANNEL = undefined;
  cfg.PORTAL_URL = "https://portal.example.com";
});

afterAll(async () => {
  cfg.ADMIN_EMAILS = saved.admins;
  cfg.SLACK_NOTIFY_ADMIN_CHANNEL = saved.channel;
  cfg.PORTAL_URL = saved.portal;
  await resetSpacesDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("approval.requested / account.activate", () => {
  it("goes to every admin email, including one with no user row", async () => {
    await setStatus(ASKER, "pending");
    const out = await resolveDeliveries(requested("account.activate", ASKER, await accountRequest()));
    expect(out.map((d) => d.target)).toEqual([
      { type: "user", userId: ADMIN, email: "admin@example.com" },
      { type: "user", userId: null, email: "second-admin@example.com" },
    ]);
    expect(out[0].message.text).toContain("Asker@Example.com");
    expect(out[0].message.link?.url).toBe("https://portal.example.com/admin/approvals");
  });

  it("adds the admin channel only when configured", async () => {
    cfg.SLACK_NOTIFY_ADMIN_CHANNEL = "C0123456789";
    const out = await resolveDeliveries(requested("account.activate", ASKER, await accountRequest()));
    expect(out.map((d) => d.target.type)).toEqual(["user", "user", "admin_channel"]);
  });

  it("skips a disabled admin", async () => {
    await setStatus(ADMIN, "disabled");
    const out = await resolveDeliveries(requested("account.activate", ASKER, await accountRequest()));
    expect(out.map((d) => (d.target.type === "user" ? d.target.email : "channel"))).toEqual(["second-admin@example.com"]);
  });

  it("still tells an admin whose own row is pending (released at their next sign-in)", async () => {
    await setStatus(ADMIN, "pending");
    const out = await resolveDeliveries(requested("account.activate", ASKER, await accountRequest()));
    expect(out.map((d) => d.target)).toContainEqual({ type: "user", userId: ADMIN, email: "admin@example.com" });
  });

  it("picks one row deterministically when emails differ only by case: exact case first", async () => {
    await seedUser("u-admin-upper", "Admin@Example.com");
    const out = await resolveDeliveries(requested("account.activate", ASKER, await accountRequest()));
    expect(out[0].target).toEqual({ type: "user", userId: ADMIN, email: "admin@example.com" });
  });

  it("with no exact-case row, prefers an active row over a disabled one", async () => {
    await db.run("DELETE FROM users WHERE id = ?", [ADMIN]);
    await seedUser("u-a1", "ADMIN@example.com");
    await seedUser("u-a2", "Admin@Example.com");
    await setStatus("u-a1", "disabled");
    const out = await resolveDeliveries(requested("account.activate", ASKER, await accountRequest()));
    expect(out[0].target).toEqual({ type: "user", userId: "u-a2", email: "Admin@Example.com" });
  });

  it("sends nothing once the request is no longer pending, or when its row is missing", async () => {
    const id = await accountRequest();
    await decideRequest(db, id, "approved", ADMIN, null);
    expect(await resolveDeliveries(requested("account.activate", ASKER, id))).toEqual([]);
    expect(await resolveDeliveries(requested("account.activate", ASKER, "no-such-request"))).toEqual([]);
  });

  it("sends nothing when the requester row is gone", async () => {
    const id = await insertRequest(db, { kind: "account.activate", subject: "u-nobody", requesterId: "u-nobody" });
    expect(await resolveDeliveries(requested("account.activate", "u-nobody", id!, "u-nobody"))).toEqual([]);
  });
});

describe("approval.requested / space.access", () => {
  it("goes to the Space owner only, and never carries the requester's message", async () => {
    const id = await spaceRequest();
    const out = await resolveDeliveries(requested("space.access", "acme", id));
    expect(out).toHaveLength(1);
    expect(out[0].target).toEqual({ type: "user", userId: OWNER, email: "dev@example.com" });
    expect(out[0].message.text).toBe("Asker@Example.com asks for access to Space acme");
    const all = JSON.stringify(out);
    expect(all).not.toContain("PLEASE");
    expect(all).not.toContain("evil.example.com");
  });

  it("sends nothing when the Space is gone", async () => {
    const id = await spaceRequest();
    await deleteSpace("acme");
    expect(await resolveDeliveries(requested("space.access", "acme", id))).toEqual([]);
  });

  it("sends nothing when the Space was recreated under the same name", async () => {
    const id = await spaceRequest();
    await db.run("UPDATE spaces SET created_at = created_at + 100 WHERE name = ?", ["acme"]);
    expect(await resolveDeliveries(requested("space.access", "acme", id))).toEqual([]);
  });

  it("sends nothing once the request is no longer pending", async () => {
    const id = await spaceRequest();
    await decideRequest(db, id, "rejected", OWNER, null);
    expect(await resolveDeliveries(requested("space.access", "acme", id))).toEqual([]);
  });

  it("fails closed when the request row is missing or carries no pin", async () => {
    await spaceRequest();
    expect(await resolveDeliveries(requested("space.access", "acme", "no-such-request"))).toEqual([]);
    const unpinned = await insertRequest(db, { kind: "space.access", subject: "acme", requesterId: ADMIN });
    expect(await resolveDeliveries(requested("space.access", "acme", unpinned!, ADMIN))).toEqual([]);
  });

  it("skips a disabled or pending owner", async () => {
    const id = await spaceRequest();
    await setStatus(OWNER, "disabled");
    expect(await resolveDeliveries(requested("space.access", "acme", id))).toEqual([]);
    await setStatus(OWNER, "pending");
    expect(await resolveDeliveries(requested("space.access", "acme", id))).toEqual([]);
  });
});

describe("approval.decided", () => {
  it("account approved goes to the requester with a sign-in link", async () => {
    const out = await resolveDeliveries(decided("account.activate", ASKER, "approved", ADMIN));
    expect(out).toHaveLength(1);
    expect(out[0].target).toEqual({ type: "user", userId: ASKER, email: "Asker@Example.com" });
    expect(out[0].message.link?.url).toBe("https://portal.example.com/");
  });

  it("account rejected tells nobody", async () => {
    expect(await resolveDeliveries(decided("account.activate", ASKER, "rejected", ADMIN))).toEqual([]);
  });

  it("space approved goes to the requester with a link to the Space", async () => {
    const out = await resolveDeliveries(decided("space.access", "acme", "approved"));
    expect(out.map((d) => d.target)).toEqual([{ type: "user", userId: ASKER, email: "Asker@Example.com" }]);
    expect(out[0].message.link?.url).toBe("https://portal.example.com/s/acme");
  });

  it("space rejected goes to the requester with a link to Spaces", async () => {
    const out = await resolveDeliveries(decided("space.access", "acme", "rejected"));
    expect(out).toHaveLength(1);
    expect(out[0].message.link?.url).toBe("https://portal.example.com/spaces");
    expect(out[0].message.text).toContain("declined");
  });

  it("skips a disabled requester", async () => {
    await setStatus(ASKER, "disabled");
    expect(await resolveDeliveries(decided("space.access", "acme", "approved"))).toEqual([]);
    expect(await resolveDeliveries(decided("account.activate", ASKER, "approved", ADMIN))).toEqual([]);
  });

  it("never notifies the actor themselves", async () => {
    expect(await resolveDeliveries(decided("space.access", "acme", "approved", ASKER))).toEqual([]);
  });

  it("an unknown kind tells nobody", async () => {
    expect(await resolveDeliveries(decided("test.other", "x", "approved"))).toEqual([]);
    expect(await resolveDeliveries(requested("test.other", "x"))).toEqual([]);
  });
});
