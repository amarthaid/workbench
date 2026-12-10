/**
 * A database of its own for one test file: a fresh schema next to the run's
 * shared one, for suites that drop tables or swap constraints. The global
 * teardown drops every schema of the run, so `close()` only ends the pool.
 */
import { Client } from "pg";
import { createDb } from "../../src/db";
import type { DbAdapter } from "../../src/db-adapter";

export async function freshSchemaDb(tag: string): Promise<DbAdapter> {
  const base = process.env.WORKBENCH_TEST_PG_BASE;
  const run = process.env.WORKBENCH_TEST_PG_SCHEMA;
  if (!base || !run) throw new Error("vitest.config.ts did not set the test database");
  const schema = `${run}_${tag.replace(/[^a-z0-9_]/gi, "_")}`;
  const c = new Client({ connectionString: base });
  await c.connect();
  await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await c.query(`CREATE SCHEMA "${schema}"`);
  await c.end();
  const url = new URL(base);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return createDb(url.toString());
}

const realSetTimeout = globalThis.setTimeout;
/** A real delay, for letting database I/O land while vitest's timers are faked. */
export const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
