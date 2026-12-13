import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { projectFixture } from "./project-overview.fixture";

test.afterEach(async ({page}) => { expect(await page.pageErrors()).toEqual([]); });

test("an over-limit question survives a reload and a project denial then erases it", async ({page}, info) => {
  const state = await projectFixture(page, "light", true);
  await page.goto("/chat");
  const input = page.getByRole("textbox", {name:/Ask Socrates/});
  const draft = "a".repeat(7999) + "yz";
  await input.fill(draft);
  await expect(input).toHaveValue(draft);
  await expect(input).toHaveAccessibleDescription(/8,001 characters.*8,000/);
  await expect(page.getByRole("button", {name:"Send message"})).toBeDisabled();
  await input.press("Enter");
  await page.screenshot({path:info.outputPath("question-limit.png"),animations:"disabled"});
  await page.reload();
  await expect(input).toHaveValue(draft);
  await input.fill("Private pending question");
  await expect(page.getByRole("button", {name:"Send message"})).toBeEnabled();
  await page.route("**/socrates/sessions/restricted/messages", route => route.fulfill({
    status:403, json:{data:null,error:{code:"project_access_denied",message:"Project access denied."}},
  }));
  await page.goto("/chat/restricted");
  await expect(page.getByRole("button", {name:"Retry history"})).toBeVisible();
  await expect(input).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify([localStorage,sessionStorage]))).not.toContain("Private pending question");
  await page.goto("/chat");
  await expect(input).toHaveValue("");
  expect(state.messages).toEqual([]);
});

test("the rail reaches every loaded chat and stays keyboard accessible at high zoom", async ({page}, info) => {
  await projectFixture(page, "light", true);
  const narrow = info.project.name === "mobile-390";
  if (narrow) await page.setViewportSize({width:320,height:256});
  const sessions = Array.from({length:30}, (_, i) => ({
    id:"chat-" + (i+1), projectId:"cedar", pageContext:"dashboard_project", title:"Conversation " + (i+1),
    preview:"", messageCount:2, createdAt:"2026-08-19T01:00:00.000Z", updatedAt:"2026-08-19T01:00:01.000Z",
  }));
  await page.route("**/socrates/sessions?limit=30", route => route.fulfill({json:{data:sessions}}));
  await page.goto("/chat");
  const rail = page.getByRole("navigation",{name:"Primary navigation"});
  if (narrow) {
    const open = rail.getByRole("button",{name:"Conversation history"});
    await expect(open).toBeAttached();
    await rail.getByRole("button",{name:"Truth Inbox"}).focus();
    for (const name of ["Socrates","Project Memory","Decision log","Dashboard","Delivery","Settings","New chat","Conversation history"]) {
      await page.keyboard.press("Tab");
      const button = rail.getByRole("button",{name,exact:true});
      await expect(button).toBeFocused();
      await expect(button).toBeInViewport({ratio:0.8});
    }
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog",{name:"Conversation history"})).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(rail.getByRole("button",{name:/Theme:/})).toBeInViewport({ratio:0.8});
    await page.keyboard.press("Tab");
    await expect(rail.getByRole("button",{name:"Profile"})).toBeFocused();
    await expect(rail.getByRole("button",{name:"Profile"})).toBeInViewport({ratio:0.8});
    await page.screenshot({path:info.outputPath("short-rail.png"),animations:"disabled"});
    await open.press("Enter");
  }
  const last = page.getByRole("link",{name:"Conversation 30",exact:true});
  await last.focus();
  await expect(last).toBeInViewport({ratio:0.8});
  await page.screenshot({path:info.outputPath("last-conversation.png"),animations:"disabled"});
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/chat\/chat-30$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const mode of ["multiline","quoted"] as const) {
  test(`short windows keep a ${mode} prompt, Send and chat history reachable`, async ({page}, info) => {
    const state = await projectFixture(page, mode === "quoted" ? "dark" : "light", true);
    const documentLoads: string[] = [];
    page.on("request", request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentLoads.push(request.url());
    });
    const width = info.project.name === "mobile-390" ? 320 : info.project.use.viewport!.width;
    await page.setViewportSize({width,height:256});
    const input = page.getByRole("textbox",{name:/Ask Socrates/});
    const send = page.getByRole("button",{name:"Send message"});
    if (mode === "quoted") {
      await page.goto("/memory/docs/pilot/view?versionId=pilot-v1&anchor=launch");
      await page.getByRole("button",{name:/Quote passage/}).press("Enter");
      await page.getByRole("button",{name:"Add to chat"}).press("Enter");
      await expect(input).toHaveValue(/Quoted passage: "The pilot launch date is 21 October 2026."/);
      await expect(input).toBeFocused();
    } else {
      await page.goto("/chat");
      await input.fill(Array.from({length:12},(_,i)=>"Question line "+(i+1)).join("\n"));
    }
    await expect(send).toBeEnabled();
    const draft = await input.inputValue();
    await expect(page.getByRole("group",{name:"Workspace context"})).toBeInViewport({ratio:0.98,timeout:2500});
    await page.screenshot({path:info.outputPath(mode+"-initial.png"),animations:"disabled"});
    await expect(input).toBeInViewport({ratio:0.98,timeout:3000});
    await expect(send).toBeInViewport({ratio:0.98,timeout:3000});
    if (mode === "quoted") {
      await page.keyboard.press("Shift+Tab");
      const discard = page.getByRole("button",{name:"Discard question"});
      await expect(discard).toBeFocused();
      await expect(discard).toBeInViewport({ratio:0.98});
      await page.keyboard.press("Tab");
    }
    await expect(input).toBeFocused();
    for (let i=0;i<9 && !await send.evaluate(el=>el===document.activeElement);i++) {
      await page.keyboard.press("Tab");
      await expect(page.locator(":focus")).toBeInViewport({ratio:0.98});
    }
    await expect(send).toBeFocused();
    await page.screenshot({path:info.outputPath(mode+"-ready.png"),animations:"disabled"});
    await page.keyboard.press("Enter");
    const answer = page.getByText("The pilot launches on 21 October 2026.",{exact:false}).first();
    await expect(answer).toBeVisible();
    await expect(input).toBeFocused();
    const conversation = page.getByRole("region",{name:"Conversation and question"});
    await conversation.focus();
    await page.keyboard.press("Home");
    await expect.poll(()=>conversation.evaluate(el=>el.scrollTop)).toBe(0);
    // The plain answer can be replaced with formatted text after Home.
    // Verify both focus and the exact position once its citation is ready.
    await expect(conversation.locator('a[href^="/memory/docs/pilot/view"]').first()).toBeVisible();
    await expect(conversation).toBeFocused();
    expect(await conversation.evaluate(el=>el.scrollTop)).toBe(0);
    const source = conversation.locator('a[href^="/memory/docs/pilot/view"]').first();
    const settledPosition = () => conversation.evaluate(async node => {
      let position = node.scrollTop, still = 0;
      for (let i = 0; i < 60; i++) {
        await new Promise<void>(done => requestAnimationFrame(() => done()));
        if (node.scrollTop === position) still++;
        else { still = 0; position = node.scrollTop; }
        if (still >= 4) return position;
      }
      throw new Error("Conversation did not settle");
    });
    const withinPane = async () => {
      const [pane, text, link] = await Promise.all([conversation.boundingBox(), answer.boundingBox(), source.boundingBox()]);
      if (!pane || !text || !link) return false;
      return [text,link].every(rect => rect.y >= Math.max(pane.y, 0) &&
        rect.y + rect.height <= Math.min(256, pane.y + pane.height) &&
        rect.x >= Math.max(pane.x, 0) && rect.x + rect.width <= Math.min(width, pane.x + pane.width));
    };
    let position = await settledPosition();
    for (let i=0; i<8 && !await withinPane(); i++) {
      await page.keyboard.press("PageDown");
      const next = await settledPosition();
      expect(next).toBeGreaterThan(position);
      position = next;
    }
    await expect(answer).toBeInViewport({ratio:0.98});
    await expect(source).toBeInViewport({ratio:0.98});
    expect(await withinPane()).toBe(true);
    expect(state.messages).toEqual([draft.trim()]);
    await page.screenshot({path:info.outputPath(mode+"-answer.png"),animations:"disabled"});
    expect(await settledPosition()).toBe(position);
    expect(await withinPane()).toBe(true);
    await expect(conversation).toBeFocused();
    await input.focus();
    await expect(input).toBeInViewport({ratio:0.98});
    await expect(send).toBeInViewport({ratio:0.98});
    expect(documentLoads, "The page must not reload while editing or reading").toHaveLength(1);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  });
}

test("client members can retry an unconfirmed shared sign-out", async ({page}, info) => {
  let attempts = 0;
  const user = {id:"client",orgId:"team",globalRole:"member",workspaceRoleDefault:"client",displayName:"Robin",email:"robin@example.test"};
  const workspaces = [{projectId:"cedar",name:"Cedar Checkout",organizationId:"team",role:"client",current:true}];
  await page.addInitScript(() => {
    Object.assign(window, {orchestraShared:{connection:{name:"Team",origin:"https://team.example.test"},close:async () => {}}});
  });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1","localhost"].includes(url.hostname)) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/v1/")) return route.continue();
    const send = (data:unknown) => route.fulfill({json:{data,meta:null,error:null}});
    if (path.endsWith("/auth/bootstrap")) return send({user,workspaces});
    if (path.endsWith("/auth/csrf")) return send({csrfToken:"fixture"});
    if (path.endsWith("/auth/logout")) {
      attempts++;
      return attempts === 1 ? route.fulfill({status:503,json:{error:{code:"unavailable",message:"Unable to reach the server."}}}) : send({ok:true});
    }
    return route.fulfill({status:404,json:{error:{code:"unexpected_route",message:path}}});
  });
  await page.goto("/chat");
  await expect(page).toHaveURL(/\/client-workspace$/);
  await page.getByRole("button",{name:"Log out"}).press("Enter");
  await expect(page.getByRole("alert")).toContainText("Sign-out was not confirmed.");
  await expect(page.getByText(/Robin|Cedar Checkout|robin@example|Unable to reach the server/)).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Choose another workspace"})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Return to local"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Retry sign-out"})).toBeFocused();
  await expect(page.getByRole("button",{name:"Open beta"})).toHaveCount(0);
  await page.screenshot({path:info.outputPath("client-retry.png"),animations:"disabled"});
  const scan = await new AxeBuilder({page}).include("main").withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  await page.getByRole("button",{name:"Retry sign-out"}).press("Enter");
  await expect(page.getByRole("button",{name:"Open beta"})).toBeVisible();
  expect(attempts).toBe(2);
});

test("the twentieth missing test opens its exact Truth Inbox finding", async ({page}, info) => {
  await projectFixture(page, "light", true);
  const generatedAt = "2026-10-21T02:00:00.000Z";
  const missingTests = Array.from({length:20}, (_, i) => ({
    id:"fde:test-" + (i+1), label:"Verification gap " + (i+1), detail:"Check coverage", status:"high",
    occurredAt:generatedAt, openTarget:{targetType:"fde_finding",targetRef:{findingId:"test-" + (i+1)}},
  }));
  await page.route("**/projects/cedar/delivery", route => route.fulfill({json:{data:{
    projectId:"cedar", generatedAt, cached:false, weeklyBrief:null, recentAgentRuns:[],
    contextHealth:{state:"attention",components:[],limitations:[],generatedAt},
    releaseTruth:{readiness:"needs_attention",summary:"Review missing tests",assessmentScope:"Pilot",
      acceptedChanges:[],implementationEvidence:[],unresolvedDecisions:[],missingTests,unsafeAreas:[],
      staleAgentContext:[],deploymentEvidence:[],blockers:[],limitations:[],generatedAt},
  }}}));
  await page.goto("/delivery");
  const group = page.locator("details").filter({has:page.locator("summary",{hasText:"Missing tests"})});
  await group.locator("summary").press("Enter");
  await expect(group.getByRole("link",{name:/^Open Verification gap \d+$/})).toHaveCount(20);
  for (let index=1; index<=20; index++) {
    await page.keyboard.press("Tab");
    const link = group.getByRole("link",{name:"Open Verification gap "+index, exact:true});
    await expect(link).toBeFocused();
    await expect(link).toHaveAttribute("href","/truth-inbox/fde%3Atest-"+index);
  }
  const last = group.getByRole("link",{name:"Open Verification gap 20",exact:true});
  await expect(last).toHaveAttribute("href","/truth-inbox/fde%3Atest-20");
  await last.focus();
  await page.screenshot({path:info.outputPath("last-release-finding.png"),animations:"disabled"});
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/truth-inbox\/fde%3Atest-20$/);
});

test("the decision source menu keeps focus visible across a long list, selection and dismissal", async ({page}) => {
  await projectFixture(page, "light", true);
  await page.route("**/projects/cedar/timeline*", route => {
    const sources = ["clickup","document","calendar","github","google_drive","granola","microsoft_teams",
      "notion","slack","zoho_cliq","zoho_crm","zoho_mail"];
    const items = sources.map((source, i) => ({
      id: source + ":event-" + i, title:"Test event " + i, description:"Product requirements",
      source, sourceRef:"ref-" + i, author:{name:"Team",initials:"T",color:"#2A9D8F"},
      timestamp:"2026-08-20T00:00:00.000Z", tier:"milestone", type:"change", status:"approved",
    }));
    return route.fulfill({json:{data:{items},error:null,meta:null}});
  });
  await page.goto("/timeline");
  await expect(page.getByText("Test event 0", {exact:true}).first()).toBeVisible();
  const all = page.getByRole("button",{name:"All Sources",exact:true});
  const menu = page.getByRole("menu",{name:"Timeline source filter"});
  await all.press("Enter");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(13);
  await page.keyboard.press("End");
  const last = menu.getByRole("menuitemradio").last();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ratio:0.97});
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitemradio").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(all).toBeFocused();
  await expect(menu).toHaveCount(0);
  await all.click();
  await expect(menu).toBeVisible();
  await all.click();
  await expect(menu).toHaveCount(0);
  await all.press("ArrowDown");
  await page.keyboard.press("s");
  await expect(menu.getByRole("menuitemradio",{name:"Slack"})).toBeFocused();
  await page.keyboard.press("Enter");
  const slack = page.getByRole("button",{name:"Slack",exact:true});
  await expect(slack).toBeFocused();
  await expect(page).toHaveURL(/source=slack/);
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("menuitemradio",{name:"Slack"})).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(slack).not.toBeFocused();
  expect(await page.evaluate(()=>document.activeElement !== document.body)).toBe(true);
});
