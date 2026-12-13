import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { emptyInbox, emptyResearchPage } from "./fixtures";
import { projectFixture } from "./project-overview.fixture";

test.afterEach(async ({page}) => { expect(await page.pageErrors()).toEqual([]); });

test("shared users switch from the project name, keep separate drafts, and retry a failed sign-out", async ({page}, info) => {
  const user = {id:"member", orgId:"team", globalRole:"member", workspaceRoleDefault:"manager", displayName:"Ari", email:"ari@example.test"};
  const projects = [
    {projectId:"alpha",name:"Cedar Checkout",organizationId:"team",role:"manager",current:true},
    {projectId:"beta",name:"Maple Portal",organizationId:"team",role:"dev",current:false},
  ];
  const switched: string[] = [];
  let logouts = 0, bootstraps = 0;
  let rejectSwitch!: () => void;
  const pendingSwitch = new Promise<void>(resolve => {rejectSwitch=resolve;});
  await page.addInitScript(() => {
    Object.assign(window, {orchestraShared:{connection:{name:"Team",origin:"https://team.example.test"},close:async() => {}}});
  });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1","localhost"].includes(url.hostname)) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/v1/")) return route.continue();
    const send = (data:unknown) => route.fulfill({json:{data,meta:null,error:null}});
    const fail = (message:string) => route.fulfill({status:503,json:{data:null,error:{code:"unavailable",message}}});
    if (path.endsWith("/auth/bootstrap")) {
      bootstraps++;
      return send({user,workspaces:projects});
    }
    if (path.endsWith("/auth/csrf")) return send({csrfToken:"fixture"});
    if (path.endsWith("/me/workspaces/switch")) {
      const {projectId} = route.request().postDataJSON();
      switched.push(projectId);
      if (switched.length === 2) {await pendingSwitch; return fail("Workspace unavailable. Try again.");}
      return send({user,workspace:{ ...projects.find(project => project.projectId === projectId), current:true }});
    }
    if (path.endsWith("/auth/logout")) {
      logouts++;
      if (logouts === 1) return fail("Private sign-out diagnostic");
      if (logouts === 2) return route.abort();
      return send({ok:true});
    }
    if (path.endsWith("/appearance-preference")) return send({theme:"light"});
    if (path.endsWith("/truth-inbox")) return send(emptyInbox);
    if (path.endsWith("/context")) return route.fulfill({json:emptyResearchPage});
    if (/\/(documents|connectors|readiness|threads|sessions|prewarm|research|saved|subscriptions)$/.test(path)) return send([]);
    return route.fulfill({status:404,json:{error:{code:"unexpected_route",message:path}}});
  });
  await page.goto("/chat");
  const chat = page.getByRole("textbox", {name:/Ask Socrates/});
  const choose = (name: string) => page.getByRole("link",{name:"Switch workspace, current workspace " + name});
  const socrates = page.getByRole("button",{name:"Socrates",exact:true});
  await chat.fill("Alpha plans");
  await choose("Cedar Checkout").press("Enter");
  await expect(page.getByRole("heading",{name:"Choose a workspace"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Log out"})).toBeVisible();
  await page.getByRole("button",{name:/Maple Portal/}).click();
  await expect(choose("Maple Portal")).toBeVisible();
  const picker = page.getByRole("combobox",{name:"Choose project"});
  await expect(picker).toBeEnabled();
  await picker.selectOption("alpha");
  await expect(picker).toBeDisabled();
  await expect(page.getByText("Opening workspace…")).toBeVisible();
  rejectSwitch();
  await expect(page.getByRole("alert")).toContainText("Workspace unavailable.");
  await expect(picker).toHaveValue("beta");
  await expect(picker).toBeEnabled();
  await socrates.click();
  await expect(chat).toHaveValue("");
  await chat.fill("Beta notes");
  await choose("Maple Portal").click();
  await page.getByRole("button",{name:/Cedar Checkout/}).click();
  await expect(choose("Cedar Checkout")).toBeVisible();
  await socrates.click();
  await expect(chat).toHaveValue("Alpha plans");
  await choose("Cedar Checkout").press("Enter");
  await page.getByRole("button",{name:"Log out"}).click();
  const retry = page.getByRole("button",{name:"Retry sign-out"});
  const locked = async () => {
    await expect(page.getByRole("alert")).toContainText("Sign-out was not confirmed.");
    await expect(page.getByRole("heading",{name:"Sign out of Orchestra"})).toBeVisible();
    await expect(page.getByText(/Cedar Checkout|Maple Portal|ari@example|Private sign-out diagnostic/)).toHaveCount(0);
    await expect(page.getByRole("heading",{name:"Choose a workspace"})).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Open beta"})).toHaveCount(0);
    await expect(page.getByLabel("New workspace name")).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Return to local"})).toBeVisible();
    await expect(picker).toHaveCount(0);
    await expect(retry).toBeFocused();
  };
  await locked();
  const loads = bootstraps;
  const drafts = () => page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    return sessionStorage.getItem("orchestra_chat_drafts_v1") ?? "";
  });
  expect(await drafts()).toContain("Alpha plans");
  expect(await drafts()).toContain("Beta notes");
  await page.reload();
  await locked();
  expect(bootstraps).toBe(loads);
  await page.screenshot({path:info.outputPath("shared-signout-retry.png"),animations:"disabled"});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const scan = await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  await retry.press("Enter");
  await expect.poll(() => logouts).toBe(2);
  await locked();
  expect(await drafts()).toContain("Beta notes");
  await retry.press("Enter");
  await expect(page.getByRole("button",{name:"Open beta"})).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify([sessionStorage,localStorage]))).not.toMatch(/Alpha plans|Beta notes/);
  expect(switched).toEqual(["beta","alpha","alpha"]);
  expect(logouts).toBe(3);
});

test("keyboard quotes stay ephemeral through edits and recoverable failure before a denied retry", async ({page}, info) => {
  await projectFixture(page,"dark",true);
  const rejected: Array<{question:string;questionSource:unknown}> = [];
  await page.route("**/socrates/messages/stream/v1", async route => {
    rejected.push(route.request().postDataJSON());
    return route.fulfill({status:rejected.length === 1 ? 503 : 409,
      json:{error:{code:rejected.length === 1 ? "transient" : "source_access_changed",message:"Check the source."}}});
  });
  await page.goto("/memory/docs/pilot/view?versionId=pilot-v1&anchor=launch");
  const passage = page.getByRole("article",{name:"Cited passage"});
  await expect(passage).toBeFocused();
  await page.keyboard.press("Tab");
  const trigger = page.getByRole("button",{name:/Quote passage/});
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  const field = page.getByRole("textbox",{name:"Text to quote"});
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field).toBeFocused();
  await page.keyboard.press("x");
  await expect(field).toHaveValue("The pilot launch date is 21 October 2026.");
  // Home can stop at the start of a wrapped line. Move to the beginning
  // of the entire passage before selecting the first nine characters.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
  await expect.poll(() => field.evaluate((element: HTMLTextAreaElement) =>
    [element.selectionStart, element.selectionEnd])).toEqual([0, 0]);
  for (let i=0;i<9;i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.getByText("9 of 2,000 characters selected")).toBeVisible();
  await page.screenshot({path:info.outputPath("keyboard-quote.png"), animations:"disabled"});
  const scan = await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  await expect(field).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button",{name:"Add to chat"})).toBeFocused();
  await page.keyboard.press("Enter");
  const question = page.getByPlaceholder("Ask Socrates anything about your project…");
  await expect(question).toHaveValue(/Quoted passage: "The pilot"/);
  await question.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await question.pressSequentially(" Please explain.");
  const submitted = await question.inputValue();
  const send = page.getByRole("button",{name:"Send message"});
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => rejected.length).toBe(1);
  await expect(question).toHaveValue(submitted);
  await expect(page.getByRole("button",{name:"Discard question"})).toBeVisible();
  const binding = {kind:"document",documentId:"pilot",versionId:"pilot-v1",parseRevision:1,title:"Pilot requirements",anchorId:"launch",quote:"The pilot"};
  expect(rejected[0].questionSource).toEqual(binding);
  const storage = () => page.evaluate(() => {
    dispatchEvent(new Event("blur"));
    return JSON.stringify([localStorage,sessionStorage,history.state]);
  });
  expect(await storage()).not.toMatch(/The pilot|Please explain|pilot-v1|Quoted passage/);
  await send.click();
  await expect(page.getByRole("button",{name:"Retry history"})).toBeVisible();
  await expect(question).toHaveCount(0);
  await expect(page.getByText(/The pilot|Please explain/)).toHaveCount(0);
  expect(rejected[1].questionSource).toEqual(binding);
  expect(await storage()).not.toMatch(/The pilot|Please explain|pilot-v1|Quoted passage/);
  await page.getByRole("button",{name:"Retry history"}).click();
  await expect(question).toHaveValue("");
});

test("a single local workspace can reach creation and exact id links focus only authorized records",async ({page},info) => {
  await projectFixture(page,"light",true);
  await page.route("**/projects/cedar/messages/m",route => route.fulfill({json:{data:{thread:{id:"t",subject:"Pilot terms"},message:{id:"m",bodyText:"Launch on Monday",senderLabel:"Ari"}}}}));
  await page.goto("/memory?message=m&thread=t");
  await expect(page.getByRole("heading",{name:"Pilot terms"})).toBeFocused();
  await expect(page.getByRole("article")).toContainText("Launch on Monday");
  await page.screenshot({path:info.outputPath("exact-message.png"), animations:"disabled"});
  await page.goto("/memory?message=m&thread=wrong");
  await expect(page.getByRole("heading",{name:/linked source is unavailable/})).toBeFocused();
  await expect(page.getByText("Launch on Monday")).toHaveCount(0);
  await page.getByRole("link",{name:/Switch workspace, current workspace Cedar Checkout/}).click();
  await expect(page.getByLabel("New workspace name")).toBeVisible();
  await expect(page.getByRole("button",{name:"Privacy and setup"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Log out"})).toHaveCount(0);
});

test("same-name workspaces identify the organization without speculative project requests", async ({page}, info) => {
  const user = { id: "user", orgId: "home", displayName: "Ari", globalRole: "member", workspaceRoleDefault: "manager",
    email: "a".repeat(70) + "@company.example.test" };
  const name = "Cedar Checkout " + "Roadmap".repeat(9);
  const workspaces = [
    { projectId: "home-review", organizationName: "Local committee", organizationId: "home", name, role: "client", current: false },
    { projectId: "other-review", organizationName: "Regional committee", organizationId: "other", name, role: "manager", current: false },
    { projectId: "development", organizationName: "Local committee", organizationId: "home", name: "Engineering", role: "dev", current: false },
  ];
  const projects: string[] = [];
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/v1/")) return route.continue();
    const send = (data: unknown) => route.fulfill({json:{data,meta:null,error:null}});
    if (path.endsWith("/auth/csrf")) return send({csrfToken:"fixture"});
    if (path.endsWith("/auth/bootstrap")) return send({user,workspaces});
    if (path.endsWith("/appearance-preference")) return send({theme:"light"});
    if (path.startsWith("/v1/projects/") || path.endsWith("/me/workspaces/switch")) projects.push(path);
    return route.fulfill({status:403,json:{error:{code:"unexpected_route",message:"Denied"}}});
  });
  await page.goto("/workspaces");
  for (const label of [/Local committee.*Client access/, /Regional committee.*Manager access/, /Engineering.*Dev access/]) {
    const card = page.getByRole("button", {name:label});
    await card.focus();
    await expect(card).toBeFocused();
    await card.hover();
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await expect(page.getByLabel("New workspace name")).toHaveAttribute("placeholder", "Enter a product or team name");
  await expect(page.getByLabel("New workspace name")).toHaveValue("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const workspaceHeader = page.locator("main header");
  await expect(workspaceHeader.getByText("Workspace access", {exact:true})).toBeVisible();
  await expect(workspaceHeader.locator(".socrates-ring:visible")).toHaveCount(1);
  await page.screenshot({path:info.outputPath("organization-chooser.png"),fullPage:true,animations:"disabled"});
  if (page.viewportSize()?.width === 390) {
    await page.setViewportSize({width:320,height:568});
    await expect(workspaceHeader.locator(".socrates-ring:visible")).toHaveCount(0);
    const logout = workspaceHeader.getByRole("button", {name:"Log out"});
    await logout.focus();
    await expect(logout).toBeFocused();
    await expect(logout).toBeInViewport({ratio:1});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath("organization-chooser-reflow.png"),fullPage:true,animations:"disabled"});
  }
  const scan = await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  expect(projects).toEqual([]);
});
