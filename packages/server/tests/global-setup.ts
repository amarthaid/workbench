/**
 * Vitest global setup: throwaway PostgreSQL schemas, per run.
 *
 * vitest.config.ts points DATABASE_URL at `search_path=<schema>` inside the
 * test database; this creates that schema before the first file and drops it
 * after the last. Nothing a suite does (`DELETE FROM users` included) can reach
 * tables outside it.
 */
import { Client } from "pg";

export default async function setup(): Promise<() => Promise<void>> {
  const base = process.env.WORKBENCH_TEST_PG_BASE;
  const schema = process.env.WORKBENCH_TEST_PG_SCHEMA;
  if (!base || !schema) throw new Error("vitest.config.ts did not set the test database");
  const connect = async () => {
    const c = new Client({ connectionString: base });
    try {
      await c.connect();
    } catch (e) {
      throw new Error(
        `The test suite needs PostgreSQL at ${new URL(base).host} (${e instanceof Error ? e.message : String(e)}). ` +
          "Start one with `docker compose -f docker-compose.test.yml up -d`, or set TEST_POSTGRES_URL."
      );
    }
    return c;
  };
  const c = await connect();
  await c.query(`CREATE SCHEMA "${schema}"`);
  await c.query(`CREATE SCHEMA "${schema}_iso"`);
  await c.end();
  return async () => {
    const d = await connect();
    // The run's shared schema, its isolated twin, and any per-file schema
    // (tests/helpers/pg.ts): all carry the run's prefix.
    const { rows } = await d.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE $1", [
      `${schema.replace(/_/g, "\\_")}%`,
    ]);
    for (const r of rows) await d.query(`DROP SCHEMA IF EXISTS "${r.schema_name}" CASCADE`);
    await d.end();
  };
}
