import { defineConfig } from "vitest/config";
import os from "node:os";
import path from "node:path";

// The suite runs on PostgreSQL, in a schema of its own that tests/global-setup.ts
// creates before the first file and drops after the last. DB suites start with
// `DELETE FROM users`, so the database must be one that is only ever a test
// database: the name has to say so, or the run refuses to start.
const base = process.env.TEST_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/workbench_test";
const dbName = decodeURIComponent(new URL(base).pathname.slice(1));
if (!/test/i.test(dbName)) {
  throw new Error(`TEST_POSTGRES_URL names the database "${dbName}". The suite deletes rows; use a database with "test" in its name.`);
}
const schema = `vitest_${process.pid}_${Date.now().toString(36)}`;
const url = new URL(base);
url.searchParams.set("options", `-c search_path=${schema}`);
const isoUrl = new URL(base);
isoUrl.searchParams.set("options", `-c search_path=${schema}_iso`);
process.env.WORKBENCH_TEST_PG_BASE = base;
process.env.WORKBENCH_TEST_PG_SCHEMA = schema;
const scratch = path.join(os.tmpdir(), `workbench-vitest-${process.pid}`);

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: url.toString(),
      // Suites that rebuild tables or swap constraints get a schema of their
      // own, so they cannot change the one every other file shares.
      TEST_POSTGRES_URL: isoUrl.toString(),
      DATA_DIR: scratch,
      WORKSPACE_DIR: path.join(scratch, "workspace"),
    },
    globalSetup: ["./tests/global-setup.ts"],
    // All test files share one schema. Running files in parallel lets one
    // file's `DELETE FROM users` race another file's rows mid-test. Serialize
    // files to keep DB-touching suites deterministic.
    fileParallelism: false,
    // From vitest 4, vi.spyOn returns the already-installed spy rather than a
    // fresh one, so call history survives across tests in a describe block.
    // Assertions that read mock.calls[0] meaning "this test's call" then read
    // an earlier test's — which fails only when the runner is slow enough for
    // the values to differ, i.e. in CI and not locally.
    clearMocks: true,
    // Schema creation moved from a `src/db` import side effect into initDb();
    // without this, a fresh checkout has no tables and every DB suite fails.
    setupFiles: ["./tests/setup.ts"],
    coverage: {
      provider: "v8",
      exclude: [
        "src/index.ts",
        "src/gap/**",
        "src/telemetry/**",
        "src/audit/logger.ts",
        "**/*.d.ts",
        "**/*.test.ts",
        "tests/**",
      ],
    },
  },
});
