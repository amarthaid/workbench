import { config } from "./config";
import type { DbAdapter, DbExecutor } from "./db-adapter";
import { SqliteAdapter } from "./db-sqlite";
import { PostgresAdapter } from "./db-postgres";

/**
 * Pick a backend from the connection string. A `postgres://` / `postgresql://`
 * URL selects PostgreSQL; anything else is treated as a SQLite file path, which
 * keeps every existing deployment working untouched.
 */
export function createDb(url: string, pgPoolMax?: number, pgConnectTimeoutMs?: number): DbAdapter {
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    return new PostgresAdapter(url, pgPoolMax, pgConnectTimeoutMs);
  }
  return new SqliteAdapter(url);
}

export const db: DbAdapter = createDb(config.DATABASE_URL, config.PG_POOL_MAX, config.PG_CONNECT_TIMEOUT_MS);

const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    api_key_hash TEXT,
    email TEXT UNIQUE,
    google_sub TEXT UNIQUE,
    is_admin BOOLEAN DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    integration TEXT NOT NULL,
    access_token BLOB,
    refresh_token BLOB,
    expires_at INTEGER,
    scopes TEXT,
    cookies BLOB,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(user_id, integration)
  );

  CREATE TABLE IF NOT EXISTS pending_auth (
    state TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    integration TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    integration TEXT,
    tool TEXT,
    action TEXT NOT NULL,
    success BOOLEAN NOT NULL,
    error TEXT,
    duration_ms INTEGER,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_integration ON audit_log(integration, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at, id);

  -- AUDIT_PAYLOAD: captured tool arguments / result, one row per audit_log row
  -- that has any. Separate so the summary scans never read the wide columns.
  CREATE TABLE IF NOT EXISTS audit_payload (
    audit_id INTEGER PRIMARY KEY REFERENCES audit_log(id) ON DELETE CASCADE,
    args TEXT,
    args_truncated BOOLEAN NOT NULL DEFAULT FALSE,
    args_bytes INTEGER,
    result TEXT,
    result_truncated BOOLEAN NOT NULL DEFAULT FALSE,
    result_bytes INTEGER
  );

  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT,
    redirect_uris TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS oauth_auth_codes (
    code TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT,
    resource TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    scope TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_vaults (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    value_enc BLOB NOT NULL,
    description TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch()),
    last_used_at INTEGER,
    UNIQUE(user_id, name)
  );

  CREATE TABLE IF NOT EXISTS custom_apps (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    metadata TEXT NOT NULL,
    client_id TEXT,
    client_secret_enc BLOB,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(user_id, name)
  );

  CREATE TABLE IF NOT EXISTS instance_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER,
    updated_by TEXT
  );

  -- Spaces: live apps over a viewer's own integrations. Times are epoch ms.
  CREATE TABLE IF NOT EXISTS spaces (
    name TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    tools TEXT NOT NULL,
    visibility TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS space_shares (
    space_name TEXT NOT NULL,
    email TEXT NOT NULL,
    PRIMARY KEY (space_name, email)
  );

  CREATE TABLE IF NOT EXISTS space_consents (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    tools_hash TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (space_name, user_id)
  );

  CREATE TABLE IF NOT EXISTS space_tool_approvals (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    mode TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (space_name, user_id, tool)
  );

  CREATE TABLE IF NOT EXISTS space_user_state (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    favorited_at INTEGER,
    last_opened_at INTEGER,
    PRIMARY KEY (space_name, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_space_user_state_user ON space_user_state(user_id);

  CREATE TABLE IF NOT EXISTS space_kv (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (space_name, user_id, key)
  );

  CREATE TABLE IF NOT EXISTS user_permissions (
    user_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    effect TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, capability, subject)
  );
  -- Viewer identity (space actions design): declared attributes, and per-user
  -- groups and attribute values, each labelled with its source ('idp' | 'admin').
  CREATE TABLE IF NOT EXISTS identity_attributes (
    key TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    allowed_values TEXT,
    idp_claim TEXT,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_groups (
    user_id TEXT NOT NULL,
    group_name TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (user_id, group_name, source)
  );
  CREATE TABLE IF NOT EXISTS user_attributes (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (user_id, key, source)
  );

  -- Maker-checker: one request table for every "someone asks, someone else decides".
  -- Times are epoch seconds (like users and user_permissions).
  CREATE TABLE IF NOT EXISTS approval_requests (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    payload TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by TEXT,
    decided_at INTEGER,
    decision_note TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_pending_unique
    ON approval_requests(kind, subject, requester_id) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_approval_subject ON approval_requests(kind, subject, status);
  CREATE INDEX IF NOT EXISTS idx_approval_requester ON approval_requests(requester_id, status);
`;

const POSTGRES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    api_key_hash TEXT,
    email TEXT UNIQUE,
    google_sub TEXT UNIQUE,
    is_admin BOOLEAN DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
  );

  CREATE TABLE IF NOT EXISTS connections (
    id SERIAL PRIMARY KEY,
    user_id TEXT NOT NULL,
    integration TEXT NOT NULL,
    access_token BYTEA,
    refresh_token BYTEA,
    expires_at INTEGER,
    scopes TEXT,
    cookies BYTEA,
    created_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
    updated_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
    UNIQUE(user_id, integration)
  );

  CREATE TABLE IF NOT EXISTS pending_auth (
    state TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    integration TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id SERIAL PRIMARY KEY,
    user_id TEXT NOT NULL,
    integration TEXT,
    tool TEXT,
    action TEXT NOT NULL,
    success BOOLEAN NOT NULL,
    error TEXT,
    duration_ms INTEGER,
    created_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_integration ON audit_log(integration, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at, id);

  -- AUDIT_PAYLOAD: captured tool arguments / result, one row per audit_log row
  -- that has any. Separate so the summary scans never read the wide columns.
  CREATE TABLE IF NOT EXISTS audit_payload (
    audit_id INTEGER PRIMARY KEY REFERENCES audit_log(id) ON DELETE CASCADE,
    args TEXT,
    args_truncated BOOLEAN NOT NULL DEFAULT FALSE,
    args_bytes INTEGER,
    result TEXT,
    result_truncated BOOLEAN NOT NULL DEFAULT FALSE,
    result_bytes INTEGER
  );

  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT,
    redirect_uris TEXT NOT NULL,
    created_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
  );

  CREATE TABLE IF NOT EXISTS oauth_auth_codes (
    code TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT,
    resource TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    scope TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_vaults (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    value_enc BYTEA NOT NULL,
    description TEXT,
    created_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
    updated_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
    last_used_at INTEGER,
    UNIQUE(user_id, name)
  );

  CREATE TABLE IF NOT EXISTS custom_apps (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    metadata TEXT NOT NULL,
    client_id TEXT,
    client_secret_enc BYTEA,
    created_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
    updated_at INTEGER DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
    UNIQUE(user_id, name)
  );

  CREATE TABLE IF NOT EXISTS instance_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER,
    updated_by TEXT
  );

  -- Spaces: live apps over a viewer's own integrations. Times are epoch ms.
  CREATE TABLE IF NOT EXISTS spaces (
    name TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    tools TEXT NOT NULL,
    visibility TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS space_shares (
    space_name TEXT NOT NULL,
    email TEXT NOT NULL,
    PRIMARY KEY (space_name, email)
  );

  CREATE TABLE IF NOT EXISTS space_consents (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    tools_hash TEXT NOT NULL,
    granted_at BIGINT NOT NULL,
    PRIMARY KEY (space_name, user_id)
  );

  CREATE TABLE IF NOT EXISTS space_tool_approvals (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    mode TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (space_name, user_id, tool)
  );

  CREATE TABLE IF NOT EXISTS space_user_state (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    favorited_at BIGINT,
    last_opened_at BIGINT,
    PRIMARY KEY (space_name, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_space_user_state_user ON space_user_state(user_id);

  CREATE TABLE IF NOT EXISTS space_kv (
    space_name TEXT NOT NULL,
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (space_name, user_id, key)
  );

  CREATE TABLE IF NOT EXISTS user_permissions (
    user_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    effect TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, capability, subject)
  );

  -- Viewer identity (space actions design): declared attributes, and per-user
  -- groups and attribute values, each labelled with its source ('idp' | 'admin').
  CREATE TABLE IF NOT EXISTS identity_attributes (
    key TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    allowed_values TEXT,
    idp_claim TEXT,
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_groups (
    user_id TEXT NOT NULL,
    group_name TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (user_id, group_name, source)
  );
  CREATE TABLE IF NOT EXISTS user_attributes (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (user_id, key, source)
  );

  -- Maker-checker: one request table for every "someone asks, someone else decides".
  -- Times are epoch seconds (like users and user_permissions).
  CREATE TABLE IF NOT EXISTS approval_requests (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    payload TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by TEXT,
    decided_at BIGINT,
    decision_note TEXT,
    created_at BIGINT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_pending_unique
    ON approval_requests(kind, subject, requester_id) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_approval_subject ON approval_requests(kind, subject, status);
  CREATE INDEX IF NOT EXISTS idx_approval_requester ON approval_requests(requester_id, status);
`;

async function initSqliteSchema(db: DbAdapter): Promise<void> {
  await db.exec(SQLITE_SCHEMA);
  for (const stmt of [
    "ALTER TABLE users ADD COLUMN email TEXT",
    "ALTER TABLE users ADD COLUMN google_sub TEXT",
    "ALTER TABLE connections ADD COLUMN cookies BLOB",
    "ALTER TABLE pending_auth ADD COLUMN session_data TEXT",
    "ALTER TABLE pending_auth ADD COLUMN code_verifier TEXT",
    "ALTER TABLE users ADD COLUMN api_key_enc BLOB",
    "ALTER TABLE connections ADD COLUMN config TEXT",
    "ALTER TABLE pending_auth ADD COLUMN config TEXT",
    "ALTER TABLE oauth_refresh_tokens ADD COLUMN created_at INTEGER",
    "ALTER TABLE users ADD COLUMN keycloak_sub TEXT",
    "ALTER TABLE users ADD COLUMN api_key_sha TEXT",
    "ALTER TABLE pending_auth ADD COLUMN nonce TEXT",
    "ALTER TABLE users ADD COLUMN disabled_at INTEGER",
    "ALTER TABLE custom_apps ADD COLUMN headers_enc BLOB",
    "ALTER TABLE audit_log ADD COLUMN user_email TEXT",
    "ALTER TABLE audit_log ADD COLUMN source_ip TEXT",
    "ALTER TABLE audit_log ADD COLUMN user_agent TEXT",
    "ALTER TABLE audit_log ADD COLUMN auth_method TEXT",
    "ALTER TABLE audit_log ADD COLUMN client_id TEXT",
    "ALTER TABLE audit_log ADD COLUMN client_name TEXT",
    "ALTER TABLE audit_log ADD COLUMN actor_user_id TEXT",
    "ALTER TABLE audit_log ADD COLUMN actor_email TEXT",
    "ALTER TABLE spaces ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'viewer'",
    "ALTER TABLE spaces ADD COLUMN delegated_tools_hash TEXT",
    // JSON map integration -> { connectionId, remoteId }: the owner account a delegated Space is pinned to. Null until pinned.
    "ALTER TABLE spaces ADD COLUMN delegate_accounts TEXT",
    // null (never pinned), pinned, or paused: a durable marker so a restart never re-pins a paused Space.
    "ALTER TABLE spaces ADD COLUMN delegate_accounts_state TEXT",
    // JSON object (canonical Space actions) or NULL. See spaces/actions.
    "ALTER TABLE spaces ADD COLUMN actions TEXT",
    "ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'",
    "ALTER TABLE space_consents ADD COLUMN auto_tools TEXT",
    "ALTER TABLE space_consents ADD COLUMN space_updated_at INTEGER",
    // Multiple accounts per integration: additive and always applied. Old
    // workers ignore them; the defaults describe today's one-row-per-user shape.
    "ALTER TABLE connections ADD COLUMN account TEXT NOT NULL DEFAULT 'default'",
    "ALTER TABLE connections ADD COLUMN label TEXT",
    "ALTER TABLE connections ADD COLUMN remote_id TEXT",
    "ALTER TABLE connections ADD COLUMN is_default INTEGER NOT NULL DEFAULT 1",
    // True once a person named the account in the portal; false while the label is whatever the provider reported.
    "ALTER TABLE connections ADD COLUMN label_custom INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE audit_log ADD COLUMN account TEXT",
    // The Space action an EXECUTE row ran (space actions design). Null otherwise.
    "ALTER TABLE audit_log ADD COLUMN space_action TEXT",
    // Epoch ms of the last provider identity sync (groups and attributes). Null: never.
    "ALTER TABLE users ADD COLUMN identity_synced_at INTEGER",
    // What a connect flow is for ('add' or 'reconnect:<id>') and which pending
    // connect-link record it completes. Null on every legacy flow.
    "ALTER TABLE pending_auth ADD COLUMN intent TEXT",
    "ALTER TABLE pending_auth ADD COLUMN connect_id TEXT",
  ]) {
    try {
      await db.exec(stmt);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("duplicate column name")) throw e;
    }
  }
  // Every boot, harmless: lifecycle moved to users.status, and an older worker
  // that disables a user still writes only disabled_at. A pending user already
  // has status 'pending' and is untouched. See the maker-checker design spec.
  await db.exec("UPDATE users SET status = 'disabled' WHERE disabled_at IS NOT NULL AND status = 'active'");
  try {
    await db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_keycloak_sub ON users(keycloak_sub) WHERE keycloak_sub IS NOT NULL"
    );
  } catch { /* already exists */ }
  try {
    await db.exec(
      "CREATE INDEX IF NOT EXISTS idx_users_api_key_sha ON users(api_key_sha) WHERE api_key_sha IS NOT NULL"
    );
  } catch { /* already exists */ }
  // After the ALTERs: on an old database the column only exists from here.
  // Partial: only delegated calls carry an actor.
  try {
    await db.exec(
      "CREATE INDEX IF NOT EXISTS idx_audit_actor_nn ON audit_log(actor_user_id, created_at) WHERE actor_user_id IS NOT NULL"
    );
  } catch { /* already exists */ }
}

async function initPostgresSchema(db: DbAdapter): Promise<void> {
  await db.exec(POSTGRES_SCHEMA);
  // PostgreSQL 9.6+ supports ADD COLUMN IF NOT EXISTS
  await db.exec(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS cookies BYTEA;
    ALTER TABLE pending_auth ADD COLUMN IF NOT EXISTS session_data TEXT;
    ALTER TABLE pending_auth ADD COLUMN IF NOT EXISTS code_verifier TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS api_key_enc BYTEA;
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS config TEXT;
    ALTER TABLE pending_auth ADD COLUMN IF NOT EXISTS config TEXT;
    ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS created_at INTEGER;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS keycloak_sub TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS api_key_sha TEXT;
    ALTER TABLE pending_auth ADD COLUMN IF NOT EXISTS nonce TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at INTEGER;
    ALTER TABLE custom_apps ADD COLUMN IF NOT EXISTS headers_enc BYTEA;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS user_email TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS source_ip TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS user_agent TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS auth_method TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS client_id TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS client_name TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS actor_user_id TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS actor_email TEXT;
    ALTER TABLE spaces ADD COLUMN IF NOT EXISTS access_mode TEXT NOT NULL DEFAULT 'viewer';
    ALTER TABLE spaces ADD COLUMN IF NOT EXISTS delegated_tools_hash TEXT;
    ALTER TABLE spaces ADD COLUMN IF NOT EXISTS delegate_accounts TEXT;
    ALTER TABLE spaces ADD COLUMN IF NOT EXISTS delegate_accounts_state TEXT;
    ALTER TABLE spaces ADD COLUMN IF NOT EXISTS actions TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE space_consents ADD COLUMN IF NOT EXISTS auto_tools TEXT;
    ALTER TABLE space_consents ADD COLUMN IF NOT EXISTS space_updated_at BIGINT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_keycloak_sub ON users(keycloak_sub) WHERE keycloak_sub IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_users_api_key_sha ON users(api_key_sha) WHERE api_key_sha IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_audit_actor_nn ON audit_log(actor_user_id, created_at) WHERE actor_user_id IS NOT NULL;
    UPDATE users SET status = 'disabled' WHERE disabled_at IS NOT NULL AND status = 'active';
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS account TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS label TEXT;
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS remote_id TEXT;
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE connections ADD COLUMN IF NOT EXISTS label_custom BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS account TEXT;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS space_action TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_synced_at BIGINT;
    ALTER TABLE pending_auth ADD COLUMN IF NOT EXISTS intent TEXT;
    ALTER TABLE pending_auth ADD COLUMN IF NOT EXISTS connect_id TEXT;
  `);
}

/** Columns of `connections` the SQLite rebuild knows how to carry over. */
const CONNECTIONS_COLUMNS = [
  "id",
  "user_id",
  "integration",
  "access_token",
  "refresh_token",
  "expires_at",
  "scopes",
  "cookies",
  "created_at",
  "updated_at",
  "config",
  "account",
  "label",
  "remote_id",
  "is_default",
  "label_custom",
] as const;

/**
 * Swap UNIQUE(user_id, integration) for UNIQUE(user_id, integration, account) on
 * SQLite. SQLite cannot drop a table constraint, so the table is rebuilt: new
 * table, copy every row (ids kept), drop, rename. One transaction, and the
 * guard is re-checked inside it, so a re-run (or a second process) is a no-op.
 */
async function swapSqliteConnectionsKey(target: DbAdapter): Promise<void> {
  // The old key is a real UNIQUE constraint on exactly (user_id, integration):
  // origin 'u', not partial. The partial unique indexes added with the swap
  // (origin 'c') are never mistaken for it, so a second boot rebuilds nothing.
  const hasOldKey = async (x: DbExecutor): Promise<boolean> => {
    const idx = await x.all<{ name: string; unique: number; origin: string; partial: number }>("PRAGMA index_list(connections)");
    for (const i of idx) {
      if (!i.unique || i.origin !== "u" || i.partial) continue;
      const cols = await x.all<{ name: string }>(`PRAGMA index_info("${i.name.replace(/"/g, '""')}")`);
      const names = cols.map((c) => c.name).sort().join(",");
      if (names === "integration,user_id") return true;
    }
    return false;
  };
  if (!(await hasOldKey(target))) return;
  await target.transaction(async (tx) => {
    if (!(await hasOldKey(tx))) return;
    const have = (await tx.all<{ name: string }>("PRAGMA table_info(connections)")).map((c) => c.name);
    const unknown = have.filter((c) => !(CONNECTIONS_COLUMNS as readonly string[]).includes(c));
    if (unknown.length) {
      throw new Error(`connections has columns the key swap does not know how to copy: ${unknown.join(", ")}`);
    }
    const seq = await tx.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'connections'");
    await tx.run("DROP TABLE IF EXISTS connections_new");
    await tx.run(`CREATE TABLE connections_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      integration TEXT NOT NULL,
      access_token BLOB,
      refresh_token BLOB,
      expires_at INTEGER,
      scopes TEXT,
      cookies BLOB,
      created_at INTEGER DEFAULT (unixepoch()),
      updated_at INTEGER DEFAULT (unixepoch()),
      config TEXT,
      account TEXT NOT NULL DEFAULT 'default',
      label TEXT,
      remote_id TEXT,
      is_default INTEGER NOT NULL DEFAULT 1,
      label_custom INTEGER NOT NULL DEFAULT 0,
      UNIQUE(user_id, integration, account)
    )`);
    const cols = CONNECTIONS_COLUMNS.join(", ");
    const sel = CONNECTIONS_COLUMNS.map((c) => (have.includes(c) ? c : c === "label_custom" ? "0" : "NULL")).join(", ");
    await tx.run(`INSERT INTO connections_new (${cols}) SELECT ${sel} FROM connections`);
    await tx.run("DROP TABLE connections");
    await tx.run("ALTER TABLE connections_new RENAME TO connections");
    if (seq) {
      // Keep AUTOINCREMENT from handing out an id a deleted row once held.
      await tx.run("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'connections'", [seq.seq]);
    }
  });
}

/**
 * PostgreSQL: add UNIQUE(user_id, integration, account), then drop the old
 * unique constraint found by its columns (its generated name is not ours to
 * assume). Under an advisory lock so concurrent boots serialize; both steps are
 * guarded, so a re-run does nothing.
 */
async function swapPostgresConnectionsKey(target: DbAdapter): Promise<void> {
  await target.transaction(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(hashtext('workbench.connections_key_swap'))");
    const uniques = await tx.all<{ conname: string; cols: string[] }>(
      `SELECT c.conname,
              ARRAY(SELECT a.attname::text FROM pg_attribute a
                     WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
                     ORDER BY a.attname) AS cols
         FROM pg_constraint c
        WHERE c.conrelid = 'connections'::regclass AND c.contype = 'u'`
    );
    const key = (cols: string[]) => cols.join(",");
    if (!uniques.some((u) => key(u.cols) === "account,integration,user_id")) {
      await tx.run("ALTER TABLE connections ADD CONSTRAINT connections_user_integration_account_key UNIQUE (user_id, integration, account)");
    }
    for (const u of uniques) {
      if (key(u.cols) === "integration,user_id") {
        await tx.run(`ALTER TABLE connections DROP CONSTRAINT "${u.conname.replace(/"/g, '""')}"`);
      }
    }
  });
}

/**
 * The step that lets a second connection row exist. Only ever run behind
 * MULTI_ACCOUNT_ENABLED: until every worker stops upserting on the old key, an
 * old worker's `ON CONFLICT(user_id, integration)` would start failing here.
 */
async function enableMultiAccount(target: DbAdapter): Promise<void> {
  if (target.dialect === "sqlite") await swapSqliteConnectionsKey(target);
  else await swapPostgresConnectionsKey(target);
  const defaultPred = target.dialect === "sqlite" ? "is_default = 1" : "is_default = TRUE";
  await target.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_remote_id
      ON connections(user_id, integration, remote_id) WHERE remote_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_one_default
      ON connections(user_id, integration) WHERE ${defaultPred};
  `);
}

/**
 * Create the schema and run migrations on `target`. Idempotent.
 *
 * Takes the adapter rather than closing over the module singleton so the
 * integration suite can stand up a throwaway database of either dialect and
 * exercise exactly the DDL production runs.
 */
export async function applySchema(
  target: DbAdapter,
  opts: { multiAccount?: boolean } = {}
): Promise<void> {
  if (target.dialect === "sqlite") {
    await initSqliteSchema(target);
  } else {
    await initPostgresSchema(target);
  }
  if (opts.multiAccount ?? config.MULTI_ACCOUNT_ENABLED) await enableMultiAccount(target);
}

export function initDb(): Promise<void> {
  return applySchema(db);
}
