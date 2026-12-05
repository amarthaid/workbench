import { describe, it, expect, beforeEach } from "vitest";
import { AuditLogger } from "../src/audit/logger";
import { DbDestination } from "../src/audit/destinations";
import { runWithAuditContext } from "../src/audit/context";
import { listAllAuditEvents, listAuditEvents } from "../src/audit/query";
import { db } from "../src/db";
import type { AuditEvent } from "@a-workbench/shared";

let seen: AuditEvent[];
function logger(): AuditLogger {
  const l = new AuditLogger();
  (l as any).destination = { log: (e: AuditEvent) => void seen.push(e) };
  return l;
}
function dbLogger(): AuditLogger {
  const l = new AuditLogger();
  (l as any).destination = new DbDestination();
  return l;
}

beforeEach(async () => {
  seen = [];
  await db.exec("DELETE FROM audit_log");
  await db.exec("DELETE FROM users");
  await db.run("INSERT INTO users (id, email) VALUES (?, ?)", ["u1", "dev@example.com"]);
});

describe("space_action on audit events", () => {
  it("an input value is carried on the event", async () => {
    await logger().log({ user_id: "u1", action: "EXECUTE", success: true, space_action: "my_orders" });
    expect(seen[0].space_action).toBe("my_orders");
  });
  it("is copied from the request context when the input does not set it", async () => {
    await runWithAuditContext({ space_action: "my_orders" }, () => logger().log({ user_id: "u1", action: "EXECUTE", success: true }));
    expect(seen[0].space_action).toBe("my_orders");
  });
  it("the input wins over the context", async () => {
    await runWithAuditContext({ space_action: "ctx_action" }, () =>
      logger().log({ user_id: "u1", action: "EXECUTE", success: true, space_action: "own_action" })
    );
    expect(seen[0].space_action).toBe("own_action");
  });
  it("is absent without either", async () => {
    await logger().log({ user_id: "u1", action: "EXECUTE", success: true });
    expect(seen[0]).not.toHaveProperty("space_action");
  });
  it("accepts the new admin and preview actions", async () => {
    for (const action of ["ADMIN_IDENTITY_ATTR_SET", "ADMIN_IDENTITY_ATTR_DELETE", "ADMIN_IDENTITY_SET", "SPACE_ACTION_PREVIEW"] as const) {
      await logger().log({ user_id: "u1", action, success: true });
    }
    expect(seen.map((e) => e.action)).toHaveLength(4);
  });
  it("the database row stores it, and null when unset", async () => {
    await dbLogger().log({ user_id: "u1", action: "EXECUTE", success: true, space_action: "my_orders" });
    await dbLogger().log({ user_id: "u1", action: "EXECUTE", success: true });
    const rows = await db.all<{ space_action: string | null }>("SELECT space_action FROM audit_log ORDER BY id");
    expect(rows.map((r) => r.space_action)).toEqual(["my_orders", null]);
  });
  it("the user Activity read and the admin read return it", async () => {
    await dbLogger().log({ user_id: "u1", action: "EXECUTE", success: true, space_action: "my_orders" });
    await dbLogger().log({ user_id: "u1", action: "EXECUTE", success: true });
    const mine = await listAuditEvents({ userId: "u1", limit: 10 });
    expect(mine.map((r) => r.space_action).sort()).toEqual([null, "my_orders"].sort());
    const all = await listAllAuditEvents({ limit: 10 });
    expect(all.map((r) => r.space_action).sort()).toEqual([null, "my_orders"].sort());
  });
});
