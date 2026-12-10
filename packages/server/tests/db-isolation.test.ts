import { describe, it, expect } from "vitest";
import path from "node:path";
import { config } from "../src/config";
import { db } from "../src/db";

describe("test database isolation", () => {
  // DB suites start with `DELETE FROM users`. A run once emptied a live users
  // table because the suite resolved the server's default database
  // (2026-09-16). The suite must only ever see a throwaway schema in a
  // database that is named as a test database.
  it("runs in a database whose name says it is for tests", () => {
    const name = decodeURIComponent(new URL(config.DATABASE_URL).pathname.slice(1));
    expect(name).toMatch(/test/i);
  });

  it("runs in the per-run schema, never in public", async () => {
    const row = await db.get<{ s: string }>("SELECT current_schema() AS s");
    expect(row?.s).toBe(process.env.WORKBENCH_TEST_PG_SCHEMA);
    expect(row?.s).toMatch(/^vitest_/);
  });

  it("keeps files (profiles, jots, Spaces, workspace) outside the repository", () => {
    const repoRoot = path.resolve(__dirname, "../../..") + path.sep;
    for (const dir of [config.DATA_DIR, config.WORKSPACE_DIR]) {
      expect(path.isAbsolute(dir)).toBe(true);
      expect(path.resolve(dir).startsWith(repoRoot)).toBe(false);
    }
  });
});
