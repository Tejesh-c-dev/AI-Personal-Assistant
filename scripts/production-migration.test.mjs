import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import { parseEnv } from "node:util";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./production-migration.cjs", import.meta.url), "utf8");
const journal = readFileSync("drizzle/meta/_journal.json", "utf8");
// Recreate the pinned rollout bytes in memory regardless of Git checkout EOL.
// Only migrations 0006 and 0007 originally used CRLF.
const migrations = JSON.parse(journal).entries.map(({ idx, tag, when }) => {
  const text = readFileSync("drizzle/" + tag + ".sql", "utf8");
  const sql = text.replace(/\r?\n/g, idx === 6 || idx === 7 ? "\r\n" : "\n");
  return { folderMillis: when, hash: crypto.createHash("sha256").update(sql).digest("hex") };
});
const version = JSON.parse(readFileSync("node_modules/drizzle-orm/package.json", "utf8")).version;
const host = "ep-lively-silence-az77yhep.c-3.ap-southeast-1.aws.neon.tech";
const database = "ai_assistant";
const direct = `postgresql://fake:fake@${host}/${database}?sslmode=require&channel_binding=require`;
const pooled = direct.replace(".c-3", "-pooler.c-3");
const binding = {
  conname: "google_write_approvals_pending_binding_check",
  contype: "c", on_approvals: true, convalidated: true,
  definition: "CHECK (((status <> 'pending'::text) OR ((identity_id IS NOT NULL) AND (connection_id IS NOT NULL))))",
  key_columns: ["status", "identity_id", "connection_id"],
};
const columns = ["user_id", "token_ciphertext"].map((column_name, i) => ({
  table_name: "github_connections", column_name, data_type: i ? "text" : "uuid",
  is_nullable: "NO", domain_name: null,
}));
const primary = { on_github: true, contype: "p", convalidated: true, key_columns: ["user_id"] };
const foreign = {
  ...primary, contype: "f", references_users: true, referenced_columns: ["id"],
  confdeltype: "c", confupdtype: "a",
};
const approvals = ["pending", "approved", "rejected", "failed", "uncertain"].map((status, i) => ({
  id: i, status, consumed_at: i ? "original" : null, fingerprint: "row-" + i,
}));

test("the packaged SQL and journal match the pinned rollout manifest", () => {
  const manifest = crypto.createHash("sha256")
    .update(JSON.stringify([JSON.parse(journal), migrations.map(m => m.hash)]))
    .digest("hex");
  assert.ok(source.includes('"' + manifest + '"'), "Unexpected migration manifest");
});

// Run the CLI source with only these imports. No pg driver, SQL executor or real env.
async function simulate(mode, length, o = {}) {
  const p = { argv: ["node", "runner", mode], env: o.env ?? {}, cwd: () => o.cwd ?? "C:\\AI Personal Assistant" };
  const files = structuredClone(migrations);
  if (o.sql) files[0].hash = "changed";
  const selected = [];
  let clients = 0, rolledBack = false, unexpected;
  const before = structuredClone(o.before ?? approvals);
  const after = structuredClone(before);
  if (mode === "0010") {
    for (const row of after) {
      if (row.status === "pending") {
        row.status = "rejected";
        row.consumed_at ??= "now";
      }
    }
  }
  o.change?.(after);
  class FakeClient {
    constructor(config) {
      clients++;
      if (config.host !== host || config.port !== 5432 || config.database !== database ||
          !config.ssl.rejectUnauthorized || config.ssl.servername !== host ||
          !config.enableChannelBinding) unexpected = "wrong connection parameters";
    }
    connect() {}
    end() {}
    query(sql) {
      const post = selected.length > 0;
      const count = length + Number(post && !o.noAdvance);
      const records = post ? after : before;
      let rows = [];
      if (sql.includes("current_database")) {
        rows = [{ database_name: database, role_name: "fake", recovery: false,
          read_only: "off", schema_name: "public", tls: true, ...o.identity }];
      } else if (sql.includes("pg_try_advisory_lock")) {
        rows = [{ acquired: !o.lock }];
      } else if (sql.includes("FROM drizzle.")) {
        rows = migrations.slice(0, count).map((m, id) => ({
          id, hash: m.hash, created_at: String(m.folderMillis),
        }));
        if (o.bad) rows[1][o.bad] = "wrong";
        if (post && o.postBad) rows.at(-1).hash = "wrong";
      } else if (sql.includes("GROUP BY status")) {
        rows = Object.entries(Object.groupBy(records, r => r.status))
          .map(([status, group]) => ({ status, total: String(group.length) }));
        if (post && o.drift) rows[0].total = "0";
      } else if (sql.includes("AS fingerprint")) {
        if (sql.includes("jsonb_build_object") !== (mode === "0010" && !post)) {
          unexpected = "incorrect legacy row projection";
        }
        rows = records;
      } else if (sql.includes("information_schema.columns")) {
        if (count > 10 || o.cols) rows.push({ table_name: "google_accounts" });
        if (count === 13) rows.push(...(o.columns ?? columns));
      } else if (sql.includes("FROM pg_constraint")) {
        if (count >= 12 || o.constraint) rows.push({ ...binding, ...o.binding });
        if (count === 13) rows.push(...(o.keys ?? [primary, foreign]));
      } else if (sql.includes("AS present")) {
        rows = [{ present: !!o.github }];
      } else if (sql.includes("AS missing_connections")) {
        rows = [{ missing_connections: "0", unbound_pending: "0" }];
      } else if (sql.includes("AS missing")) {
        rows = [{ missing: o.missing ? "1" : "0" }];
      } else if (sql.includes("AS unbound")) {
        rows = [{ unbound: o.unbound ? "1" : "0" }];
      } else if (sql.includes("FROM public.github_connections")) {
        rows = [{ total: o.nonempty ? "1" : "0" }];
      } else if (sql === "ROLLBACK") {
        rolledBack = true;
      } else if (!/^(SET |BEGIN READ ONLY)/.test(sql)) {
        unexpected = "unrecognized query";
      }
      return { rows };
    }
  }
  const imports = {
    "node:fs": { readFileSync(path) {
      if (path === ".env") return "DATABASE_URL=" + (o.pool ?? pooled) +
        "\nDATABASE_URL_UNPOOLED=" + (o.url ?? direct);
      if (path === "drizzle/meta/_journal.json") {
        return o.journal ? journal.replace("0012_github_connections", "changed") : journal;
      }
      unexpected = "unexpected file read";
    } },
    "node:crypto": crypto, "node:util": { parseEnv }, pg: { Client: FakeClient },
    "../node_modules/drizzle-orm/package.json": { version: o.version ?? version },
    "drizzle-orm/migrator": { readMigrationFiles: () => files },
    "drizzle-orm/node-postgres": { drizzle: () => ({
      dialect: { migrate(items, session, config) {
        if (config.migrationsSchema !== "drizzle" || config.migrationsTable !== "__drizzle_migrations") {
          unexpected = "wrong journal";
        }
        selected.push(Array.from(items, item => files.indexOf(item)));
      } },
    }) },
  };
  await runInNewContext(source, {
    require: key => imports[key], process: p, URL,
    console: { log() {}, table() {}, error() {} },
  });
  assert.equal(unexpected, undefined);
  return { ok: !p.exitCode, clients, selected, rolledBack };
}

const guards = [
  { url: "" }, { url: pooled }, { pool: direct }, { pool: pooled.replace("fake:", "other:") },
  { url: direct.replace(host, "other.invalid") }, { url: direct.replace(database, "other") },
  { url: direct.replace(host, host + ":1234") }, { url: direct.replace("postgresql", "http") },
  { url: direct.replace("fake:fake@", "") }, { url: direct.replace("sslmode=require", "sslmode=disable") },
  { url: direct.replace("binding=require", "binding=disable") }, { url: direct + "&host=example.invalid" },
  { url: '"' + direct + '#fragment"' }, { url: direct + "&options=wrong" },
  { url: direct.replace(host, host + ".invalid") }, { env: { PGHOST: "other" } },
  { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }, { cwd: "elsewhere" },
  { version: "other" }, { sql: true }, { journal: true },
];
for (const [i, options] of guards.entries()) {
  test("pre-client guard " + (i + 1), async () => {
    const result = await simulate("0010", 10, options);
    assert.equal(result.ok, false);
    assert.equal(result.clients, 0);
  });
}

for (const index of [10, 11, 12]) {
  for (const count of [9, 10, 11, 12, 13]) {
    test(`00${index} with ${count} prior records`, async () => {
      const result = await simulate("00" + index, count);
      assert.equal(result.ok, count === index);
      assert.deepEqual(result.selected, count === index ? [[index]] : []);
    });
  }
}

function rejectCase(name, index, options, post = true) {
  test(name, async () => {
    const result = await simulate("00" + index, index, options);
    assert.equal(result.ok, false);
    assert.deepEqual(result.selected, post ? [[index]] : []);
  });
}

for (const [i, options] of [
  { bad: "hash" }, { bad: "created_at" }, { identity: { tls: false } },
  { identity: { recovery: true } }, { identity: { role_name: "other" } },
  { identity: { database_name: "other" } }, { identity: { schema_name: "other" } },
  { identity: { read_only: "on" } }, { lock: true }, { before: [{ status: "confirming" }] },
  { github: true }, { cols: true }, { missing: true, n: 11 }, { unbound: true, n: 11 },
  { constraint: true, n: 11 }, { binding: { convalidated: false }, n: 12 },
].entries()) rejectCase("pre-selection guard " + (i + 1), options.n ?? 10, options, false);

for (const index of [10, 11, 12]) {
  rejectCase("journal did not advance " + index, index, { noAdvance: true });
  rejectCase("lost record " + index, index, { change: rows => rows.pop() });
}
rejectCase("post-checkpoint journal tampering", 10, { postBad: true });
for (const mode of ["offline", "inspect", "invalid"]) {
  test("isolated " + mode, async () => {
    const result = await simulate(mode, 10);
    assert.deepEqual(result.selected, []);
    assert.equal(result.ok, mode !== "invalid");
    assert.equal(result.clients, Number(mode === "inspect"));
    assert.equal(result.rolledBack, mode === "inspect");
  });
}
test("shell database URLs cannot redirect the client", async () => {
  assert.ok((await simulate("0010", 10, { env: { DATABASE_URL: "other", DATABASE_URL_UNPOOLED: "other" } })).ok);
});

test("empty approvals and already-consumed pending approvals", async () => {
  for (const before of [[], [{ ...approvals[0], consumed_at: "original" }]]) {
    assert.ok((await simulate("0010", 10, { before })).ok);
  }
});
rejectCase("aggregate drift", 10, { drift: true });
rejectCase("extra approval", 10, { change: rows => rows.push({ ...rows[1], id: 99 }) });
rejectCase("pending left open", 10, { change: rows => rows[0].status = "pending" });
rejectCase("pending approved instead", 10, { change: rows => rows[0].status = "approved" });
rejectCase("rejection without consumption", 10, { change: rows => rows[0].consumed_at = null });
rejectCase("replaced terminal UUID", 10, { change: rows => rows[1].id = 99 });
rejectCase("changed terminal timestamp", 10, { change: rows => rows[1].consumed_at = "changed" });
rejectCase("same totals with swapped statuses", 11, { change(rows) {
  [rows[1].status, rows[2].status] = [rows[2].status, rows[1].status];
} });
rejectCase("bound pending incorrectly rejected", 12, { change: rows => rows[0].status = "rejected" });
for (const [i, row] of approvals.entries()) {
  rejectCase("changed " + row.status + " contents", 10, { change: rows => rows[i].fingerprint = "other" });
}

for (const [name, patch] of Object.entries({
  name: { conname: "other" }, type: { contype: "f" }, table: { on_approvals: false },
  columns: { key_columns: ["status", "user_id", "connection_id"] },
  validation: { convalidated: false }, tautology: { definition: "CHECK (true)" },
  operator: { definition: binding.definition.replace(" AND ", " OR ") },
  predicate: { definition: binding.definition.replace("<>", "=") },
})) rejectCase("invalid binding " + name, 11, { binding: patch });
rejectCase("invalid binding before 0012", 12, { binding: { definition: "CHECK (true)" } }, false);

for (const [name, fields] of Object.entries({
  missing: [], extra: [...columns, columns[1]], duplicate: [columns[0], columns[0]],
  renamed: [columns[0], { ...columns[1], column_name: "other" }],
  uuid: [{ ...columns[0], data_type: "text" }, columns[1]],
  ciphertext: [columns[0], { ...columns[1], data_type: "bytea" }],
  nullableUser: [{ ...columns[0], is_nullable: "YES" }, columns[1]],
  nullableToken: [columns[0], { ...columns[1], is_nullable: "YES" }],
})) rejectCase("invalid GitHub columns " + name, 12, { columns: fields });

rejectCase("missing primary key", 12, { keys: [foreign] });
rejectCase("wrong primary key", 12, { keys: [{ ...primary, key_columns: ["token_ciphertext"] }, foreign] });
rejectCase("composite primary key", 12, { keys: [{ ...primary, key_columns: ["user_id", "token_ciphertext"] }, foreign] });
rejectCase("missing foreign key", 12, { keys: [primary] });
for (const [name, patch] of Object.entries({
  source: { key_columns: ["token_ciphertext"] }, table: { on_github: false },
  target: { references_users: false }, column: { referenced_columns: ["other"] },
  delete: { confdeltype: "a" }, update: { confupdtype: "c" }, validation: { convalidated: false },
})) rejectCase("invalid GitHub foreign key " + name, 12, { keys: [primary, { ...foreign, ...patch }] });
rejectCase("nonempty initial GitHub table", 12, { nonempty: true });
