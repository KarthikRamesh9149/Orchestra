import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { verifyDecisions } from "../../tests/mission-decisions.postgres.js";
import { verifySocrates } from "../../tests/mission-socrates-postgres.js";
import { verifyConnectors } from "../../tests/mission-connectors-postgres.js";
import { verifyEditor } from "../../tests/mission-editor-postgres.js";
import { verifyTransfer } from "../../tests/mission-transfer-postgres.js";

// No database argument or .env loading. Only operate on our own empty, socket-only cluster.
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && ["--members", "--feedback", "--socrates", "--connectors", "--editor", "--transfer", "--drive", "--messages", "--history", "--research-guard", "--context"].includes(process.argv[2])));
const verify = process.argv[2] === "--socrates" ? verifySocrates
  : process.argv[2] === "--feedback" ? (await import("../../tests/mission-feedback-postgres.js")).verifyFeedback
  : process.argv[2] === "--members" ? (await import("../../tests/mission-members-postgres.js")).verifyMembers
  : process.argv[2] === "--context" ? (await import("../../tests/mission-context-postgres.js")).verifyContext
  : process.argv[2] === "--research-guard" ? (await import("../../tests/mission-research-guard-postgres.js")).verifyResearchGuard
  : process.argv[2] === "--history" ? (await import("../../tests/mission-history-postgres.js")).verifyHistory
  : process.argv[2] === "--connectors" ? verifyConnectors
  : process.argv[2] === "--transfer" ? verifyTransfer
  : process.argv[2] === "--drive" ? (await import("../../tests/mission-drive-postgres.js")).verifyDrive
  : process.argv[2] === "--messages" ? (await import("../../tests/mission-message-index-postgres.js")).verifyMessageIndex
  : process.argv[2] === "--editor" ? verifyEditor : verifyDecisions;
const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const bin = join(repo, ".desktop/runtime/native/pgsql/bin");
const root = await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "orch-dec-"));
const data = join(root, "pg");
const env = { HOME: root, PATH: "/usr/bin:/bin", LANG: "C", CHECKPOINT_DISABLE: "1" };
const run = (command: string, args: string[], input?: string) =>
  execFileSync(join(bin, command), args, { cwd: root, env, input, encoding: "utf8", timeout: 60_000 });
const sql = (input: string) =>
  run("psql", ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-U", "builder", "-h", root, "-d", "postgres", "-At"], input);
const url = (role: string) =>
  `postgresql://${role}@localhost/postgres?schema=public&host=${encodeURIComponent(root)}&connection_limit=10`;

let started = false;
try {
  run("initdb", ["-D", data, "--username=builder", "--no-locale", "-E", "UTF8", "--auth-local=trust", "--auth-host=reject"]);
  await appendFile(join(data, "postgresql.conf"),
    `\nlisten_addresses = ''\nunix_socket_directories = '${root.replaceAll("'", "''")}'\nunix_socket_permissions = 0700\n`);
  run("pg_ctl", ["-D", data, "-l", join(root, "postgres.log"), "-w", "start"]);
  started = true;
  assert.equal(sql("SHOW data_directory").trim(), data);
  assert.equal(sql("SHOW listen_addresses").trim(), "");
  sql(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
      CREATE SCHEMA extensions; ALTER DATABASE postgres SET search_path=public,extensions;`);
  await cp(join(repo, "prisma"), join(root, "prisma"), { recursive: true });
  execFileSync(process.execPath, [join(repo, "node_modules/prisma/build/index.js"), "migrate", "deploy",
    "--schema", join(root, "prisma/schema.prisma")], {
    cwd: root, env: { ...env, DATABASE_URL: url("builder") }, timeout: 120_000
  });
  sql(`CREATE ROLE decision_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
      GRANT USAGE ON SCHEMA public,extensions TO decision_runtime;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO decision_runtime;
      DO $$ DECLARE t record; BEGIN
        FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' LOOP
          EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO decision_runtime', t.tablename);
          EXECUTE format('CREATE POLICY decision_runtime_access ON public.%I TO decision_runtime USING (true) WITH CHECK (true)', t.tablename);
        END LOOP;
      END $$;`);
  console.log("Socket-only PostgreSQL", sql("SHOW server_version").trim(),
    "migrations", sql("SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL").trim());
  const owner = new PrismaClient({ datasourceUrl: url("builder") });
  try {
    await verify(owner, { databaseUrl: url("decision_runtime"), installationRoot: join(root, "app") }, sql);
  } finally {
    await owner.$disconnect();
  }
} finally {
  if (started) run("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
  await rm(root, { recursive: true, force: true });
  console.log("Disposable cluster and installation removed");
}
