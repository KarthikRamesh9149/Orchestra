import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { projectFixture } from "./project-overview.fixture";

test.afterEach(async ({page}) => {expect(await page.pageErrors()).toEqual([]);});

async function checkLayout(page: Page) {
  const overflow = await page.evaluate(() => [...document.querySelectorAll("html, main, section, article, .desk-scroll")]
    .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
  expect(overflow).toEqual([]);
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations).toEqual([]);
}

test("first project opens the upload picker, prepares an editable question and returns to the exact passage", async ({page}, info) => {
  const profile = await projectFixture(page, "light", false, true);
  await page.goto("/onboarding");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", {name:"Continue locally"}).click();
  await page.getByLabel("New workspace name").fill("Cedar Checkout");
  await page.getByRole("button", {name:"Create workspace", exact:true}).click();
  const choose = page.getByRole("button", {name:"Choose File", exact:true});
  await expect(choose).toBeFocused();
  await expect(page.getByRole("heading", {name:"Add your first document"})).toBeVisible();
  expect(profile.workspaces).toBe(1);
  // This utility creates the same public synthetic PDF used for packaged smoke.
  // The test double serves a parsed response. Neither a parser nor a model is invoked.
  const fixtures = "../../../scripts/desktop/pdf-fixtures.mjs";
  const {createDesktopSmokePdf} = await import(fixtures);
  await page.locator('input[type=file]').first().setInputFiles({
    name: "Pilot requirements.pdf", mimeType:"application/pdf", buffer: Buffer.from(await createDesktopSmokePdf()),
  });
  await page.getByRole("button", {name:"Upload", exact:true}).press("Enter");
  const open = page.getByRole("link", {name: "Open document", exact: true});
  await expect(open).toBeVisible();
  await expect(open).toBeFocused();
  await expect(open).toBeInViewport({ratio:0.98});
  expect(profile.uploads).toBe(1);
  await page.keyboard.press("Enter");
  await expect(page.getByText("The pilot launch date is 21 October 2026.")).toBeVisible();
  await page.getByRole("button",{name:"Ask Socrates",exact:true}).click();
  const draft = page.getByPlaceholder("Ask Socrates anything about your project…");
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue(/Pilot requirements.*Cite/);
  await expect(page.getByRole("button", {name:"Docs", exact:true})).toHaveAttribute("aria-pressed", "true");
  expect(page.url()).not.toContain("Pilot");
  expect(profile.messages).toEqual([]);
  await page.screenshot({path:info.outputPath("ask.png"),animations:"disabled"});
  await draft.fill("When is the pilot launch date?");
  await draft.press("Enter");
  await expect(page.getByText("The pilot launches on 21 October 2026.").first()).toBeVisible();
  expect(profile.messages).toEqual(["When is the pilot launch date?"]);
  await expect(draft).toBeFocused();
  await expect(draft).toBeInViewport({ratio:0.98});
  expect(profile.sourceScopes).toEqual([["documents", "live_doc"]]);
  await page.locator('a[href^="/memory/docs/pilot/view"]').first().click();
  await expect(page.getByText("Viewing the cited revision.")).toBeVisible();
  await expect(page.locator("article#launch")).toContainText("21 October 2026");
  await expect(page.locator("article#launch")).toBeFocused();
  expect(profile.sourceReads.at(-1)).toBe("?versionId=pilot-v1&anchorId=launch");
  await expect(page.getByText("Download original")).toHaveCount(0);
  await checkLayout(page);
  const passage = page.locator('[data-passage="launch"]');
  const reads = profile.sourceReads.length;
  await passage.evaluate(el => window.getSelection()!.selectAllChildren(el));
  await passage.dispatchEvent("mouseup");
  await page.getByRole("button", {name:"Add to chat",exact:true}).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(draft).toHaveValue(/Quoted passage: "The pilot launch date is 21 October 2026\."/);
  expect(profile.sourceReads.slice(reads)).toEqual(["?versionId=pilot-v1&anchorId=launch"]);
  expect(profile.messages).toEqual(["When is the pilot launch date?"]);
  expect(await page.evaluate(() => JSON.stringify([localStorage,sessionStorage,history.state]))).not.toContain("Quoted passage");
});

test("project overview distinguishes draft and approval, stale coverage, real zeros and withdrawn access", async ({page}, info) => {
  const profile = await projectFixture(page, "dark", true);
  await page.goto("/dashboard");
  const proposal = page.getByRole("link", {name:/Require address validation/});
  await expect(page.getByRole("group",{name:"Workspace context"}).getByText("Cedar Checkout", {exact:true})).toBeVisible();
  await expect(proposal).toHaveAttribute("href", "/truth-inbox/proposal%3Aproposal-3");
  await expect(proposal).toBeInViewport();
  await expect(page.getByRole("link", {name:/Draft.*Revise the pilot timetable/})).toHaveAttribute("href", "/memory?section=release.scope&revision=edit-draft");
  await expect(page.getByRole("link", {name:/Accepted.*Keep guest checkout/})).toContainText("Ari Kim");
  await expect(page.getByText("Sync incomplete", {exact:true})).toBeVisible();
  await expect(page.getByRole("region",{name:"Source coverage"}).getByText("cedar/checkout", {exact:true})).toBeVisible();
  await expect(page.getByRole("link", {name:"15 commits in the last 7 days",exact:true})).toBeVisible();
  await expect(page.getByText("Drive files", {exact:true})).toHaveCount(0);
  await expect(page.getByRole("link",{name:"0 Slack messages today",exact:true})).toBeVisible();
  await expect(page.getByRole("link",{name:"2 active members of 3",exact:true})).toBeVisible();
  await expect(page.getByText("No channel connected")).toHaveCount(0);
  await checkLayout(page);
  await page.screenshot({path:info.outputPath("overview-populated.png"),animations:"disabled"});
  profile.refreshStatus = 403;
  await page.getByRole("button", {name:/Refresh.*Updated/}).click();
  await expect(page.getByRole("alert")).toContainText("Dashboard access has changed.");
  await expect(page.getByText("Revise the pilot timetable")).toHaveCount(0);
  await expect(page.getByText("Fin Reyes", {exact:false})).toHaveCount(0);
  await checkLayout(page);
  await page.screenshot({path:info.outputPath("overview-withdrawn.png"),animations:"disabled"});
  profile.refreshStatus = 200;
  await page.getByRole("button", {name:"Retry", exact:true}).click();
  await page.getByRole("link", {name:"Integrations", exact:true}).click();
  await expect(page.getByRole("region", {name:"Local integrations"})).toBeFocused();
  await expect(page.getByRole("region", {name:"Local integrations"})).toBeInViewport();
});

test("an incomplete read never looks like an empty dashboard, and disconnected history never looks live", async ({page}, info) => {
  const profile = await projectFixture(page, "light", false);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/mission-control?*", async route => {
    await pending;
    return route.fallback();
  });
  await page.goto("/dashboard");
  await expect(page.getByRole("status")).toHaveText("Checking project access and loading changes…");
  await expect(page.getByText("No recent review items.")).toHaveCount(0);
  await page.screenshot({path:info.outputPath("overview-loading.png"),animations:"disabled"});
  release();
  await expect(page.getByText("No recent review items.")).toBeVisible();
  await expect(page.getByRole("link",{name:"Add documents", exact:true})).toBeVisible();
  await expect(page.getByRole("link",{name:"1 active member of 1", exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath("overview-empty.png"),animations:"disabled"});
  profile.dashboard.featureStates.github = "retained";
  profile.dashboard.githubPreview.state = "retained";
  profile.dashboard.githubPreview.repositoryLabel = "previous/repository";
  profile.dashboard.githubPreview.repositoryCount = 1;
  for (const stat of profile.dashboard.stats) if (stat.source === "github") {
    stat.state = "unavailable";
    stat.value = 42;
  }
  await page.getByRole("button", {name:/Refresh.*Updated/}).click();
  await expect(page.getByText("Disconnected · Saved history only", {exact:true})).toBeVisible();
  await expect(page.getByText("previous/repository")).toHaveCount(0);
  await expect(page.getByText("Open PRs")).toHaveCount(0);
  await page.screenshot({path:info.outputPath("overview-retained.png"),animations:"disabled"});
  await checkLayout(page);
});

test("an anchored reader preserves source version and parse revision across windows and rejects mixed quotations", async ({page}, info) => {
  await projectFixture(page, "dark", true);
  const reads: string[] = [];
  let revision = 4;
  await page.route("**/documents/long/view?*", async route => {
    const url = new URL(route.request().url());
    reads.push(url.search);
    const pageNumber = Number(url.searchParams.get("page") ?? "1");
    const sections = pageNumber === 1 ? [
      {sectionId:"s-one", anchorId:"first", text:"First passage of evidence.",pageNumber:1},
      {sectionId:"s-two", anchorId:"second", text:"Additional evidence from a different section.",pageNumber:2},
    ] : [{sectionId:"s-three",anchorId:"third",text:"Restricted detail from a later section.",pageNumber:3}];
    return route.fulfill({json:{data:{
      document:{id:"long",projectId:"cedar",title:"Historical source"},
      version:{id:"earlier",mimeType:"application/pdf",parseRevision:revision,status:"ready"},
      selected:url.searchParams.has("anchorId") ? {
        sectionId:"s-two",anchorId:"second",documentId:"long",documentVersionId:"earlier",
      } : null,
      sections,meta:{page:pageNumber,pageSize:2,totalCount:3,totalPages:2,hasMore:pageNumber===1},
    },meta:null,error:null}});
  });
  await page.goto("/memory/docs/long/view?versionId=earlier&anchor=second");
  await expect(page.getByRole("article",{name:"Cited passage"})).toBeFocused();
  await page.getByRole("button",{name:"Paged extracted text"}).press("Enter");
  await expect(page.getByRole("region",{name:"Cited passage"})).toBeFocused();
  if (info.project.name === "mobile-390") {
    const target = page.locator('[data-passage="second"]');
    expect(await target.evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(220);
  }
  await page.screenshot({path:info.outputPath("pinned-passage.png"),animations:"disabled"});
  const first = page.locator('[data-passage="first"]');
  const second = page.locator('[data-passage="second"]');
  await first.evaluate((el) => {
    const selection = window.getSelection()!;
    const end = document.querySelector('[data-passage="second"]')!;
    selection.setBaseAndExtent(el.firstChild!, 2, end.firstChild!, 8);
  });
  await second.dispatchEvent("mouseup");
  await expect(page.getByRole("status")).toHaveText("Select text within one passage to add it to chat.");
  await expect(page.getByRole("button",{name:"Add to chat"})).toHaveCount(0);
  await expect(second).toBeVisible();
  expect(reads).toEqual(["?versionId=earlier&anchorId=second"]);
  await page.getByRole("button",{name:"Next sections"}).click();
  await expect(page.getByText("Sections 3–3 of 3")).toBeFocused();
  await expect(page.getByText("Restricted detail from a later section.")).toBeVisible();
  expect(reads.at(-1)).toBe("?versionId=earlier&page=2&pageSize=2");
  await page.getByRole("button",{name:"Return to cited passage"}).press("Enter");
  await expect(page.getByRole("region",{name:"Cited passage"})).toBeFocused();
  expect(reads.at(-1)).toBe("?versionId=earlier&anchorId=second");
  revision++;
  await page.getByRole("button",{name:"Next sections"}).click();
  await expect(page.getByRole("alert")).toHaveText("The requested source or revision could not be verified.");
  await expect(page.getByText("Restricted detail from a later section.")).toHaveCount(0);
  await expect(page.getByText("Viewing the cited revision.")).toHaveCount(0);
});
