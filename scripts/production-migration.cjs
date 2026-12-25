/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS runner from the approved PowerShell command */
const fs = require("node:fs");
const crypto = require("node:crypto");
const { parseEnv } = require("node:util");
const { Client } = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { readMigrationFiles } = require("drizzle-orm/migrator");

const mode = process.argv[2];

const expectedHost =
  "ep-lively-silence-az77yhep.c-3.ap-southeast-1.aws.neon.tech";

const expectedPooledHost =
  "ep-lively-silence-az77yhep-pooler.c-3.ap-southeast-1.aws.neon.tech";

const expectedDatabase = "ai_assistant";

const expectedManifest =
  "fbb2aa44d0a395dd17e01a735b65621b3e25d4319629a1a5b093aecee8e1c8df";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// Compare by UUID without returning payloads or logging individual approvals.
async function approvalSnapshot(client, before0010, counts) {
  // The two new nullable fields must be NULL on every legacy approval.
  const addedFields = before0010
    ? " || jsonb_build_object('identity_id', NULL, 'connection_id', NULL)"
    : "";
  const result = await client.query(`
    SELECT a.id, a.status, a.consumed_at::text AS consumed_at,
           encode(sha256(convert_to(
             ((to_jsonb(a) - 'status' - 'consumed_at')${addedFields})::text,
             'UTF8'
           )), 'hex') AS fingerprint
    FROM public.google_write_approvals AS a
    ORDER BY a.id
  `);
  const totals = new Map(counts.map(row => [row.status, Number(row.total)]));
  for (const row of result.rows) {
    totals.set(row.status, totals.get(row.status) - 1);
  }
  check([...totals.values()].every(total => total === 0), "Approval counts drifted");
  return result.rows;
}

function reconcileApprovals(before, after, index) {
  check(before.length === after.length, "Approval total changed");
  for (const [i, prior] of before.entries()) {
    const current = after[i];
    check(
      prior.id === current.id && prior.fingerprint === current.fingerprint,
      "Approval record changed"
    );
    // 0011 already refuses unbound pending rows before migration.
    const reject = index === 10 && prior.status === "pending";
    check(
      current.status === (reject ? "rejected" : prior.status),
      "Unexpected approval transition"
    );
    check(
      reject && prior.consumed_at === null
        ? current.consumed_at !== null
        : current.consumed_at === prior.consumed_at,
      "Unexpected approval consumption"
    );
  }
}

const bindingName = "google_write_approvals_pending_binding_check";
// PostgreSQL's non-pretty pg_get_constraintdef output for the 0011 CHECK.
const bindingDefinition =
  "CHECK (((status <> 'pending'::text) OR ((identity_id IS NOT NULL) AND (connection_id IS NOT NULL))))";

function verifyBinding(rows) {
  const matches = rows.filter(row => row.conname === bindingName);
  const [binding] = matches;
  check(
    matches.length === 1 &&
    binding.on_approvals === true &&
    binding.contype === "c" &&
    binding.convalidated === true &&
    binding.definition === bindingDefinition &&
    binding.key_columns.length === 3 &&
    ["status", "identity_id", "connection_id"].every(
      name => binding.key_columns.includes(name)
    ),
    "Invalid pending approval binding constraint"
  );
}

function verifyGithub(columns, constraints) {
  const fields = columns.filter(row => row.table_name === "github_connections");
  check(
    fields.length === 2 &&
    fields.every(row => row.is_nullable === "NO" && row.domain_name === null) &&
    fields.some(row => row.column_name === "user_id" && row.data_type === "uuid") &&
    fields.some(row => row.column_name === "token_ciphertext" && row.data_type === "text"),
    "Invalid GitHub columns"
  );

  const keys = constraints.filter(row => row.on_github);
  const primary = keys.filter(row => row.contype === "p");
  const foreign = keys.filter(row => row.contype === "f");
  check(
    primary.length === 1 && foreign.length === 1 &&
    [...primary, ...foreign].every(row =>
      row.convalidated === true &&
      row.key_columns.length === 1 && row.key_columns[0] === "user_id"
    ),
    "Invalid GitHub keys"
  );
  const [fk] = foreign;
  check(
    fk.references_users === true &&
    fk.referenced_columns.length === 1 && fk.referenced_columns[0] === "id" &&
    fk.confdeltype === "c" && fk.confupdtype === "a",
    "Invalid GitHub foreign key target or actions"
  );
}

async function main() {
  check(
    ["offline", "inspect", "0010", "0011", "0012"].includes(mode),
    "Unsupported operation"
  );

  check(
    process.cwd().toLowerCase() === "c:\\ai personal assistant",
    "Unexpected working directory"
  );

  check(
    require("../node_modules/drizzle-orm/package.json").version === "0.45.4",
    "Drizzle version changed"
  );

  const env = parseEnv(fs.readFileSync(".env", "utf8"));

  function validateUrl(raw, host) {
    check(raw, "Required production URL missing");

    const url = new URL(raw);

    check(url.protocol === "postgresql:", "Unexpected protocol");
    check(url.hostname === host, "Production endpoint mismatch");
    check(url.pathname === "/" + expectedDatabase, "Database mismatch");
    check(!url.port || url.port === "5432", "Unexpected port");
    check(url.username && url.password, "Missing credentials");
    check(!url.hash, "Unexpected URL fragment");

    const params = [...url.searchParams.entries()];

    check(params.length === 2, "Unexpected connection parameters");
    check(url.searchParams.get("sslmode") === "require", "SSL missing");
    check(
      url.searchParams.get("channel_binding") === "require",
      "Channel binding missing"
    );

    return url;
  }

  const direct = validateUrl(
    env.DATABASE_URL_UNPOOLED,
    expectedHost
  );

  const pooled = validateUrl(
    env.DATABASE_URL,
    expectedPooledHost
  );

  check(direct.username === pooled.username, "Role mismatch");

  const journal = JSON.parse(
    fs.readFileSync("drizzle/meta/_journal.json", "utf8")
  );

  const migrations = readMigrationFiles({
    migrationsFolder: "./drizzle"
  });

  const manifest = crypto.createHash("sha256")
    .update(JSON.stringify([
      journal,
      migrations.map(m => m.hash)
    ]))
    .digest("hex");

  check(manifest === expectedManifest, "Migration manifest changed");
  check(migrations.length === 13, "Unexpected migration count");

  console.log("Production target and migration manifest verified.");

  if (mode === "offline") return;

  check(
    !Object.keys(process.env).some(k =>
      /^PG/i.test(k) ||
      k === "NODE_TLS_REJECT_UNAUTHORIZED"
    ),
    "Unexpected PostgreSQL or TLS environment override"
  );

  const client = new Client({
    host: expectedHost,
    port: 5432,
    database: expectedDatabase,
    user: decodeURIComponent(direct.username),
    password: decodeURIComponent(direct.password),
    ssl: {
      rejectUnauthorized: true,
      servername: expectedHost
    },
    enableChannelBinding: true,
    application_name: "phase_9_1_production_migration",
    connectionTimeoutMillis: 10000
  });

  try {
    await client.connect();

    await client.query("SET search_path TO public");
    await client.query("SET lock_timeout TO '5s'");
    await client.query("SET statement_timeout TO '120s'");

    const identity = (await client.query(`
      SELECT
        current_database() AS database_name,
        current_user AS role_name,
        pg_is_in_recovery() AS recovery,
        current_setting('transaction_read_only') AS read_only,
        current_schema() AS schema_name,
        (
          SELECT ssl
          FROM pg_stat_ssl
          WHERE pid = pg_backend_pid()
        ) AS tls
    `)).rows[0];

    check(identity.database_name === expectedDatabase, "Wrong database");
    check(
      identity.role_name === decodeURIComponent(direct.username),
      "Wrong database role"
    );
    check(identity.recovery === false, "Replica detected");
    check(identity.read_only === "off", "Read-only target detected");
    check(identity.schema_name === "public", "Unexpected schema");
    check(identity.tls === true, "TLS verification failed");

    console.log("Connected production database identity verified.");

    if (mode !== "inspect") {
      const lock = await client.query(`
        SELECT pg_try_advisory_lock(910012001) AS acquired
      `);

      check(lock.rows[0].acquired, "Another migration runner is active");
    } else {
      await client.query("BEGIN READ ONLY");
    }

    async function history() {
      const result = await client.query(`
        SELECT id, hash, created_at::text AS created_at
        FROM drizzle.__drizzle_migrations
        ORDER BY created_at, id
      `);

      check(
        result.rows.length >= 10 && result.rows.length <= 13,
        "Unexpected production migration history"
      );

      result.rows.forEach((row, index) => {
        const migration = migrations[index];

        check(
          row.created_at === String(migration.folderMillis),
          "Migration timestamp mismatch at index " + index
        );

        check(
          row.hash === migration.hash,
          "Migration hash mismatch at index " + index
        );
      });

      return result.rows;
    }

    async function report() {
      const approvals = await client.query(`
        SELECT
          status,
          count(*)::text AS total,
          count(consumed_at)::text AS consumed
        FROM public.google_write_approvals
        GROUP BY status
        ORDER BY status
      `);

      console.table(approvals.rows);

      const columns = await client.query(`
        SELECT table_name, column_name, data_type,
               is_nullable, column_default, domain_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
            (table_name = 'google_accounts'
              AND column_name = 'connection_id')
            OR
            (table_name = 'google_write_approvals'
              AND column_name IN ('identity_id', 'connection_id'))
            OR table_name = 'github_connections'
          )
        ORDER BY table_name, ordinal_position
      `);

      console.table(columns.rows);

      const constraints = await client.query(`
        SELECT
          conname,
          contype,
          convalidated,
          pg_get_constraintdef(c.oid, false) AS definition,
          c.conrelid = to_regclass('public.google_write_approvals') AS on_approvals,
          c.conrelid = to_regclass('public.github_connections') AS on_github,
          c.confrelid = to_regclass('public.users') AS references_users,
          c.confdeltype, c.confupdtype,
          ARRAY(
            SELECT a.attname::text FROM pg_attribute a
            WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
            ORDER BY array_position(c.conkey, a.attnum)
          ) AS key_columns,
          ARRAY(
            SELECT a.attname::text FROM pg_attribute a
            WHERE a.attrelid = c.confrelid AND a.attnum = ANY(c.confkey)
            ORDER BY array_position(c.confkey, a.attnum)
          ) AS referenced_columns
        FROM pg_constraint c
        WHERE conrelid IN (
          to_regclass('public.google_write_approvals'),
          to_regclass('public.github_connections')
        )
          AND (
            conname = 'google_write_approvals_pending_binding_check'
            OR conrelid = to_regclass('public.github_connections')
          )
        ORDER BY conname
      `);

      console.table(constraints.rows);

      return { approvals, columns, constraints };
    }

    const before = await history();

    console.log("Verified migration count:", before.length);
    console.table(before.slice(-4));

    const baseline = await report();

    if (mode === "inspect") {
      if (before.length >= 12) verifyBinding(baseline.constraints.rows);
      if (before.length === 13) verifyGithub(baseline.columns.rows, baseline.constraints.rows);
      await client.query("ROLLBACK");
      return;
    }

    const index = Number(mode);

    check(
      before.length === index,
      "Checkpoint already applied or predecessor missing"
    );

    check(
      !baseline.approvals.rows.some(
        row => row.status === "confirming" && Number(row.total) > 0
      ),
      "In-flight confirmations must be resolved"
    );

    const github = await client.query(`
      SELECT to_regclass('public.github_connections') IS NOT NULL
        AS present
    `);

    check(!github.rows[0].present, "Unexpected GitHub table");

    if (index === 10) {
      check(
        baseline.columns.rows.length === 0,
        "Unexpected existing migration columns"
      );
    }

    if (index >= 11) {
      const accounts = await client.query(`
        SELECT count(*) AS missing
        FROM public.google_accounts
        WHERE connection_id IS NULL
      `);

      check(accounts.rows[0].missing === "0", "Unbound accounts");

      const pending = await client.query(`
        SELECT count(*) AS unbound
        FROM public.google_write_approvals
        WHERE status = 'pending'
          AND (identity_id IS NULL OR connection_id IS NULL)
      `);

      check(
        pending.rows[0].unbound === "0",
        "Unexpected unbound pending approvals"
      );
    }

    if (index < 12) {
      check(
        !baseline.constraints.rows.some(row => row.conname === bindingName),
        "Binding constraint already exists"
      );
    } else {
      verifyBinding(baseline.constraints.rows);
    }

    const priorApprovals = await approvalSnapshot(client, index === 10, baseline.approvals.rows);
    const db = drizzle(client, { logger: false });

    await db.dialect.migrate(
      [migrations[index]],
      db.session,
      {
        migrationsSchema: "drizzle",
        migrationsTable: "__drizzle_migrations"
      }
    );

    const after = await history();

    check(
      after.length === before.length + 1,
      "Unexpected migration journal change"
    );

    const post = await report();
    const currentApprovals = await approvalSnapshot(client, false, post.approvals.rows);
    reconcileApprovals(priorApprovals, currentApprovals, index);

    const counts = await client.query(`
      SELECT
        (SELECT count(*) FROM public.google_accounts
          WHERE connection_id IS NULL) AS missing_connections,
        (SELECT count(*) FROM public.google_write_approvals
          WHERE status = 'pending'
            AND (identity_id IS NULL OR connection_id IS NULL))
          AS unbound_pending
    `);

    console.table(counts.rows);

    check(counts.rows[0].missing_connections === "0", "Missing IDs");
    check(counts.rows[0].unbound_pending === "0", "Unbound approvals");

    if (index >= 11) verifyBinding(post.constraints.rows);

    if (index === 12) {
      verifyGithub(post.columns.rows, post.constraints.rows);
      const githubCount = await client.query(`
        SELECT count(*) AS total
        FROM public.github_connections
      `);

      check(githubCount.rows[0].total === "0", "Unexpected GitHub rows");
    }

    console.log("Checkpoint committed:", mode);
    console.log("Review verification results before proceeding.");
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(
    "STOP. Operation failed. Investigate before continuing.",
    error.code && /^[A-Z0-9_]+$/.test(error.code)
      ? error.code
      : ""
  );
  process.exitCode = 1;
});
