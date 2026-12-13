import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { projectFixture } from "./project-overview.fixture";

test.afterEach(async ({page}) => { expect(await page.pageErrors()).toEqual([]); });

for (const theme of ["light", "dark"] as const) {
  test(`workspace names have a visible label, placeholder and boundary in ${theme} mode`, async ({ page }) => {
    // Bootstrap the same desktop bridge as the other workspace journeys.
    // Read only the synthetic list supplied by this page's route.
    await page.addInitScript(mode => {
      localStorage.setItem("orchestra-theme", mode);
      const user = { id: "owner", orgId: "local", displayName: "Ari Kim", globalRole: "owner", workspaceRoleDefault: "manager" };
      const success = async () => ({ ok: true, data: [] });
      Object.assign(window, { orchestra: {
        status: async () => ({ state: "ready" }),
        bootstrap: async () => {
          const { data: workspaces } = await (await fetch("/v1/me/workspaces")).json();
          return { ok: true, data: { user, workspaces, onboarded: false } };
        },
        completeOnboarding: success, shared: { list: success },
      } });
    }, theme);
    const projects = ["Cedar", "Maple", "Birch"].map((name, index) =>
      ({ name, projectId: name.toLowerCase(), organizationId: "local", role: "manager", current: index === 0 }));
    let workspaces: typeof projects = [];
    await page.route("**/*", route => {
      const { hostname, pathname } = new URL(route.request().url());
      if (!["localhost", "127.0.0.1"].includes(hostname)) return route.abort();
      if (!pathname.startsWith("/v1/")) return route.continue();
      const send = (data: unknown) => route.fulfill({ json: { data, meta: null, error: null } });
      if (pathname === "/v1/me/workspaces") return send(workspaces);
      if (pathname.endsWith("/appearance-preference")) return send({ theme });
      return route.fulfill({ status: 404, json: { error: { code: "unexpected_route", message: pathname } } });
    });
    for (const rows of [[], projects]) {
      workspaces = rows;
      await page.goto("/workspaces");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const name = page.getByRole("textbox", { name: "New workspace name" });
      await expect(name).toBeEnabled();
      await expect(page.getByRole("button", { name: /Project workspace/ })).toHaveCount(rows.length);
      await expect(name).toHaveAttribute("placeholder", /\S/);
      const contrast = await name.evaluate(field => {
        const luminance = (color: string) => {
          // Opaque sRGB tokens keep the measured colors independent of the layer below.
          if (!color.startsWith("rgb(")) throw new Error("Expected an opaque color, got " + color);
          const [r, g, b] = color.match(/[\d.]+/g)!.map(byte => {
            const value = Number(byte) / 255;
            return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
          });
          return .2126 * r + .7152 * g + .0722 * b;
        };
        const ratio = (a: number, b: number) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        const input = getComputedStyle(field);
        const placeholder = getComputedStyle(field, "::placeholder");
        if (Number(placeholder.opacity) !== 1 || Number(input.opacity) !== 1) throw new Error("Workspace name is faded");
        const inside = luminance(input.backgroundColor);
        const outside = luminance(getComputedStyle(field.closest("form")!).backgroundColor);
        const edge = luminance(input.borderTopColor);
        return {
          text: ratio(luminance(placeholder.color), inside),
          border: parseFloat(input.borderTopWidth) ? Math.min(ratio(edge, inside), ratio(edge, outside)) : 0,
        };
      });
      expect(contrast.text).toBeGreaterThanOrEqual(4.5);
      expect(contrast.border).toBeGreaterThanOrEqual(3);
      const label = page.locator("label").filter({ hasText: "New workspace name" });
      await label.click();
      await expect(name).toBeFocused();
      await name.fill("Pine");
      await expect(label).toBeVisible();
      await expect(name).toHaveAccessibleDescription(/at least two characters/);
    }
  });
}

test("a confirmed workspace can be reopened without creating a duplicate", async ({page}, info) => {
  const profile = await projectFixture(page, "light", false, true);
  let reads = 0;
  const opened: string[] = [];
  await page.route("**/v1/me/workspaces/switch", async route => {
    opened.push(route.request().postDataJSON().projectId);
    return route.fallback();
  });
  await page.route("**/v1/me/workspaces", route => {
    if (++reads === 1) return route.fulfill({status:503, json:{error:{code:"unavailable", message:"Try later."}}});
    return route.fallback();
  });
  await page.goto("/workspaces");
  const name = page.getByLabel("New workspace name");
  await name.fill("Cedar Checkout");
  await name.press("Enter");
  await expect(page.getByRole("alert")).toContainText(/Cedar Checkout.*created/);
  await expect(name).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Choose File",exact:true})).toHaveCount(0);
  const retry = page.getByRole("button",{name:"Retry opening"});
  await expect(retry).toBeEnabled();
  await expect(retry).toBeFocused();
  await page.screenshot({path:info.outputPath("workspace-recovery.png"), animations:"disabled"});
  expect((await new AxeBuilder({page}).include("main").withTags(["wcag2a","wcag2aa","wcag21aa","wcag22aa"]).analyze()).violations).toEqual([]);
  await retry.press("Enter");
  await expect(page.getByRole("button",{name:"Choose File", exact:true})).toBeFocused();
  expect(profile.workspaces).toBe(1);
  expect(opened).toEqual(["cedar","cedar"]);
  expect(reads).toBe(2);
});

test("a project link keeps its exact revision and anchor and never resolves under another workspace", async ({page}) => {
  const profile = await projectFixture(page, "light", true);
  const link = "/projects/cedar/docs/pilot/view?versionId=pilot-v1#launch";
  await page.goto(link);
  await expect(page.getByRole("article",{name:"Cited passage"})).toBeFocused();
  expect(profile.sourceReads).toEqual(["?versionId=pilot-v1&anchorId=launch"]);
  expect(page.url().endsWith(link)).toBe(true);
  await page.goto(link.replace("/cedar/", "/maple/"));
  await expect(page.getByRole("alert")).toContainText("another workspace");
  await expect(page.getByRole("link",{name:"Choose a workspace"})).toBeVisible();
  await expect(page.getByText("The pilot launch date is 21 October 2026.")).toHaveCount(0);
  await page.goto(link.replace("pilot/view", "pilot%2Fother/view"));
  await expect(page.getByRole("alert")).toContainText("invalid revision or passage");
  expect(profile.sourceReads).toHaveLength(1);
});

test("cookie web hides project details during an unconfirmed logout, including after a reload", async ({page}, info) => {
  const user = {id:"member",orgId:"team",globalRole:"member",workspaceRoleDefault:"manager",displayName:"Ari",email:"ari@example.test"};
  const workspaces = [{projectId:"cedar",name:"Private workspace",organizationId:"team",role:"manager",current:true}];
  let attempts = 0;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1","localhost"].includes(url.hostname)) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/v1/")) return route.continue();
    const send = (data:unknown) => route.fulfill({json:{data,meta:null,error:null}});
    if (path.endsWith("/auth/bootstrap")) return send({user,workspaces});
    if (path.endsWith("/auth/csrf")) return send({csrfToken:"fixture"});
    if (path.endsWith("/auth/logout")) {
      attempts++;
      if (attempts === 1) return route.fulfill({status:503,json:{error:{code:"unavailable",message:"Private server detail."}}});
      if (attempts === 2) return route.abort();
      return send({ok:true});
    }
    if (path.endsWith("/appearance-preference")) return send({theme:"light"});
    return route.fulfill({status:404,json:{error:{code:"unexpected_route",message:path}}});
  });
  await page.goto("/workspaces");
  await expect(page.getByLabel("New workspace name")).toBeVisible();
  await page.getByRole("button",{name:"Log out"}).press("Enter");
  const locked = async () => {
    await expect(page.getByRole("alert")).toContainText("Sign-out was not confirmed.");
    await expect(page.getByText(/Private workspace|ari@example.test|Private server detail/)).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Open beta"})).toHaveCount(0);
  };
  await locked();
  await page.reload();
  await locked();
  await page.screenshot({path:info.outputPath("cookie-retry.png"),animations:"disabled"});
  const retry = page.getByRole("button",{name:"Retry sign-out"});
  await retry.press("Enter");
  await expect.poll(() => attempts).toBe(2);
  await locked();
  await retry.press("Enter");
  await expect(page.getByRole("button",{name:"Open beta"})).toBeVisible();
  expect(attempts).toBe(3);
  expect(await page.evaluate(() => sessionStorage.getItem("orchestra.logoutPending"))).toBeNull();
});
