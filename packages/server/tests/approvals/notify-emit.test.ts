import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

// The notifications module is replaced by a spy: these tests pin down which
// events the approvals code emits, and when, not how they are delivered.
const notify = vi.hoisted(() => vi.fn());
vi.mock("../../src/notifications", () => ({ notify }));

import { config } from "../../src/config";
import { db } from "../../src/db";
import { cancel, createRequest, decide } from "../../src/approvals/engine";
import { _registerKindForTest, ACCOUNT_ACTIVATE, type Actor, type Kind } from "../../src/approvals/kinds";
import { decideRequest, getRequest, insertRequest } from "../../src/approvals/store";
import { AccountPendingError, createUserForSignup, settleSignInStatus } from "../../src/approvals/signup";
import { enableUser } from "../../src/admin/users";

/** Make the Nth read of an approval request (counting from 1) throw. */
function failRequestRead(n: number) {
  const real = db.get.bind(db);
  let seen = 0;
  vi.spyOn(db, "get").mockImplementation(((sql: string, params?: unknown[]) => {
    if (/FROM approval_requests WHERE id = \?/.test(sql) && ++seen === n) return Promise.reject(new Error("read failed"));
    return real(sql, params as never);
  }) as typeof db.get);
}

const KIND = "test.notify";
const checker: Actor = { userId: "u-checker", email: "checker@example.com" };
const maker: Actor = { userId: "u-maker", email: "maker@example.com" };

let verdict: Awaited<ReturnType<Kind["validate"]>> = { status: "ok" };
let onValidate: (id: string) => Promise<void> = async () => undefined;
let applyImpl: () => Promise<Awaited<ReturnType<Kind["apply"]>>> = async () => ({ applied: true });

const fake: Kind = {
  name: KIND,
  clientCreatable: true,
  withinLimits: async () => true,
  canCreate: async () => ({ ok: true }),
  inboxFor: async () => ({ rows: [], next: null }),
  canDecide: async () => true,
  async validate(request) {
    await onValidate(request.id);
    return verdict;
  },
  apply: async () => applyImpl(),
  describe: (r) => `fake:${r.subject}`,
  subjectLabel: async (r) => r.subject,
};

const cfg = config as unknown as { ADMIN_EMAILS: string[]; REQUIRE_SIGNUP_APPROVAL: boolean };
const saved = { admins: cfg.ADMIN_EMAILS, require: cfg.REQUIRE_SIGNUP_APPROVAL };
let undo: () => void;

async function open(subject = "thing") {
  const id = await insertRequest(db, { kind: KIND, subject, requesterId: maker.userId, message: "secret words" });
  if (!id) throw new Error("not inserted");
  return id;
}

beforeEach(async () => {
  undo = _registerKindForTest(fake);
  verdict = { status: "ok" };
  onValidate = async () => undefined;
  applyImpl = async () => ({ applied: true });
  cfg.ADMIN_EMAILS = ["admin@example.com"];
  cfg.REQUIRE_SIGNUP_APPROVAL = true;
  for (const t of ["approval_requests", "audit_log", "users"]) await db.exec(`DELETE FROM ${t}`);
  for (const a of [checker, maker]) await db.run("INSERT INTO users (id, email) VALUES (?, ?)", [a.userId, a.email]);
  notify.mockReset();
});

afterEach(() => {
  undo();
  vi.restoreAllMocks();
});

afterAll(async () => {
  cfg.ADMIN_EMAILS = saved.admins;
  cfg.REQUIRE_SIGNUP_APPROVAL = saved.require;
  for (const t of ["approval_requests", "audit_log", "users"]) await db.exec(`DELETE FROM ${t}`);
});

describe("engine.createRequest", () => {
  it("emits approval.requested once, with ids only", async () => {
    expect(await createRequest(KIND, maker, "thing", "please <!channel>")).toBe("accepted");
    const row = await db.get<{ id: string }>("SELECT id FROM approval_requests WHERE kind = ?", [KIND]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      type: "approval.requested",
      requestId: row!.id,
      kind: KIND,
      subject: "thing",
      requesterId: maker.userId,
    });
    expect(JSON.stringify(notify.mock.calls)).not.toContain("please");
  });

  it("a failing re-read after the insert does not skip the notify", async () => {
    failRequestRead(1);
    await expect(createRequest(KIND, maker, "thing", "")).rejects.toThrow("read failed");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ type: "approval.requested", subject: "thing" });
  });

  it("emits nothing for a duplicate open request", async () => {
    await createRequest(KIND, maker, "thing", "");
    notify.mockReset();
    await createRequest(KIND, maker, "thing", "");
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("engine.decide", () => {
  // The ordering proof (nothing is emitted for a rolled-back decision) is in
  // the rollback tests below.
  it("approve emits approval.decided approved, ids only", async () => {
    const id = await open();
    expect(await decide(checker, id, "approve", { kinds: [KIND], note: "fine note" })).toMatchObject({ outcome: "approved" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      type: "approval.decided",
      requestId: id,
      kind: KIND,
      subject: "thing",
      requesterId: maker.userId,
      actorId: checker.userId,
      outcome: "approved",
    });
    expect(JSON.stringify(notify.mock.calls)).not.toContain("fine note");
    expect(JSON.stringify(notify.mock.calls)).not.toContain("secret words");
  });

  it("reject emits approval.decided rejected", async () => {
    const id = await open();
    await decide(checker, id, "reject", { kinds: [KIND], note: "no" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ type: "approval.decided", outcome: "rejected", actorId: checker.userId });
  });

  it("a failing re-read after the decision does not skip the notify", async () => {
    const id = await open();
    failRequestRead(2); // the first read is decide's own lookup
    await expect(decide(checker, id, "reject", { kinds: [KIND] })).rejects.toThrow("read failed");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ type: "approval.decided", requestId: id, outcome: "rejected" });
  });

  it("emits nothing for an auto-reject", async () => {
    verdict = { status: "invalid", reason: "gone" };
    const id = await open();
    expect(await decide(checker, id, "approve", { kinds: [KIND] })).toMatchObject({ outcome: "auto_rejected" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing when apply refuses (auto-rejected inside the transaction)", async () => {
    applyImpl = async () => ({ applied: false, reason: "gone" });
    const id = await open();
    expect(await decide(checker, id, "approve", { kinds: [KIND] })).toMatchObject({ outcome: "auto_rejected" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing for a moot request", async () => {
    verdict = { status: "moot" };
    const id = await open();
    expect(await decide(checker, id, "approve", { kinds: [KIND] })).toMatchObject({ outcome: "already_satisfied" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing for the loser of a race", async () => {
    const id = await open();
    // Someone else decides between our read and our write.
    onValidate = async (rid) => {
      await decideRequest(db, rid, "rejected", "u-other", null);
    };
    expect(await decide(checker, id, "approve", { kinds: [KIND] })).toMatchObject({ outcome: "lost" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing when the transaction rolls back", async () => {
    applyImpl = async () => {
      throw new Error("apply failed");
    };
    const id = await open();
    await expect(decide(checker, id, "approve", { kinds: [KIND] })).rejects.toThrow("apply failed");
    expect((await getRequest(id))?.status).toBe("pending");
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing for a cancel", async () => {
    const id = await open();
    expect(await cancel(maker, id, [KIND])).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("signup", () => {
  it("a pending sign-up emits approval.requested for account.activate", async () => {
    const user = await createUserForSignup({ email: "dev@example.com", provider: "google", sub: "g-1" });
    expect(user.pending).toBe(true);
    const row = await db.get<{ id: string }>("SELECT id FROM approval_requests WHERE kind = ?", [ACCOUNT_ACTIVATE]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      type: "approval.requested",
      requestId: row!.id,
      kind: ACCOUNT_ACTIVATE,
      subject: user.id,
      requesterId: user.id,
    });
  });

  it("an active sign-up (approval off, or an admin) emits nothing", async () => {
    await createUserForSignup({ email: "admin@example.com", provider: "google", sub: "g-admin" });
    cfg.REQUIRE_SIGNUP_APPROVAL = false;
    await createUserForSignup({ email: "dev@example.com", provider: "keycloak", sub: "k-1" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing when the sign-up transaction rolls back", async () => {
    const real = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
      real(async (tx) => {
        await fn(tx);
        throw new Error("commit failed");
      })) as typeof db.transaction);
    await expect(createUserForSignup({ email: "dev@example.com", provider: "google", sub: "g-2" })).rejects.toThrow(
      "commit failed"
    );
    expect(await db.get("SELECT id FROM approval_requests")).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it("a self-healed request at sign-in emits approval.requested", async () => {
    await db.run("INSERT INTO users (id, email, status, disabled_at) VALUES (?, ?, 'pending', 1)", ["u-pend", "dev@example.com"]);
    await expect(settleSignInStatus({ id: "u-pend", email: "dev@example.com" })).rejects.toBeInstanceOf(AccountPendingError);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({
      type: "approval.requested",
      kind: ACCOUNT_ACTIVATE,
      subject: "u-pend",
      requesterId: "u-pend",
    });
    // The next sign-in finds the request open: nothing more.
    await expect(settleSignInStatus({ id: "u-pend", email: "dev@example.com" })).rejects.toBeInstanceOf(AccountPendingError);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("an admin's self-release emits nothing", async () => {
    await db.run("INSERT INTO users (id, email, status, disabled_at) VALUES (?, ?, 'pending', 1)", ["u-adm", "admin@example.com"]);
    await insertRequest(db, { kind: ACCOUNT_ACTIVATE, subject: "u-adm", requesterId: "u-adm" });
    await settleSignInStatus({ id: "u-adm", email: "admin@example.com" });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("admin Users tab", () => {
  const admin = { userId: checker.userId, email: "admin@example.com" };

  it("enabling a pending user approves its request and emits approval.decided approved", async () => {
    await db.run("INSERT INTO users (id, email, status, disabled_at) VALUES (?, ?, 'pending', 1)", ["u-pend", "dev@example.com"]);
    const requestId = await insertRequest(db, { kind: ACCOUNT_ACTIVATE, subject: "u-pend", requesterId: "u-pend" });
    expect(await enableUser(admin, "u-pend")).toEqual({ ok: true });
    expect((await getRequest(requestId!))?.status).toBe("approved");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      type: "approval.decided",
      requestId,
      kind: ACCOUNT_ACTIVATE,
      subject: "u-pend",
      requesterId: "u-pend",
      actorId: admin.userId,
      outcome: "approved",
    });
  });

  it("enabling a user with no open request emits nothing", async () => {
    await db.run("UPDATE users SET status = 'disabled', disabled_at = 1 WHERE id = ?", [maker.userId]);
    expect(await enableUser(admin, maker.userId)).toEqual({ ok: true });
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits nothing when the enable transaction rolls back", async () => {
    await db.run("INSERT INTO users (id, email, status, disabled_at) VALUES (?, ?, 'pending', 1)", ["u-pend", "dev@example.com"]);
    await insertRequest(db, { kind: ACCOUNT_ACTIVATE, subject: "u-pend", requesterId: "u-pend" });
    const real = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
      real(async (tx) => {
        await fn(tx);
        throw new Error("commit failed");
      })) as typeof db.transaction);
    await expect(enableUser(admin, "u-pend")).rejects.toThrow("commit failed");
    expect(notify).not.toHaveBeenCalled();
  });
});
