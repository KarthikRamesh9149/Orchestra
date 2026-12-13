import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { JobNames } from "../../src/lib/jobs/types.js";
import { createLocalEngine } from "../../src/desktop/engine.js";
import { hashPassword } from "../../src/lib/auth/password.js";
import { localHttp } from "../../apps/desktop/src/local-http.js";
import type { HostClient } from "../../apps/desktop/src/host-client.js";
import { createDesktopSmokePdf } from "./pdf-fixtures.mjs";

// Development-only browser exercise. After building beta-web, run from repo root:
// env -i PATH=/usr/bin:/bin HOME=/var/empty PLAYWRIGHT_BROWSERS_PATH=/absolute/browser/cache \
//   .desktop/runtime/native/node/bin/node --import tsx scripts/desktop/mission-browser-journey.ts
// JOURNEY_DIST optionally selects an isolated build under this source root.
// JOURNEY_CAPTURE can name an existing private directory under logs/ for
// synthetic screenshots. Each run creates a separate private subdirectory.
// No remote database, renderer URL or accounts are accepted.
// The OS shell and its bootstrap are modeled. localHttp, Fastify, project
// authorization, document processing, retrieval and persistence are real.
// This checks buffered SSE content, not transport timing or native packaging.
assert.equal(process.argv.length, 2);
assert.equal(process.versions.node, "24.24.0");
assert.ok(process.env.PLAYWRIGHT_BROWSERS_PATH?.startsWith("/"));
const allowed = ["PATH", "HOME", "PLAYWRIGHT_BROWSERS_PATH", "JOURNEY_DIST", "JOURNEY_CAPTURE", "__CF_USER_TEXT_ENCODING"];
assert.ok(Object.keys(process.env).every(key => allowed.includes(key)), "Start with env -i and the documented inputs");
const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const bin = join(repo, ".desktop/runtime/native/pgsql/bin");
const root = await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "orch-ui-"));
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
  assert.match(run("postgres", ["--version"]), /\b17\.12\b/);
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
  sql(`CREATE ROLE journey_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
      GRANT USAGE ON SCHEMA public,extensions TO journey_runtime;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO journey_runtime;
      DO $$ DECLARE t record; BEGIN
        FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' LOOP
          EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO journey_runtime', t.tablename);
          EXECUTE format('CREATE POLICY journey_runtime_access ON public.%I TO journey_runtime USING (true) WITH CHECK (true)', t.tablename);
        END LOOP;
      END $$;`);
  console.log("Socket-only PostgreSQL", sql("SHOW server_version").trim(),
    "migrations", sql("SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL").trim());
  const owner = new PrismaClient({ datasourceUrl: url("builder") });
  try {
    await verifyBrowserJourney(owner);
  } finally {
    await owner.$disconnect();
  }
} finally {
  if (started) run("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
  await rm(root, { recursive: true, force: true });
  console.log("Disposable cluster and installation removed");
}

async function verifyBrowserJourney(db: PrismaClient) {
  const site = "https://orchestra.invalid";
  const dist = await realpath(join(repo, process.env.JOURNEY_DIST || "apps/beta-web/dist"));
  assert.ok(dist.startsWith(repo + "/") && dist.endsWith("/apps/beta-web/dist"));
  let captures: string | undefined;
  if (process.env.JOURNEY_CAPTURE) {
    const directory = await realpath(join(repo, process.env.JOURNEY_CAPTURE));
    assert.ok(directory.startsWith(join(repo, "logs") + "/"));
    captures = await mkdtemp(join(directory, "browser-"));
    console.log("Synthetic screenshots", captures.slice(repo.length + 1));
  }
  const engine = await createLocalEngine({ databaseUrl: url("journey_runtime"), installationRoot: join(root, "app") });
  const normalFetch = globalThis.fetch;
  const faults: string[] = [];
  const requests: string[] = [];
  let injections = 0;
  let revoked = false;
  const launchDate = "21 October 2026";
  try {
    const org = await db.organization.create({ data: { name: "Browser journey", slug: "browser-journey" } });
    const password = randomUUID() + randomUUID();
    const email = "journey@example.invalid";
    const user = await db.user.create({ data: {
      orgId: org.id, email, normalizedEmail: email, passwordHash: await hashPassword(password, 4),
      displayName: "Synthetic owner", globalRole: "owner", workspaceRoleDefault: "manager"
    } });
    const membership = { organizationId: org.id, userId: user.id };
    await db.organizationMembership.upsert({ where: { organizationId_userId: membership }, update: {},
      create: { ...membership, globalRole: "owner", workspaceRoleDefault: "manager" } });
    const { authService, projectService } = engine.context.services;
    const { accessToken } = await authService.login({ email, password, sessionMode: "bearer" });
    const project = await projectService.createProject({ name: "Orchid workshop", orgId: org.id, actorUserId: user.id });
    const bootstrap = async () => {
      const projects = await projectService.listProjects(user.id, org.id);
      return { ok: true as const, data: {
        user: { id: user.id, orgId: org.id, email, displayName: user.displayName, globalRole: user.globalRole,
          workspaceRoleDefault: user.workspaceRoleDefault, emailVerified: false, emailVerifiedAt: null, organization: org },
        workspaces: projects.map(p => ({ projectId: p.id, name: p.name, slug: p.slug, role: p.projectRole,
          current: p.id === project.id, organizationId: org.id, organizationName: org.name, organizationSlug: org.slug })),
        mode: "desktop-local", onboarded: true, aiConfigured: false,
        semanticSearchAvailable: engine.semanticSearchAvailable, semanticSearchReason: engine.semanticSearchReason
      } };
    };
    const port = 43119;
    const host = {
      credentials: () => ({ port, token: engine.localToken, bearer: accessToken }),
      request: async command => {
        assert.equal(command.operation, "local.bootstrap");
        return bootstrap();
      }
    } satisfies Pick<HostClient, "credentials" | "request">;

    // Terminate the real desktop transport in Fastify's in-process adapter.
    // No listening TCP socket, raw secrets in the renderer or fetch fallback.
    globalThis.fetch = async (input, init) => {
      const target = new URL(String(input));
      if (target.origin !== "http://127.0.0.1:" + port || !(init?.headers instanceof Headers) ||
          init.headers.get("x-orchestra-local-token") !== engine.localToken ||
          init.headers.get("authorization") !== "Bearer " + accessToken ||
          !(init.method === "GET" || init.method === "POST" || init.method === "DELETE")) {
        faults.push("unexpected engine request");
        throw new Error("Network disabled");
      }
      injections++;
      const reply = await engine.app.inject({
        method: init.method, url: target.pathname + target.search, headers: Object.fromEntries(init.headers),
        payload: init.body instanceof Uint8Array ? Buffer.from(init.body) : undefined
      });
      const headers = new Headers();
      for (const key of ["content-type", "content-disposition", "retry-after"]) {
        const value = reply.headers[key];
        if (typeof value === "string") headers.set(key, value);
      }
      return new Response(reply.statusCode === 204 ? null : new Uint8Array(reply.rawPayload), { status: reply.statusCode, headers });
    };
    const { default: { chromium } } = await import("../../apps/beta-web/node_modules/playwright/index.js");
    const browser = await chromium.launch({
      headless: true, env: { ...env, TMPDIR: root },
      args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND", "--use-mock-keychain"]
    });
    try {
      const context = await browser.newContext({
        serviceWorkers: "block", reducedMotion: "reduce", viewport: { width: 1440, height: 900 }
      });
      await context.routeWebSocket("**/*", async connection => {
        faults.push("unexpected WebSocket");
        await connection.close();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      page.on("pageerror", error => faults.push("browser: " + error.name));
      await page.exposeFunction("journeyBootstrap", bootstrap);
      await page.addInitScript({ content: `
        window.orchestra = {
          status: async () => ({ state: "ready", message: "" }),
          bootstrap: () => window.journeyBootstrap()
        };
      ` });
      await context.route("**/*", async route => {
        const request = route.request();
        const target = new URL(request.url());
        try {
          assert.equal(target.origin, site);
          if (request.isNavigationRequest() && !target.pathname.startsWith("/v1/"))
            return await route.fulfill({ path: join(dist, "index.html") });
          if (/^\/assets\/[a-z0-9_.-]+$/i.test(target.pathname))
            return await route.fulfill({ path: join(dist, target.pathname.slice(1)) });
          assert.ok(target.pathname.startsWith("/v1/"));
          const body = request.postDataBuffer();
          const response = await localHttp(new Request("orchestra://app" + target.pathname + target.search, {
            method: request.method(), headers: request.headers(), body: body ? new Uint8Array(body) : undefined
          }), host as HostClient);
          const bytes = Buffer.from(await response.arrayBuffer());
          requests.push(request.method() + " " + target.pathname.replace(/[0-9a-f-]{36}/gi, ":id") + " " + response.status);
          if (response.status >= 400 && !(revoked && /\/documents\/[a-f0-9-]+\/view$/.test(target.pathname)
            && [403, 404, 409, 410].includes(response.status))) faults.push("unexpected status " + response.status);
          if (revoked && bytes.includes(launchDate)) faults.push("withdrawn evidence in API");
          if (bytes.includes(accessToken) || bytes.includes(engine.localToken) || bytes.includes(password))
            throw new Error("installation secret in API");
          await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: bytes });
        } catch (error) {
          faults.push("interceptor: " + (error instanceof Error ? error.name : "unknown"));
          await route.abort().catch(() => {});
        }
      });
      const capture = async (name: string) => {
        if (captures) await page.screenshot({ path: join(captures, name + ".png"), animations: "disabled" });
      };
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const source = button("Open actions for Desktop-Pilot-Requirements");
      const fallback = page.getByText("Evidence-only fallback", { exact: true }).first();
      const answer = page.locator(".desk-answer").getByText(launchDate, { exact: false }).first();
      try {
        await page.goto(site + "/");
        await page.waitForURL("**/memory");
        await page.getByRole("group", { name: "Memory view" }).getByRole("button", { name: "Source list" }).click();
        await capture("01-workspace");
        console.log("PASS rendered synthetic workspace");
        const pdf = await createDesktopSmokePdf();
        await page.locator("input[type=file]").first().setInputFiles({
          name: "Desktop-Pilot-Requirements.pdf", mimeType: "application/pdf", buffer: pdf
        });
        const [uploaded] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith("/documents/upload")), button("Upload").click()
        ]);
        assert.equal(uploaded.status(), 200);
        let jobs = 0;
        while (await engine.worker.runOnce()) assert.ok(++jobs <= 120);
        assert.ok(jobs > 0);
        const versions = await db.documentVersion.findMany({ where: { projectId: project.id } });
        assert.equal(versions.length, 1);
        const version = versions[0]!;
        assert.equal(version.checksumSha256, createHash("sha256").update(pdf).digest("hex"));
        assert.equal(version.uploadedBy, user.id);
        assert.equal(engine.semanticSearchAvailable, false);
        assert.equal(version.status, "partial");
        const stages = [JobNames.parseDocument, JobNames.chunkDocument, JobNames.embedDocumentChunks];
        const completed = await db.desktopJob.findMany({
          where: { name: { in: stages }, status: "completed" }, select: { name: true }
        });
        for (const name of stages) assert.ok(completed.some(job => job.name === name), name + " did not complete");
        const lexicalChunks = await db.documentChunk.count({
          where: { documentVersionId: version.id, lexicalContent: { contains: launchDate, mode: "insensitive" } }
        });
        assert.ok(lexicalChunks > 0);
        await source.click();
        await button("Open").click();
        await page.waitForURL("**/view");
        const viewer = page.url();
        await page.getByRole("article").filter({ hasText: launchDate }).first().waitFor();
        await capture("02-source");
        console.log("PASS PDF uploaded in browser, worker ran, source view showed the original fact", { jobs, lexicalChunks, status: version.status });
        await button("Socrates").click();
        await page.getByPlaceholder("Ask Socrates anything about your project…").fill("When is the desktop pilot launch date?");
        await button("Send message").click();
        await page.waitForURL(/\/chat\/[0-9a-f-]{36}/);
        const chat = page.url();
        await fallback.waitFor();
        await answer.waitFor();
        const saved = await db.socratesMessage.findFirstOrThrow({
          where: { sessionId: new URL(chat).pathname.split("/").at(-1), role: "assistant" },
          include: { citations: true, openTargets: true }
        });
        assert.equal(saved.responseStatus, "completed");
        const metadata = saved.answerPayloadJson as { modelMetadata: { provider: string }; costEstimate: { modelCalls: number } };
        assert.equal(metadata.modelMetadata.provider, "deterministic");
        assert.equal(metadata.costEstimate.modelCalls, 0);
        assert.ok(saved.citations.length > 0 && saved.openTargets.some(t => JSON.stringify(t.targetPayloadJson).includes(version.id)));
        console.log("PASS evidence-only answer, persisted citations and matching source version", { citations: saved.citations.length });
        await page.reload();
        await fallback.waitFor();
        await answer.waitFor();
        assert.doesNotMatch(saved.content, /can approve truth changes|Published current truth for|none recorded\./i);
        const sections = page.locator("summary").filter({ hasText: /^Related Live Doc sections \(\d+\)$/ });
        await sections.waitFor();
        const related = page.getByRole("link", { name: "Open Product Overview", exact: true });
        assert.equal(await related.count(), 0);
        await sections.press("Enter");
        await related.waitFor();
        assert.ok((await related.getAttribute("href"))?.includes("revision="));
        await sections.press("Space");
        await related.waitFor({ state: "hidden" });
        console.log("PASS direct excerpt and keyboard access to retained revision links");
        await capture("03-answer-reloaded");
        await page.getByRole("link", { name: /^Open document/ }).first().click();
        await page.waitForURL(target => target.pathname === new URL(viewer).pathname && target.searchParams.get("versionId") === version.id);
        const citation = page.url();
        // Router history changes before the outgoing answer leaves the DOM.
        // Only the viewer's cited passage proves that the new text rendered.
        const passage = page.getByLabel("Cited passage", { exact: true }).filter({ hasText: launchDate });
        await passage.waitFor();
        const anchor = new URL(citation).searchParams.get("anchor");
        assert.ok(anchor && await passage.getAttribute("id") === anchor);
        await capture("04-cited-version");
        console.log("PASS reloaded answer and followed its citation to the same document version", metadata.costEstimate.modelCalls, "model calls");
        await page.goto(site + "/memory?view=sources");
        await source.click();
        await button("Remove from memory").click();
        const [removed] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith("/documents/" + version.documentId) && r.request().method() === "DELETE"),
          page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click()
        ]);
        assert.equal(removed.status(), 200);
        await source.waitFor({ state: "hidden" });
        assert.ok((await db.document.findUniqueOrThrow({ where: { id: version.documentId } })).archivedAt);
        revoked = true;
        await page.goto(chat);
        await page.getByText(/This message is unavailable because its sources or permissions changed/).first().waitFor();
        assert.ok(!(await page.locator("body").innerText()).includes(launchDate));
        await capture("05-answer-withheld");
        for (const target of [viewer, citation]) {
          const [denied] = await Promise.all([
            page.waitForResponse(r => r.url().includes("/documents/" + version.documentId + "/view")), page.goto(target)
          ]);
          assert.ok([403, 404, 409, 410].includes(denied.status()));
          await page.getByRole("heading", { name: "Source unavailable", exact: true }).waitFor();
          await page.getByRole("alert").filter({ hasText: "Check that you’re in the right workspace" }).waitFor();
          await page.getByRole("link", { name: /source list/i }).waitFor();
          assert.ok(!(await page.locator("body").innerText()).includes(launchDate));
          console.log("PASS UI removal withheld reloaded chat and denied", target === viewer ? "original source" : "cited version", denied.status());
        }
        await capture("06-cited-version-withheld");
        assert.deepEqual(faults, []);
        console.log("PASS no unexpected API failures or outbound requests", { rendererRequests: requests.length, fastifyRequests: injections });
      } catch (error) {
        console.error("Journey failed", { faults, requests });
        throw error;
      }
    } finally {
      await browser.close();
    }
  } finally {
    globalThis.fetch = normalFetch;
    await engine.close();
  }
}
