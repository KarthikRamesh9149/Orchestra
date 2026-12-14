import { expect, test } from "@playwright/test";
import { projectFixture } from "./project-overview.fixture";

test.describe("public search", () => {
  test.use({ hasTouch: true });
  test("the privacy explanation remains readable without hover or turning on search", async ({ page }) => {
    const width = page.viewportSize()!.width;
    await projectFixture(page, width === 768 ? "dark" : "light", true);
    await page.route("**/deep-research/usage", route => route.fulfill({ json: { data: { used: 0, limit: 5, resetLabel: "Sunday", webSearch: { available: true, reason: null } } } }));
    await page.goto("/chat");
    await page.getByRole("button", { name: /Deep Research/i }).click();
    const dialog = page.getByRole("dialog", { name: "Configure your Deep Research" });
    const explanation = dialog.getByText(/Internal evidence text is never sent to web search/);
    const toggle = dialog.getByRole("button", { name: /Use public web search/ });
    if (width === 390) await page.setViewportSize({ width: 320, height: 256 });
    await expect(toggle).toBeDisabled();
    await expect(dialog.getByRole("button", { name: /Internal \+ public web/ })).toBeEnabled();
    await explanation.scrollIntoViewIfNeeded();
    await expect(explanation).toBeInViewport({ ratio: .95 });
    await expect(toggle).toHaveAccessibleDescription(/research focus.*Internal evidence text is never sent to web search/);
    await explanation.tap();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await dialog.getByRole("button", { name: /Internal \+ public web/ }).press("Enter");
    await page.keyboard.press("Tab");
    await expect(toggle).toBeFocused();
    await expect(toggle).toBeInViewport();
    await explanation.tap();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: /Internal only/ }).tap();
    await expect(toggle).toBeDisabled();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(explanation).toBeVisible();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll("div, p")].every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    expect(await page.pageErrors()).toEqual([]);
  });

  test("disabled public search explains the restriction and keeps internal research keyboard accessible", async ({ page }) => {
    const width = page.viewportSize()!.width;
    await projectFixture(page, width === 768 ? "dark" : "light", true);
    await page.route("**/deep-research/usage", route => route.fulfill({ json: { data: {
      used: 0, limit: 5, resetLabel: "Sunday", webSearch: { available: false, reason: "disabled" },
    } } }));
    const starts: unknown[] = [];
    await page.route("**/deep-research", route => {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { data: null, error: {
        code: "ai_not_configured", message: "Configure desktop AI before starting research.",
      } } });
    });
    await page.goto("/chat");
    await page.getByRole("button", { name: /Deep Research/i }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Configure your Deep Research" });
    const reason = dialog.getByText("Public web search is turned off.");
    if (width === 390) await page.setViewportSize({ width: 320, height: 256 });
    await reason.scrollIntoViewIfNeeded();
    await expect(reason).toBeInViewport({ ratio: .95 });
    for (const name of [/Internal \+ public web/, /Use public web search/]) {
      const control = dialog.getByRole("button", { name });
      await expect(control).toBeDisabled();
      await expect(control).toHaveAccessibleDescription(/Public web search is turned off/);
    }
    await reason.tap();
    await dialog.getByRole("button", { name: /Internal only/ }).press("Enter");
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Executive Summary" })).toBeFocused();
    await dialog.getByRole("textbox", { name: "Research focus" }).fill("Check pilot records");
    await dialog.getByRole("button", { name: "Run Research" }).press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Configure desktop AI before starting research.");
    expect(starts).toEqual([expect.objectContaining({ sources: ["docs"], privacyMode: "internal_only", webSearchEnabled: false })]);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll("div, p")].every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    expect(await page.pageErrors()).toEqual([]);
  });
});

test("a short research report keeps the summary and citation jumps reachable and withdraws on denial", async ({page},info)=>{
  const runId="22222222-2222-4222-8222-222222222222";
  const actionId="b".repeat(64);
  const width=info.project.name==="mobile-390"?320:info.project.use.viewport!.width;
  await page.setViewportSize({width,height:256});
  await projectFixture(page,info.project.name==="tablet-768"?"dark":"light",true);
  await page.route("**/deep-research/usage",route=>route.fulfill({json:{data:{used:1,limit:5,resetLabel:"Sunday"}}}));
  await page.route("**/deep-research/"+runId,route=>route.fulfill({json:{data:{
    id:runId,projectId:"cedar",status:"completed",progress:{percent:100,stage:"completed"},
    webSearchRequested:true,webSearchUsed:true,webSearchStatus:"used",
    results:{executiveSummary:"The pilot requires one final review [E1].",
      findings:[{title:"Confirm the supplier date",category:"Schedule",severity:"HIGH",description:"Ask the logistics lead to confirm Friday.",sources:"E1 · E2"},
        {title:"Check handoff",category:"Schedule",severity:"MEDIUM",description:"Check the pilot handoff.",sources:"E1"}],
      recommendedActions:[{priority:"THIS WEEK",action:"Confirm delivery with the supplier.",id:actionId,source:"E3"}],
      sources:[{provider:"Documents",kind:"internal",ref:"E1",label:"Pilot requirements",href:"/memory/docs/pilot/view?versionId=pilot-v1#launch"},
        {provider:"Documents",kind:"internal",ref:"E2",label:"Pilot delivery",href:"/memory/docs/pilot/view?versionId=pilot-v1#delivery"},
        {provider:"Slack",kind:"internal",ref:"E3",label:"Supplier conversation",href:null,target:{kind:"message",id:"message"}},
        {provider:"Web",kind:"web",ref:"W1",label:"Launch comparison",href:"https://example.com/launch"}],
      marketContext:[{title:"Market timing",body:"Comparable launches require review [W1]."}],
      expansionOpportunities:["Consider a second pilot [E2, W1]."],
      stats:{totalSources:3,slackMessages:1,commits:0,docs:1,webSources:1,duration:"8s"}}
  }}}));
  await page.route("**/deep-research/"+runId+"/sources/E3",route=>route.fulfill({json:{data:{title:"Supplier conversation",text:"Private forecast for Friday.",detail:null}}}));
  await page.route("**/deep-research/"+runId+"/actions/"+actionId,route=>route.fulfill({status:409,json:{data:null,error:{code:"source_access_changed",message:"Private withdrawal reason"}}}));
  await page.goto("/chat?researchRun="+runId);
  const dialog=page.getByRole("dialog",{name:"Deep Research Complete"});
  await expect(dialog).toBeVisible();
  const summary=dialog.getByText("The pilot requires one final review",{exact:false});
  await page.screenshot({path:info.outputPath("report-open.png"),animations:"disabled"});
  await summary.scrollIntoViewIfNeeded({timeout:3000});
  await expect(summary).toBeInViewport({ratio:0.95,timeout:3000});
  await page.screenshot({path:info.outputPath("report-summary.png"),animations:"disabled"});
  const doc=dialog.getByRole("link",{name:/Pilot requirements/});
  await summary.getByRole("button",{name:"Go to source E1"}).press("Enter");
  await expect(doc).toBeFocused();
  await expect(doc).toBeInViewport({ratio:0.95});
  const market=dialog.getByText("Comparable launches require review",{exact:false});
  await market.getByRole("button",{name:"Go to source W1"}).press("Enter");
  const web=dialog.getByRole("link",{name:/Launch comparison/});
  await expect(web).toBeFocused();
  await expect(web).toHaveAttribute("href","https://example.com/launch");
  await expect(web).toBeInViewport({ratio:0.95});
  for (const severity of ["HIGH", "MEDIUM"]) {
    const badge = dialog.getByText(severity, { exact: true });
    const contrast = await badge.evaluate(el => {
      const luminance = (color: string) => {
        const [r,g,b] = color.match(/\d+/g)!.map(channel => {
          const value = Number(channel) / 255;
          return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
        });
        return .2126 * r + .7152 * g + .0722 * b;
      };
      const style = getComputedStyle(el);
      const fg = luminance(style.color), bg = luminance(style.backgroundColor);
      return (Math.max(fg,bg) + .05) / (Math.min(fg,bg) + .05);
    });
    expect(contrast, severity).toBeGreaterThanOrEqual(4.5);
  }
  const finding=dialog.getByRole("article").filter({hasText:"Confirm the supplier date"}).getByRole("button",{name:"Go to source E1"});
  await finding.focus();
  await expect(finding).toBeInViewport({ratio:0.95});
  await page.keyboard.press("Enter");
  await expect(doc).toBeFocused();
  await expect(doc).toBeInViewport({ratio:0.95});
  await expect(doc).toHaveAttribute("href","/memory/docs/pilot/view?versionId=pilot-v1#launch");
  await dialog.getByRole("article").getByRole("button",{name:"Go to source E2"}).press("Enter");
  const otherSection=dialog.getByRole("link",{name:/Pilot delivery/});
  await expect(otherSection).toBeFocused();
  await expect(otherSection).toHaveAttribute("href","/memory/docs/pilot/view?versionId=pilot-v1#delivery");
  const opportunity=dialog.getByText("Consider a second pilot",{exact:false});
  await opportunity.getByRole("button",{name:"Go to source E2"}).press("Enter");
  await expect(otherSection).toBeFocused();
  await opportunity.getByRole("button",{name:"Go to source W1"}).press("Enter");
  await expect(web).toBeFocused();
  const actionRef=dialog.getByRole("button",{name:"Go to source E3"}).last();
  await actionRef.focus();
  await expect(actionRef).toBeInViewport({ratio:0.95});
  await page.screenshot({path:info.outputPath("action-link.png"),animations:"disabled"});
  await page.keyboard.press("Enter");
  const source=dialog.getByRole("button",{name:/Supplier conversation/});
  await expect(source).toBeFocused();
  await expect(source).toBeInViewport({ratio:0.95});
  await expect(dialog.getByRole("button",{name:"Close Deep Research"})).not.toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Private forecast for Friday.")).toBeVisible();
  await page.screenshot({path:info.outputPath("source-preview.png"),animations:"disabled"});
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await dialog.getByRole("button",{name:/Confirm delivery/}).press("Enter");
  await expect(page.getByRole("alert")).toContainText(/can no longer verify access/);
  await expect(page.getByText(/Private forecast|Private withdrawal reason|pilot requires one final review/)).toHaveCount(0);
  await expect(page.getByRole("button",{name:/Download Report|Add to Memory|Go to source/})).toHaveCount(0);
  await expect(web).toHaveCount(0);
  await expect(page.getByText(/Comparable launches|Consider a second pilot/)).toHaveCount(0);
  await page.screenshot({path:info.outputPath("report-withdrawn.png"),animations:"disabled"});
  expect(await page.pageErrors()).toEqual([]);
});
