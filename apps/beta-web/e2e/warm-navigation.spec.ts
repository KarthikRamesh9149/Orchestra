import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { emptyInbox, emptyResearchPage } from "./fixtures";
import { overviewFixture } from "./project-overview.fixture";

const rounds = 30;
const limitMs = 150;
const sessionId = "22222222-2222-4222-8222-222222222222";
const history = `/v1/projects/cedar/socrates/sessions/${sessionId}/messages`;
const viewer = "/v1/projects/cedar/documents/pilot/view";
const passage = "The pilot launch date is 21 October 2026.";
const sourceUrl = "/memory/docs/pilot/view?versionId=pilot-v1#launch";

const destinations = {
  chat: {
    name: "Socrates", url: `/chat/${sessionId}`, read: history,
    content: ".desk-answer .socrates-markdown p", control: "[data-socrates-composer] textarea",
    required: 'button[aria-label="Add a PDF or DOCX to project memory"]:enabled',
  },
  dashboard: {
    name: "Dashboard", url: "/dashboard", read: "/v1/projects/cedar/mission-control",
    content: 'a[href="/truth-inbox/proposal%3Aproposal-3"]', control: ".desk-head button:enabled",
    required: "#dashboard-coverage",
  },
  memory: {
    name: "Project Memory", url: "/memory", read: viewer,
    content: '.branch-records button[aria-pressed="true"]', control: ".branch-search input",
    required: `.branch-reading a[href="${sourceUrl}"]`,
  },
  reader: {
    name: "Open passage", url: sourceUrl, read: viewer,
    content: 'article#launch:focus [data-passage="launch"]', control: "article#launch button:enabled",
    required: 'article[aria-label="Cited passage"]',
  },
};
type Surface = keyof typeof destinations;
type Timing = { pointerAt: number; clickAt: number; responseAt: number; readyAt: number; endAt: number; ms: number };
type Sample = { from: Surface; to: Surface; round: number; timing?: Timing };

// projectFixture installs a Playwright clock. Keep the browser's own event,
// performance and animation-frame clocks for this measurement.
async function workspace(page: Page, origin: string, errors: string[]) {
  const state = { marker: "Batch 000." };
  const dashboard = overviewFixture(true);
  const version = { id: "pilot-v1", parseRevision: 1, status: "ready", mimeType: "application/pdf" };
  const doc = { id: "pilot", projectId: "cedar", title: "Pilot requirements", currentVersionId: version.id, currentVersion: version };
  const createdAt = "2026-10-20T00:00:00.000Z";
  await page.addInitScript(() => {
    const user = { id: "owner", orgId: "local", displayName: "Ari Kim", globalRole: "owner", workspaceRoleDefault: "manager" };
    const workspace = { projectId: "cedar", name: "Cedar Checkout", organizationId: "local", role: "manager", current: true };
    Object.assign(window, { orchestra: {
      status: async () => ({ state: "ready" }),
      bootstrap: async () => ({ ok: true, data: { user, workspaces: [workspace], onboarded: false } }),
    } });
  });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.origin === origin && !path.startsWith("/v1/")) return route.continue();
    if (![origin, "http://localhost:3000"].includes(url.origin) || route.request().method() !== "GET") {
      errors.push("Unexpected origin or method");
      return route.abort();
    }
    const send = (data: unknown) => route.fulfill({ json: { data, error: null, meta: null } });
    if (path === "/v1/me/appearance-preference") return send({ theme: "light" });
    if (path.endsWith("/context")) return route.fulfill({ json: emptyResearchPage });
    if (path.endsWith("/truth-inbox")) return send(emptyInbox);
    if (path.endsWith("/documents")) return send([doc]);
    if (path === viewer && url.searchParams.get("versionId") === version.id) {
      return send({
        document: { ...doc, title: `${doc.title} · ${state.marker}` }, version,
        sections: [{ anchorId: "launch", pageNumber: 1, text: passage, citationLabel: `Launch plan · ${state.marker}` }],
      });
    }
    if (path === history) return send([
      { id: "33333333-3333-4333-8333-333333333333", sessionId, role: "user", content: "When does the pilot launch?", createdAt },
      { id: "44444444-4444-4444-8444-444444444444", sessionId, role: "assistant", content: `${passage} ${state.marker}`, createdAt },
    ]);
    if (path.endsWith("/socrates/sessions")) return send([{
      id: sessionId, projectId: "cedar", title: "Pilot launch", preview: passage, messageCount: 2, createdAt, updatedAt: createdAt,
    }]);
    if (path.endsWith("/mission-control")) {
      const proposal = dashboard.recentChanges.find(change => change.id === "proposal-3")!;
      proposal.title = `Require address validation at checkout · ${state.marker}`;
      return send(dashboard);
    }
    if (/\/(connectors|readiness|threads|prewarm|research|saved|subscriptions)$/.test(path)) return send([]);
    errors.push(`Unhandled API request ${path}`);
    return route.abort();
  });
  return state;
}

async function navigate(page: Page, to: Surface, marker: string) {
  const destination = destinations[to];
  const trigger = to === "reader"
    ? page.getByRole("link", { name: destination.name, exact: true })
    : page.getByRole("navigation", { name: "Primary navigation" }).getByRole("button", { name: destination.name, exact: true });

  // Arm before Playwright's click. Only trusted primary pointer events on this
  // control start the clock. The page completes timing independently of the driver.
  const probe = await trigger.evaluateHandle((target, { destination, marker, passage }) => {
    const done = new Promise<Timing | string>(resolve => {
      let pointerAt = -1, clickAt = -1, responseAt = -1, readyAt = -1, frame = 0;
      let prior: Element | null = null;
      const responses = new PerformanceObserver(list => inspect(list.getEntries()));
      function inspect(entries: PerformanceEntry[]) {
        for (const entry of entries) {
          if (!(entry instanceof PerformanceResourceTiming) || entry.initiatorType !== "fetch" ||
              clickAt < 0 || entry.startTime < clickAt || entry.responseEnd <= 0) continue;
          if (new URL(entry.name).pathname === destination.read) responseAt = entry.responseEnd;
        }
      }
      responses.observe({ type: "resource" });
      const deadline = window.setTimeout(() => finish(
        `Navigation deadline at ${location.pathname}, pointer=${pointerAt}, click=${clickAt}, response=${responseAt}, ready=${readyAt}`
      ), 10_000);
      function finish(result: Timing | string) {
        clearTimeout(deadline);
        cancelAnimationFrame(frame);
        responses.disconnect();
        resolve(result);
      }
      function visible(element: Element | null) {
        if (!element?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
            element.closest('[inert], [aria-hidden="true"], [aria-disabled="true"], :disabled, [readonly]')) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 &&
          element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }
      function observeFrame() {
        inspect(responses.takeRecords());
        const main = document.querySelector("main");
        const content = main?.querySelector(destination.content) ?? null;
        const control = main?.querySelector(destination.control) ?? null;
        const ready = document.visibilityState === "visible" && responseAt >= clickAt &&
          location.pathname + location.search + location.hash === destination.url &&
          main?.querySelector(destination.required) &&
          !main.querySelector('[role="alert"], [aria-busy="true"], [role="progressbar"], [role="status"]:not(.sr-only)') &&
          (destination.url.endsWith("#launch")
            ? main.querySelector("h1")?.textContent?.includes(marker) && content?.textContent === passage
            : content?.textContent?.includes(marker)) &&
          visible(content) && visible(control);
        if (ready && prior === content && readyAt >= responseAt) {
          const endAt = performance.now();
          return finish({ pointerAt, clickAt, responseAt, readyAt, endAt, ms: endAt - pointerAt });
        }
        prior = ready ? content : null;
        readyAt = ready ? performance.now() : -1;
        frame = requestAnimationFrame(observeFrame);
      }
      target.addEventListener("pointerdown", event => {
        if (event instanceof PointerEvent && event.isTrusted && event.isPrimary && event.button === 0) pointerAt = event.timeStamp;
      }, { capture: true, once: true });
      target.addEventListener("click", event => {
        if (!event.isTrusted || pointerAt < 0 || event.timeStamp < pointerAt) return finish("Missing trusted pointer activation");
        clickAt = event.timeStamp;
        frame = requestAnimationFrame(observeFrame);
      }, { capture: true, once: true });
    });
    return { done };
  }, { destination, marker, passage });
  try {
    await trigger.click({ timeout: 5_000 });
    const result = await probe.evaluate(probe => probe.done);
    if (typeof result === "string") throw new Error(result);
    return result;
  } finally {
    await probe.dispose();
  }
}

for (const [start, other] of [["chat", "memory"], ["memory", "reader"], ["chat", "dashboard"]] as const) {
  test(`warm navigation from ${start} to ${other} and back`, async ({ page, browser, baseURL }, info) => {
    test.setTimeout(120_000);
    const startedAt = new Date().toISOString();
    const samples: Sample[] = [];
    const errors: string[] = [];
    const directions = [[start, other], [other, start]] as const;
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => {
      if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
    });
    try {
      const server = new URL(baseURL!);
      if (server.protocol !== "http:" || server.hostname !== "127.0.0.1") throw new Error("Expected the loopback test server");
      const state = await workspace(page, server.origin, errors);
      await page.goto(destinations[start].url);
      await expect(page.locator("main " + destinations[start].content)).toContainText(state.marker);
      await page.evaluate(() => document.fonts.ready);
      for (let round = 0; round <= rounds; round++) {
        for (const [from, to] of directions) {
          const sample: Sample = { from, to, round };
          samples.push(sample);
          state.marker = `Batch ${String(samples.length).padStart(3, "0")}.`;
          sample.timing = await navigate(page, to, state.marker);
        }
        if (!round) await page.evaluate(() => document.fonts.ready);
      }
    } catch (error) {
      errors.push(String(error));
      throw error;
    } finally {
      const summaries = directions.map(([from, to]) => {
        const values = samples.filter(row => row.to === to && row.round > 0 && row.timing)
          .map(row => row.timing!.ms).sort((a, b) => a - b);
        const p95Ms = values.length === rounds ? values[Math.ceil(values.length * 0.95) - 1] : null;
        return { from, to, count: values.length, p95Ms, passed: p95Ms !== null && p95Ms <= limitMs };
      });
      const report = {
        project: info.project.name, viewport: page.viewportSize(), browser: browser.version(), retry: info.retry,
        startedAt, workers: info.config.workers, limitMs, rounds,
        method: "Trusted pointerdown timestamp to second consecutive ready animation frame in Chromium. Nearest rank per direction. Round 0 warms both routes.",
        scope: "Synthetic desktop bridge and API. Renderer frame proxy only. No physical paint or packaged service timing.",
        samples, summaries, errors, passed: !errors.length && summaries.every(row => row.passed),
      };
      const path = info.outputPath("warm-navigation.json");
      await writeFile(path, JSON.stringify(report, null, 2) + "\n");
      await info.attach("warm-navigation", { path, contentType: "application/json" });
      console.log("Warm navigation", info.project.name, JSON.stringify(summaries));
      if (!errors.length) expect(summaries.filter(row => !row.passed)).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
}
