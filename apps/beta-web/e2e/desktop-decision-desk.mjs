// Run against a packaged internal Mac build with a fresh, synthetic local profile.
// Captures stay in the ignored artifact tree and do not require provider access.
import { _electron } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createDesktopSmokePdf } from "../../../scripts/desktop/pdf-fixtures.mjs";

const root = resolve(import.meta.dirname, "../../..");
const packagePath = (await readFile(join(root, ".desktop/latest-package.txt"), "utf8")).trim();
const captures = join(root, "artifacts/mission/ui");
await mkdir(captures, { recursive: true });
const output = await mkdtemp(join(captures, "decision-desk-"));
const profile = await mkdtemp(join(tmpdir(), "orchestra-ui-check-"));
console.log("Evidence", output);
const app = await _electron.launch({
  executablePath: join(packagePath, "Orchestra Desktop Internal.app/Contents/MacOS/Orchestra Desktop Internal"),
  args: [`--user-data-dir=${profile}`],
  env: { PATH: "", TMPDIR: process.env.TMPDIR ?? "", HOME: process.env.HOME }, timeout: 60000
});
const report = { packagePath, profile, views: [], errors: [], requests: [], checks: [], documentReads: [] };
const checkpoint = () => writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const page = await app.firstWindow();
page.setDefaultTimeout(35000);
page.on("pageerror", e => report.errors.push(e.message));
page.on("response", response => {
  const url = new URL(response.url());
  if (url.protocol !== "orchestra:") return;
  if (response.status() >= 400) report.requests.push([url.pathname, response.status()]);
  if (/\/documents\/[^/]+(\/view)?$/.test(url.pathname)) {
    report.documentReads.push([url.pathname.endsWith("/view") ? "view" : "status", response.status()]);
  }
});

async function resize(width, height) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [width, height]);
  await pause(200);
}

async function setTheme(theme) {
  const switcher = page.getByRole("button", { name: /^Theme: / });
  if (!await switcher.count()) {
    // The setup screens precede the authenticated navigation rail.
    await page.evaluate(t => document.documentElement.dataset.theme = t, theme);
    return "css";
  }
  const desired = `Theme: ${theme.toUpperCase()}`;
  for (let attempts = 0; attempts < 3; attempts++) {
    const prior = await switcher.getAttribute("aria-label");
    if (prior === desired) return "preference";
    await switcher.click();
    await page.waitForFunction(previous => {
      const trigger = document.querySelector('button[aria-label^="Theme: "]');
      return trigger && !trigger.disabled && trigger.getAttribute("aria-label") !== previous;
    }, prior);
  }
  throw new Error(`Could not switch to ${theme}`);
}

async function capture(name) {
  await pause(300);
  for (const theme of ["dark", "light"]) {
    const themeMethod = await setTheme(theme);
    for (const [width, height] of [[1000, 740], [1320, 860]]) {
      await resize(width, height);
      const state = await page.evaluate(() => ({
        width: innerWidth, height: innerHeight, rootWidth: document.documentElement.scrollWidth,
        rootHeight: document.documentElement.scrollHeight, theme: document.documentElement.dataset.theme,
        cta: [...document.querySelectorAll("button")].filter(b => b.textContent.includes("Continue locally")).map(b => {
          const { top, bottom } = b.getBoundingClientRect();
          return { top, bottom, isInView: top >= 0 && bottom <= innerHeight };
        }),
        scrolling: [...document.querySelectorAll("main, section, article, .desk-scroll")]
          .filter(el => el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.tagName, el.className.slice(0, 60), el.clientWidth, el.scrollWidth])
      }));
      const img = `${name}-${width}-${theme}.png`;
      await page.screenshot({ path: join(output, img), scale: "css", animations: "disabled" });
      const analysis = await new AxeBuilder({ page }).setLegacyMode(true)
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      const violations = analysis.violations.map(v => ({ id: v.id, impact: v.impact,
        instances: v.nodes.map(n => ({ target: n.target, summary: n.failureSummary })) }));
      report.views.push({ name, ...state, themeMethod, img, violations });
      await checkpoint();
      console.log(img, state.width, state.height, "axe", violations.map(v => v.id));
      assert.equal(state.theme, theme);
    }
  }
}

try {
  assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), profile);
  const consent = page.getByRole("checkbox");
  const proceed = page.getByRole("button", { name: "Continue locally", exact: true });
  await consent.waitFor({ timeout: 150000 });
  await capture("onboarding");
  assert.equal(await consent.isChecked(), false);
  assert(await proceed.isDisabled());
  await consent.focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  assert(await proceed.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await page.getByLabel("New workspace name").waitFor();
  report.checks.push("Local consent starts unchecked and reaches the enabled action with Space, Tab and Enter");
  await capture("workspaces");
  await page.getByLabel("New workspace name").fill("Cedar Checkout");
  await page.getByRole("button", { name: "Create workspace", exact: true }).click();
  await page.waitForURL("**/memory");
  await page.getByRole("group", { name: "Memory view" }).waitFor();
  await capture("memory-empty");
  const sources = page.getByRole("group", { name: "Memory view" }).getByRole("button", { name: "Source list", exact: true });
  await sources.click();
  await capture("source-list");
  await page.locator("input[type=file]").first().setInputFiles({
    name: "Desktop-Pilot-Requirements.pdf", mimeType: "application/pdf", buffer: await createDesktopSmokePdf()
  });
  const started = performance.now();
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await page.getByRole("button", { name: "Open actions for Desktop-Pilot-Requirements", exact: true }).click({ timeout: 60000 });
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await page.waitForURL("**/view");
  const passage = page.getByText("The pilot launch date is 21 October 2026.", { exact: false }).first();
  await passage.waitFor();
  report.uploadToPassageMs = Math.round(performance.now() - started);
  report.checks.push("Opening immediately after upload reaches the expected passage without restarting");
  await capture("document");
  await page.goto("orchestra://app/chat");
  const composer = page.getByPlaceholder("Ask Socrates anything about your project…");
  await composer.waitFor();
  await capture("chat-empty");
  await composer.fill("When is the desktop pilot launch date?");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await page.getByText("Evidence-only fallback", { exact: true }).first().waitFor({ timeout: 60000 });
  assert((await page.locator("body").innerText()).includes("21 October 2026"));
  await capture("chat-evidence");
  const conversation = page.url();
  const documentLink = page.locator('a[href^="/memory/docs/"]').first();
  await documentLink.click();
  await passage.waitFor();
  await page.getByText("Viewing the cited revision.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Download original" }).count(), 0);
  report.checks.push("The answer opens the pinned document without offering today's original as historical");
  await capture("citation");
  await page.goto(conversation);
  await page.getByText("Evidence-only fallback", { exact: true }).first().waitFor();
  const historyLink = page.locator('a[href*="section="][href*="revision="]').first();
  if (await historyLink.count()) {
    await historyLink.click();
    await page.getByRole("heading", { name: "Cited Live Doc revision" }).waitFor();
    await page.getByRole("region", { name: "Cited Live Doc revision" }).getByRole("heading", { level: 3 }).waitFor();
    await capture("live-doc");
    await page.getByRole("button", { name: "Close section" }).click();
    assert(await sources.evaluate(el => el === document.activeElement));
    report.checks.push("A pinned Live Doc link opens history and returns focus to Source list");
  }
  for (const route of ["memory", "truth-inbox", "dashboard", "settings", "timeline", "delivery"]) {
    await page.goto(`orchestra://app/${route}`);
    await page.getByRole("heading", { level: 1 }).first().waitFor();
    assert.equal(new URL(page.url()).pathname, `/${route}`);
    await capture(route);
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.requests, []);
  for (const view of report.views) {
    if (view.name === "onboarding") assert.equal(view.cta[0]?.isInView, true, view.img);
    assert(view.rootWidth <= view.width + 1, view.img);
    assert.deepEqual(view.scrolling, [], view.img);
    assert.deepEqual(view.violations, [], view.img);
  }
  report.passed = true;
} catch (error) {
  report.failure = String(error);
  await page.screenshot({ path: join(output, "failure.png"), scale: "css" }).catch(() => {});
  throw error;
} finally {
  await checkpoint();
  await app.close();
}
