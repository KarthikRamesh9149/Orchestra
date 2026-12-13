import { expect, test, type Locator, type Page } from "@playwright/test";
import { projectFixture } from "./project-overview.fixture";

async function checkComposerAlongsideResearch(page: Page, view: Locator) {
  const draft = page.getByRole("textbox", { name: /Ask Socrates anything/ });
  await draft.fill("Check the delivery date");
  for (const name of ["Add a PDF or DOCX to project memory", "Send message"]) {
    const control = page.getByRole("button", { name, exact: true });
    await control.focus();
    await expect(control).toBeFocused();
    await expect(control).toBeInViewport({ratio:0.95});
    // Playwright may scroll an obscured control before a trial click. First
    // check the location seen by the keyboard user who just focused it.
    expect(await control.evaluate(button => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), name + " is covered at keyboard focus").toBe(true);
    await control.click({ trial: true, timeout: 2500 });
    await expect(draft).toHaveValue("Check the delivery date");
  }
  await draft.fill("");
  await view.focus();
  await expect(view).toBeFocused();
  await expect(view).toBeInViewport({ratio:0.95});
}

test("a first chat message keeps a minimized research start attached to its single receipt", async ({page}, info) => {
  const state = await projectFixture(page, info.project.name === "tablet-768" ? "dark" : "light", true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const id = "55555555-5555-4555-8555-555555555555";
  const run = { id, projectId:"cedar", status:"running", progress:{percent:42,stage:"queued"},
    results:null, createdAt:"2026-10-21T01:59:55.000Z" };
  let release!: () => void;
  const receipt = new Promise<void>(resolve => { release = resolve; });
  let starts = 0;
  await page.route("**/deep-research/usage", route => route.fulfill({json:{data:{used:1,limit:5,resetLabel:"Sunday"}}}));
  await page.route("**/deep-research", async route => {
    expect(route.request().method()).toBe("POST");
    starts++;
    await receipt;
    await route.fulfill({status:202,json:{data:run}});
  });
  await page.route("**/deep-research/" + id, route => route.fulfill({json:{data:run}}));

  await page.goto("/chat");
  const draft = page.getByRole("textbox",{name:/Ask Socrates/});
  const view = page.getByRole("button",{name:"View",exact:true});
  const thread = "/chat/22222222-2222-4222-8222-222222222222";
  try {
    await page.getByRole("button",{name:/^Deep Research$/i}).press("Enter");
    await page.getByRole("textbox",{name:"Research focus"}).fill("Review the pilot timeline");
    await page.getByRole("button",{name:"Run Research"}).press("Enter");
    await expect.poll(() => starts).toBe(1);
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();
    await draft.fill("When does the pilot launch?");
    await expect(page.getByRole("button",{name:"Send message"})).toBeEnabled();
    await draft.press("Enter");
    await expect(page).toHaveURL(thread);
    await expect(draft).toBeFocused();
    await expect(page.getByRole("status").filter({hasText:"Starting Deep Research"})).toBeVisible();
    await view.press("Enter");
    await expect(page.getByRole("button",{name:"Starting…"})).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();
  } finally { release(); }
  await expect(page).toHaveURL(thread + "?researchRun=" + id);
  await view.press("Enter");
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow","42");
  expect(state.messages).toEqual(["When does the pilot launch?"]);
  expect(starts).toBe(1);
  expect(await page.pageErrors()).toEqual([]);
});

test("research status recovers by keyboard and run ID across a reload without another submission", async ({page}, info) => {
  const theme = info.project.name === "tablet-768" ? "dark" : "light";
  await projectFixture(page, theme, true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (info.project.name === "mobile-390") await page.setViewportSize({width:320, height:256});

  const id = "55555555-5555-4555-8555-555555555555";
  const run = { id, projectId:"cedar", status:"running", progress:{percent:40,stage:"synthesizing_report"},
    results:null, createdAt:"2026-10-21T01:59:55.000Z" };
  let starts = 0, checks = 0;
  let response: "offline" | "working" | "failed" = "offline";
  await page.route("**/deep-research/usage", route => route.fulfill({json:{data:{used:1,limit:5,resetLabel:"Sunday"}}}));
  await page.route("**/deep-research", route => {
    expect(route.request().method()).toBe("POST");
    starts++;
    return route.fulfill({status:202,json:{data:run}});
  });
  await page.route("**/deep-research/" + id, route => {
    expect(route.request().method()).toBe("GET");
    checks++;
    if (response === "offline") return route.fulfill({status:503,json:{error:{code:"offline",message:"Status service unavailable."}}});
    if (response === "failed") return route.fulfill({json:{data:{...run,status:"failed",error:"The worker stopped."}}});
    return route.fulfill({json:{data:run}});
  });

  await page.goto("/chat?keep=1");
  await page.getByRole("button",{name:/^Deep Research$/i}).press("Enter");
  await page.getByRole("textbox",{name:/Research focus/i}).fill("Review the pilot timeline");
  await page.getByRole("button",{name:"Run Research"}).press("Enter");
  await expect(page).toHaveURL("/chat?keep=1&researchRun=" + id);
  const paused = page.getByRole("dialog",{name:"Research updates paused"});
  await expect(paused).toBeVisible({timeout:15_000});
  await expect(paused.getByRole("alert")).toContainText("Status service unavailable.");
  const check = paused.getByRole("button",{name:"Check status"});
  await expect(check).toBeFocused();
  await expect(check).toBeInViewport();
  expect(starts).toBe(1);
  await page.keyboard.press("Escape");

  const view = page.getByRole("button",{name:"View",exact:true});
  await expect(view).toBeFocused();
  await expect(view).toBeInViewport({ratio:0.95});
  await expect(page.getByRole("status").filter({hasText:"Research updates paused"})).toBeVisible();
  await expect(page).toHaveURL("/chat?keep=1&researchRun=" + id);
  const appearance = await view.evaluate(button => {
    const pill = button.parentElement!;
    const luminance = (color: string) => {
      const [r,g,b] = color.match(/[\d.]+/g)!.map(channel => {
        const value = Number(channel) / 255;
        return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      });
      return .2126 * r + .7152 * g + .0722 * b;
    };
    const text = luminance(getComputedStyle(button).color);
    const background = luminance(getComputedStyle(pill).backgroundColor);
    return { contrast: (Math.max(text,background)+.05)/(Math.min(text,background)+.05),
      animations: pill.getAnimations({subtree:true}).length, fits: pill.scrollWidth <= pill.clientWidth + 1 };
  });
  expect(appearance.contrast).toBeGreaterThanOrEqual(4.5);
  expect(appearance.animations).toBe(0);
  expect(appearance.fits).toBe(true);
  await page.screenshot({path:info.outputPath("paused-research.png"),animations:"disabled"});
  await checkComposerAlongsideResearch(page, view);

  await page.keyboard.press("Enter");
  await expect(check).toBeFocused();
  response = "working";
  const beforeCheck = checks;
  await page.keyboard.press("Space");
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow","40");
  expect(checks).toBeGreaterThan(beforeCheck);
  await page.getByRole("button",{name:"Minimize Deep Research"}).press("Enter");
  await expect(view).toBeFocused();
  await expect(page).toHaveURL("/chat?keep=1&researchRun=" + id);
  await checkComposerAlongsideResearch(page, view);
  response = "failed";
  const beforeReload = checks;
  await page.reload();
  const failed = page.getByRole("dialog",{name:"Deep Research failed"});
  await expect(failed.getByRole("alert")).toHaveText("The worker stopped.");
  expect(checks).toBeGreaterThan(beforeReload);
  await failed.getByRole("button",{name:"Set up a new run"}).press("Enter");
  await expect(page).toHaveURL("/chat?keep=1");
  await expect(page.getByRole("textbox",{name:/Research focus/i})).toHaveValue("");
  await page.getByRole("button",{name:"Reopen last run"}).press("Enter");
  await expect(failed).toBeVisible();
  expect(starts).toBe(1);
  expect(await page.pageErrors()).toEqual([]);
});

const stopId = "66666666-6666-4666-8666-666666666666";
const activeRun = { id:stopId, projectId:"cedar", status:"running", progress:{percent:55, stage:"synthesizing_report"},
  results:null, createdAt:"2026-10-21T01:59:37.000Z" };
const stoppedRun = { ...activeRun, status:"failed", progress:{percent:55,stage:"cancelled"},
  error:"Research cancelled. Requests already sent to a provider may still finish and incur charges." };

test("a lost stop receipt can be retried by ID, minimized and verified on reload", async ({page}, info) => {
  await projectFixture(page, info.project.name === "tablet-768" ? "dark" : "light", true);
  await page.emulateMedia({reducedMotion:"reduce"});
  if (info.project.name === "mobile-390") await page.setViewportSize({width:320,height:256});
  let starts = 0, stops = 0, stopped = false;
  let confirm!: () => void;
  const receipt = new Promise<void>(resolve => { confirm = resolve; });
  await page.route("**/deep-research", route => { starts++; return route.abort(); });
  await page.route("**/deep-research/usage", route => route.fulfill({json:{data:{used:1,limit:5,resetLabel:"Sunday"}}}));
  await page.route("**/deep-research/" + stopId, route => route.fulfill({json:{data:stopped ? stoppedRun : activeRun}}));
  await page.route("**/deep-research/" + stopId + "/cancel", async route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({});
    stops++;
    if (stops === 1) return route.fulfill({status:503,json:{error:{code:"unavailable",message:"No confirmation."}}});
    await receipt;
    stopped = true;
    return route.fulfill({json:{data:stoppedRun}});
  });

  const path = "/chat?researchRun=" + stopId;
  await page.goto(path);
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow","55");
  const stop = page.getByRole("button",{name:"Stop research",exact:true});
  await expect(stop).toHaveAccessibleDescription(/provider.*charges/i);
  await expect(page.getByRole("button",{name:"Minimize Deep Research"})).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(stop).toBeFocused();
  await expect(stop).toBeInViewport({ratio:0.9});
  await page.keyboard.press("Enter");

  const unknown = page.getByRole("dialog",{name:"Stop not confirmed"});
  await expect(unknown.getByRole("alert")).toContainText("may still be running");
  await expect(unknown.getByRole("button",{name:"Check status"})).toBeFocused();
  await expect(page).toHaveURL(path);
  await page.keyboard.press("Tab");
  const retry = unknown.getByRole("button",{name:"Retry stop"});
  await expect(retry).toBeFocused();
  await expect(retry).toBeInViewport({ratio:0.9});
  await page.screenshot({path:info.outputPath("stop-unconfirmed.png"),animations:"disabled"});
  try {
    await page.keyboard.press("Space");
    const pending = page.getByRole("dialog",{name:"Stopping Deep Research"});
    await expect(pending.getByRole("status")).toContainText("Waiting for confirmation");
    await expect(pending.getByRole("button",{name:"Stopping…"})).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button",{name:"View",exact:true})).toBeFocused();
    await expect(page.getByRole("status").filter({hasText:"Stopping Deep Research"})).toBeVisible();
    await expect(page).toHaveURL(path);
    await expect.poll(() => stops).toBe(2);
  } finally { confirm(); }

  await expect(page.getByRole("status").filter({hasText:"Deep Research stopped"})).toBeVisible();
  await page.keyboard.press("Enter");
  const confirmed = page.getByRole("dialog",{name:"Deep Research stopped"});
  await expect(confirmed.getByRole("status")).toContainText(/provider.*charges/i);
  await expect(confirmed.getByRole("button",{name:"Close",exact:true})).toBeFocused();
  await page.reload();
  await expect(confirmed.getByRole("status")).toContainText(/confirmed the stop/);
  await expect(page.getByText("Deep Research failed")).toHaveCount(0);
  await page.screenshot({path:info.outputPath("stop-confirmed.png"),animations:"disabled"});
  expect(starts).toBe(0);
  expect(stops).toBe(2);
  expect(await page.pageErrors()).toEqual([]);
});

test("a report completed before Stop remains available and a denied stop hides its run", async ({page}, info) => {
  await projectFixture(page, info.project.name === "tablet-768" ? "dark" : "light", true);
  const secondId = "77777777-7777-4777-8777-777777777777";
  const report = { ...activeRun, status:"completed", progress:{percent:100,stage:"completed"}, results:{
    executiveSummary:"The pilot evidence is ready.", findings:[], marketContext:[], expansionOpportunities:[],
    recommendedActions:[], sources:[], stats:{totalSources:1,slackMessages:0,commits:0,docs:1,webSources:0,duration:"23s"},
  }};
  let starts = 0, stops = 0;
  await page.route("**/deep-research", route => { starts++; return route.abort(); });
  await page.route("**/deep-research/usage", route => route.fulfill({json:{data:{used:1,limit:5,resetLabel:"Sunday"}}}));
  for (const id of [stopId, secondId]) {
    await page.route("**/deep-research/" + id, route => route.fulfill({json:{data:{...activeRun,id}}}));
    await page.route("**/deep-research/" + id + "/cancel", route => {
      stops++;
      return id === stopId ? route.fulfill({json:{data:report}}) : route.fulfill({
        status:404,json:{data:null,error:{code:"not_found",message:"Private denial detail"}},
      });
    });
    await page.goto("/chat?researchRun=" + id);
    await expect(page.getByRole("progressbar")).toBeVisible();
    await page.getByRole("button",{name:"Stop research",exact:true}).press("Enter");
    if (id === stopId) {
      const completed = page.getByRole("dialog",{name:"Deep Research Complete"});
      await expect(completed.getByRole("status")).toContainText(/finished before/);
      await expect(completed.getByText("The pilot evidence is ready.")).toBeVisible();
      await expect(completed.getByRole("button",{name:"Download Report"})).toBeEnabled();
    } else {
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText(/no longer verify access/);
      await expect(page.getByText(/Private denial detail|The pilot evidence is ready/)).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.getByRole("button",{name:/^Deep Research$/i}).press("Enter");
      await expect(page.getByRole("dialog",{name:"Configure your Deep Research"})).toBeVisible();
      await expect(page.getByRole("button",{name:"Reopen last run"})).toHaveCount(0);
    }
    await expect(page.getByText("Deep Research stopped")).toHaveCount(0);
  }
  expect(starts).toBe(0);
  expect(stops).toBe(2);
  expect(await page.pageErrors()).toEqual([]);
});
