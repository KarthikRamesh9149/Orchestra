import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { emptyInbox, emptyResearchPage } from "./fixtures";

// Exercise the real renderer with deterministic, synthetic bridge and API replies.
// Native startup, parsing and persistence are measured by desktop-decision-desk.mjs.
for (const theme of ["dark", "light"] as const) {
  test(`desktop setup, early opening and citation recovery in ${theme} mode`, async ({ page }, info) => {
    const errors: string[] = [];
    const requests: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(mode => {
      localStorage.setItem("orchestra-theme", mode);
      const success = async () => ({ ok: true, data: [] });
      Object.assign(window, { orchestra: {
        status: async () => ({ state: "ready" }),
        bootstrap: async () => ({ ok: true, data: {
          user: { id: "local-owner", orgId: "local", displayName: "Local owner", globalRole: "owner", workspaceRoleDefault: "manager" },
          workspaces: [{ projectId: "cedar", name: "Cedar Checkout", organizationId: "local", role: "manager", current: true }],
          onboarded: false,
        } }),
        completeOnboarding: success,
        shared: { list: success }
      } });
    }, theme);
    let ready = false;
    const doc = { id: "pilot", projectId: "cedar", title: "Desktop-Pilot-Requirements", currentVersion: { fileName: "Desktop-Pilot-Requirements.pdf", status: "processing" } };
    await page.route("**/v1/**", async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const send = (data: unknown) => route.fulfill({ json: { data, error: null, meta: null } });
      if (path.endsWith("/appearance-preference")) return send({ theme });
      if (path.endsWith("/context")) return route.fulfill({ json: emptyResearchPage });
      if (path.endsWith("/truth-inbox")) return send(emptyInbox);
      if (path.endsWith("/documents")) return send([doc]);
      if (path.endsWith("/documents/pilot")) {
        requests.push("status");
        return send({ ...doc, currentVersion: { ...doc.currentVersion, status: ready ? "partial" : "processing" } });
      }
      if (path.endsWith("/documents/pilot/view")) {
        requests.push("view");
        if (!ready) return route.fulfill({ status: 409, json: { error: { code: "document_version_not_viewable", message: "Still processing" } } });
        return send({ document: doc, version: { id: "pilot-v1", parseRevision: 1, status: "partial", mimeType: "application/pdf" },
          sections: [{ anchorId: "launch", pageNumber: 1, text: "The pilot launch date is 21 October 2026.", citationLabel: "Page one" }] });
      }
      if (path.endsWith("/live-doc/sections/overview/history")) {
        return send({ section: { sectionKey: "overview", sectionLabel: "Product Overview", currentContent: "Today's plan" },
          revisions: [{ revisionId: "past", eventType: "proposal_rejected", timestamp: "2026-08-10T03:00:00Z", nextContent: "At the time of review, the pilot was scheduled for October." }] });
      }
      if (path.endsWith("/documents/pilot-older/view")) {
        requests.push(`pinned:${url.searchParams.get("versionId")}`);
        return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "You do not have permission to read this revision." } } });
      }
      if (/\/(connectors|readiness|threads|sessions|documents|prewarm|research|saved)$/.test(path)) return send([]);
      return route.fulfill({ status: 404, json: { error: { code: "missing_fixture", message: path } } });
    });
    const capture = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.screenshot({ path: info.outputPath(`${name}-${theme}.png`), animations: "disabled" });
      const overflow = await page.evaluate(() => [...document.querySelectorAll("html, main, article, section, .desk-scroll")]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.tagName, el.className]));
      expect(overflow, name).toEqual([]);
      const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(result.violations, name).toEqual([]);
    };
    await page.goto("/onboarding");
    const consent = page.getByRole("checkbox");
    const proceed = page.getByRole("button", { name: "Continue locally" });
    await expect(consent).not.toBeChecked();
    await expect(proceed).toBeDisabled();
    await capture("onboarding");
    if (info.project.name === "desktop-1440") {
      for (const [width, height] of [[1000, 740], [1320, 828]]) {
        await page.setViewportSize({ width, height });
        await capture(`onboarding-${width}`);
        const rect = await proceed.boundingBox();
        expect(rect).not.toBeNull();
        expect(rect!.y + rect!.height).toBeLessThanOrEqual(height);
        console.log("Continue locally", { theme, width, bottom: rect!.y + rect!.height, height });
      }
    }
    await consent.focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    await expect(proceed).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("New workspace name")).toBeVisible();
    await capture("workspaces");
    await page.goto("/memory?view=sources");
    await page.getByRole("button", { name: "Open actions for Desktop-Pilot-Requirements", exact: true }).click();
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByText(/Document processing is in progress/)).toBeVisible();
    expect(requests).not.toContain("view");
    await capture("processing");
    ready = true;
    await expect(page.getByText("The pilot launch date is 21 October 2026.")).toBeVisible();
    expect(requests.filter(r => r === "view")).toHaveLength(1);
    await capture("document");
    await page.goto("/memory/docs/pilot-older/view?versionId=exact&anchor=launch");
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible();
    await expect(page.getByText("Loading the parsed document text...")).toHaveCount(0);
    await capture("recovery");
    await retry.click();
    await expect.poll(() => requests.slice(-2)).toEqual(["pinned:exact", "pinned:exact"]);
    await page.goto("/memory?section=overview&revision=past");
    await expect(page.getByText(/At the time of review/)).toBeVisible();
    await expect(page.getByText("Today's plan")).toHaveCount(0);
    await expect(page.getByText(/Rejected proposal. Do not implement/)).toBeVisible();
    await capture("live-doc");
    await page.getByRole("button", { name: "Close section" }).click();
    await expect(page.getByRole("button", { name: "Source list", exact: true })).toBeFocused();
    expect(errors).toEqual([]);
  });
}
