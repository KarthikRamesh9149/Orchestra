// Opt-in development only. Uses local executables and a fresh private socket.
// No external connection, existing database or customer fixture is accepted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { prepareSparseScale } from "../../tests/mission-sparse-scale.mjs";
import { SocratesService } from "../../src/modules/socrates/service.ts";

const bin = resolve(".desktop/runtime/native/pgsql/bin");
const projectId = randomUUID(), orgId = randomUUID(), owner = randomUUID(), client = randomUUID(), other = randomUUID();
const database = "postgres";
const seed = `
  INSERT INTO organizations(id,name,slug,updated_at)
    VALUES ('${orgId}','Sparse development','sparse-dev',now()), ('${other}','Foreign','foreign',now());
  INSERT INTO users(id,org_id,email,normalized_email,display_name,global_role,workspace_role_default,updated_at)
    SELECT id::uuid,'${orgId}',email,email,'Synthetic','owner','manager',now()
    FROM (VALUES ('${owner}','manager@sparse.invalid'),('${client}','viewer@sparse.invalid')) x(id,email);
  INSERT INTO projects(id,org_id,name,slug,status,created_by,updated_at)
    VALUES ('${projectId}','${orgId}','Search','search','active','${owner}',now()),
           ('${other}','${other}','Foreign','foreign','active','${owner}',now());
  INSERT INTO project_members(id,project_id,user_id,project_role,is_active,updated_at)
    VALUES (gen_random_uuid(),'${projectId}','${owner}','manager',true,now()),
           (gen_random_uuid(),'${projectId}','${client}','client',true,now());`;

export function setup(t) {
  assert.equal(process.versions.node, "24.24.0");
  // Unix-domain socket paths have a much smaller limit than the worktree path.
  const socket = mkdtempSync("/tmp/orchestra-sparse-");
  const root = socket;
  const data = join(root, "db");
  const env = { PATH: "/usr/bin:/bin", LANG: "C", HOME: root, CHECKPOINT_DISABLE: "1" };
  const run = (cmd, args, input) => execFileSync(join(bin, cmd), args,
    { env, input, timeout: 60_000, maxBuffer: 16 * 1024 ** 2 }).toString().trim();
  const sql = query => run("psql", ["-h", socket, "-U", "builder", "-d", database, "-XqAt", "-v", "ON_ERROR_STOP=1"], query);
  let started = false, db;
  t.after(async () => {
    await db?.$disconnect();
    if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    rmSync(socket, { recursive: true, force: true });
  });
  run("initdb", ["-D", data, "-U", "builder", "--no-locale", "-E", "UTF8", "--auth-host=reject", "--auth-local=trust"]);
  appendFileSync(join(data, "postgresql.conf"), `\nlisten_addresses=''\nunix_socket_directories='${socket}'\nunix_socket_permissions=0700\nmax_wal_size='192MB'\nmin_wal_size='64MB'\nwal_compression='pglz'\n`);
  run("pg_ctl", ["-D", data, "-l", join(root, "server.log"), "-w", "start"]);
  started = true;
  sql("CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;" +
      "CREATE SCHEMA extensions; ALTER DATABASE postgres SET search_path TO public,extensions;");
  const url = "postgresql://builder@localhost/postgres?connection_limit=6&host=" + encodeURIComponent(socket);
  execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"],
    { env: { ...env, DATABASE_URL: url }, timeout: 120_000 });
  sql(seed);
  sql(`CREATE ROLE sparse_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public,extensions TO sparse_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sparse_runtime;
    DO $roles$ DECLARE t record; BEGIN
      FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' LOOP
        EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO sparse_runtime',t.tablename);
        EXECUTE format('CREATE POLICY sparse_runtime_access ON public.%I TO sparse_runtime USING (true) WITH CHECK (true)',t.tablename);
      END LOOP;
    END $roles$;`);
  const runtime = url.replace("builder@", "sparse_runtime@");
  db = new PrismaClient({ log: [{ emit: "event", level: "query" }], datasources: { db: { url: runtime } } });
  t.diagnostic(JSON.stringify({ server: sql("SHOW server_version"),
    migrations: sql("SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL") }));
  return { db, sql, orgId, owner };
}

export async function scalePopulation(t, distribution) {
  const context = setup(t);
  return { ...context, distribution, ...await prepareSparseScale(t, context, distribution) };
}

export function documentService(prisma) {
  return Object.assign(Object.create(SocratesService.prototype), {
    prisma, env: { SOCRATES_SPARSE_RETRIEVAL: true, GOOGLE_DRIVE_REQUIRE_SYNC_ROOTS: true,
      OPENAI_EMBEDDING_MODEL: "mock" }
  });
}

export const elapsed = start => +(performance.now() - start).toFixed(3);
