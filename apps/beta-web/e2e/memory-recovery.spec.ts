import { expect, test, type Locator } from "@playwright/test";
import { projectFixture } from "./project-overview.fixture";

async function foregroundContrast(button: Locator, outline = false) {
  return button.evaluate((element, outline) => {
    const rgb = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (channels: number[]) => channels.slice(0, 3).reduce((total, byte, i) => {
      const value = byte / 255;
      return total + [0.2126, 0.7152, 0.0722][i] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    const layers: number[][] = [];
    for (let node: Element | null = outline ? element.parentElement : element; node; node = node.parentElement) {
      const color = rgb(getComputedStyle(node).backgroundColor);
      layers.unshift(color);
      if ((color[3] ?? 1) === 1) break;
    }
    const background = layers.reduce((base, next) => base.map((value, i) =>
      value + (next[i] - value) * (next[3] ?? 1)), [255, 255, 255]);
    const style = getComputedStyle(element);
    const foreground = rgb(outline ? style.outlineColor : style.color);
    if (outline && (!element.matches(":focus-visible") || style.outlineStyle === "none" || parseFloat(style.outlineWidth) < 2 || (foreground[3] ?? 1) < 1)) return 0;
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  }, outline);
}

test("document actions restore keyboard focus without undoing Tab during a delayed copy", async ({ page }) => {
  await projectFixture(page, "light", true);
  const brief = { id: "brief", projectId: "cedar", title: "Design brief", currentVersion: { id: "v1", status: "failed", fileName: "brief.pdf" } };
  const other = { ...brief, id: "notes", title: "Notes", currentVersion: { id: "v2", status: "ready", fileName: "notes.pdf" } };
  const saves: string[][] = [];
  const copies: string[] = [];
  let retries = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/v1/projects/cedar/documents**", route => {
    const path = new URL(route.request().url()).pathname;
    const send = (data: unknown) => route.fulfill({ json: { data, meta: null, error: null } });
    if (path.endsWith("/documents")) return send([brief, other]);
    if (path.endsWith("/brief/reprocess") && route.request().method() === "POST") {
      retries++;
      return send({ queued: true });
    }
    if (path.endsWith("/brief")) return send({ ...brief, currentVersion: { ...brief.currentVersion, status: "partial" } });
    return route.fallback();
  });
  await page.exposeFunction("cancelSave", (...args: string[]) => {
    saves.push(args);
    return { ok: true, data: { cancelled: true } };
  });
  await page.exposeFunction("copyId", async (id: string) => {
    copies.push(id);
    if (copies.length === 2) await pending;
    return { ok: true };
  });
  await page.goto("/memory?view=sources");
  await page.evaluate(() => {
    const fixture = window as unknown as { orchestra: object; cancelSave: () => unknown; copyId: () => unknown };
    Object.assign(fixture.orchestra, { downloadDocument: fixture.cancelSave, copyText: fixture.copyId });
  });
  const trigger = page.getByRole("button", { name: "Open actions for Design brief" });
  const next = page.getByRole("button", { name: "Open actions for Notes" });
  for (const name of ["Download original", "Retry processing", "Copy doc ID"]) {
    await trigger.press("Enter");
    await page.getByRole("button", { name, exact: true }).press("Enter");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toBeFocused();
    if (name === "Retry processing") await expect(page.getByText("Partially processed", { exact: true })).toBeVisible();
  }
  expect(saves).toEqual([["cedar", "brief", "v1"]]);
  expect(retries).toBe(1);
  await expect(page.getByText("Original document saved.")).toHaveCount(0);
  await trigger.press("Enter");
  await page.getByRole("button", { name: "Copy doc ID" }).press("Enter");
  try {
    await expect.poll(() => copies).toEqual(["brief", "brief"]);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  } finally { release(); }
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(next).toBeFocused();
  expect(await page.pageErrors()).toEqual([]);
});

test("Memory keeps upload controls legible and removal inside its keyboard dialog", async ({page}) => {
  const width = page.viewportSize()!.width;
  const theme = width === 768 ? "dark" : "light";
  await projectFixture(page, theme, true);
  const title = "Important-" + "brief".repeat(42);
  const row = { id: "brief", projectId: "cedar", title, currentVersion: { id: "version-1", status: "ready", fileName: "brief.pdf" } };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let removed = false;
  await page.route("**/v1/projects/cedar/documents**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const send = (data: unknown) => route.fulfill({json:{data,meta:null,error:null}});
    if (path.endsWith("/documents")) return send(removed ? [] : [row]);
    if (path.endsWith("/documents/brief") && req.method() === "DELETE") {
      removed = true;
      return send({ documentId: row.id, archivedAt: "2026-11-12T10:00:00.000Z" });
    }
    if (path.endsWith("/documents/upload")) {
      await held;
      return send({document:row});
    }
    return route.fallback();
  });
  await page.goto("/memory?view=sources");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  const trigger = page.getByRole("button", {name:"Open actions for " + title, exact:true});
  await expect(trigger).toBeVisible();
  await page.locator('input[type="file"]').first().setInputFiles({
    name:"synthetic.pdf", mimeType:"application/pdf", buffer:Buffer.from("synthetic"),
  });
  try {
    await page.getByRole("button", {name:"Upload",exact:true}).click();
    const stop = page.getByRole("button", {name:"Stop upload"});
    await expect(stop).toBeVisible();
    await expect(stop).toBeInViewport();
    await expect(stop).toBeFocused();
    expect(await foregroundContrast(stop), "Stop upload in " + theme).toBeGreaterThanOrEqual(4.5);
  } finally { release(); }
  await expect(page.getByRole("link", {name:"Open document"})).toBeVisible();
  // Check the instant focus enters. Waiting for visibility alone would
  // miss a dialog that starts invisible and scales under keyboard focus.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => {
    const capture = (event: FocusEvent) => {
      const dialog = (event.target as HTMLElement | null)?.closest('[role="alertdialog"]');
      if (!dialog || dialog.hasAttribute("data-first-focus")) return;
      const style = getComputedStyle(dialog);
      dialog.setAttribute("data-first-focus", JSON.stringify([
        matchMedia("(prefers-reduced-motion: reduce)").matches, style.opacity, style.transform,
      ]));
    };
    document.addEventListener("focusin", capture, true);
  });
  const openDialog = async () => {
    await trigger.press("Enter");
    const remove = page.getByRole("button", {name:"Remove from memory",exact:true});
    await expect(remove).toBeVisible();
    expect(await foregroundContrast(remove), "Remove from memory in " + theme).toBeGreaterThanOrEqual(4.5);
    await remove.press("Enter");
    const dialog = page.getByRole("alertdialog", {name:"Remove Document"});
    await expect(dialog.getByRole("button", {name:"Cancel"})).toBeFocused();
    expect(JSON.parse((await dialog.getAttribute("data-first-focus"))!)).toEqual([true, "1", "none"]);
    return dialog;
  };
  const dialog = await openDialog();
  if (width === 390) await page.setViewportSize({width:320,height:256});
  await expect.poll(() => page.getByRole("tablist", {name: "Memory sources", includeHidden: true}).evaluate(el => {
    const scroller = el.closest(".desk-scroll");
    return Boolean(scroller && scroller.scrollWidth <= scroller.clientWidth &&
      [...el.querySelectorAll('[role="tab"]')].every(tab =>
        tab.getBoundingClientRect().right <= innerWidth && tab.scrollWidth <= tab.clientWidth));
  })).toBe(true);
  // A "document uploaded" notification may still be on screen. It
  // cannot cover either the heading or the destructive action.
  await expect.poll(() => dialog.getByRole("heading").evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [0.15, 0.5, 0.85].every(fraction =>
      el.contains(document.elementFromPoint(rect.left + rect.width * fraction, rect.top + rect.height / 2)));
  })).toBe(true);
  const cancel = dialog.getByRole("button", {name:"Cancel"});
  for (const key of ["Control+k", "Meta+k"]) {
    await page.keyboard.press(key);
    await expect(cancel).toBeFocused();
  }
  await page.keyboard.press("Shift+Tab");
  const confirm = dialog.getByRole("button", {name:"Remove", exact:true});
  await expect(confirm).toBeFocused();
  await expect(confirm).toBeInViewport();
  expect(await foregroundContrast(confirm, true), "Confirm focus ring in " + theme).toBeGreaterThanOrEqual(3);
  expect(await foregroundContrast(confirm), "Confirm removal in " + theme).toBeGreaterThanOrEqual(4.5);
  await expect.poll(() => dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight <= innerHeight)).toBe(true);
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  expect(await foregroundContrast(cancel, true), "Cancel focus ring in " + theme).toBeGreaterThanOrEqual(3);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  expect(removed).toBe(false);
  for (let i = 0; i < 3; i++) {
    await openDialog();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", {name:"Remove from memory",exact:true})).toHaveCount(0);
  }
  await openDialog();
  await confirm.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
  await expect(page.getByRole("button", {name:"Source list",exact:true})).toBeFocused();
  expect(removed).toBe(true);
  expect(await page.pageErrors()).toEqual([]);
});
