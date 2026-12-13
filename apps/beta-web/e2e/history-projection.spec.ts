import { test,expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { projectFixture } from "./project-overview.fixture";
const id = "22222222-2222-4222-8222-222222222222";
const updatedAt = "2026-10-20T00:00:00.000Z";
const placeholder = "This message is unavailable because its sources or permissions changed or could not be verified. Ask again to check current evidence.";
test("an old response is never inserted during a pending read, withheld history, failed reload and allowed retry",async ({page},info)=>{
  await projectFixture(page,"dark",true);
  await page.addInitScript(({id,updatedAt})=>{
    if (!localStorage.getItem("orchestra_chat_continuity_v1")) localStorage.setItem("orchestra_chat_continuity_v1",JSON.stringify({
      version:0, state: {identityKey:"owner:local",projectId:"cedar",activeId:id,lastActiveByProject:{cedar:id},conversations:[
        {id,title:"blocked legacy title",preview:"blocked legacy preview",messages:[{role:"assistant",id:"assistant",timestamp:updatedAt,content:"blocked legacy answer"}]},
      ]},
    }));
    const observer = new MutationObserver((changes)=>{
      for (const change of changes) {
        for (const node of [...change.addedNodes, change.target]) {
          if (node.nodeType===1 && ["SCRIPT","STYLE"].includes(node.nodeName)) continue;
          if (node.nodeType===3 && node.parentElement && ["SCRIPT","STYLE"].includes(node.parentElement.nodeName)) continue;
          if (node.textContent?.includes("blocked legacy")) sessionStorage.setItem("unintended-paint","true");
        }
      }
    });
    observer.observe(document,{childList:true,characterData:true,subtree:true});
  },{id,updatedAt});
  let finish!: () => void;
  const release = new Promise<void>(done=>{finish=done});
  let mode="restricted";
  await page.route("**/socrates/sessions/**/messages", async route=>{
    await release;
    if (mode==="denied") return route.fulfill({status:403,json:{error:{code:"forbidden",message:"Access no longer available."},data:null}});
    const withheld = mode!=="allowed";
    return route.fulfill({ json: { data:[{id:"44444444-4444-4444-8444-444444444444",sessionId:id,role:"assistant",createdAt:updatedAt,withheld,
      content: withheld?"blocked legacy answer":"Only this reply is available.",answerPayloadJson:withheld?{citations:[{label:"blocked legacy citation"}]}:null}],meta:null,error:null }});
  });
  await page.route("**/socrates/sessions?limit=30",route=>route.fulfill({json:{data:[{id,projectId:"cedar",title:"A project question",preview:"Filtered reply",updatedAt,messageCount:1}],error:null,meta:null}}));
  const inspect=async(label:string)=>{
    const report = await page.evaluate(()=>[sessionStorage.getItem("unintended-paint"),localStorage.getItem("orchestra_chat_continuity_v1")]);
    expect(report[0]).toBeNull();
    expect(report[1]).not.toMatch(/blocked legacy|Only this reply|A project question|Filtered reply/);
    await page.screenshot({path:info.outputPath(label+".png"),animations:"disabled"});
    const axe = await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
    expect(axe.violations, label).toEqual([]);
    expect(await page.pageErrors()).toEqual([]);
  };
  await page.goto("/chat/"+id);
  await expect(page.getByText("Loading conversation…")).toBeVisible();
  await inspect("pending");
  finish();
  await expect(page.getByText(placeholder,{exact:true})).toBeVisible();
  await inspect("withheld");
  mode="denied";
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("Access no longer available.");
  await expect(page.getByRole("button", { name: "Conversation history" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "A project question" })).toHaveCount(0);
  await inspect("denied");
  mode="allowed";
  await page.getByRole("button",{name:"Retry history"}).press("Enter");
  await expect(page.getByText("Only this reply is available.")).toBeVisible();
  if (info.project.name === "mobile-390") {
    await expect(page.getByRole("button",{name:"Conversation history"})).toBeVisible();
  } else {
    await expect(page.getByRole("link",{name:"A project question"})).toBeVisible();
  }
  await inspect("authorized");
});

test("feedback withdrawal and upload denial clear the answer and never resubmit a file on project 404", async ({page}) => {
  await projectFixture(page, "dark", true);
  const messageId = "44444444-4444-4444-8444-444444444444";
  const base = {id: messageId, sessionId: id, role: "assistant", createdAt: updatedAt};
  const payload = {
    citations: [{label: "Eclipse reference", sourceType: "document", refId: "eclipse", excerpt: "Eclipse excerpt", openTargetId: "doc:launch"}],
    open_targets: [{id: "doc:launch", sourceType: "document", targetType: "document_section", targetRef: {documentId: "eclipse", anchorId: "launch"}}],
  };
  let withheld = false;
  let posts = 0;
  let checks = 0;
  await page.route(`**/socrates/sessions/${id}/messages`, route => route.fulfill({json: {
    data: [{...base, withheld, content: withheld ? placeholder : "Eclipse answer.", answerPayloadJson: withheld ? null : payload}],
    meta: null, error: null,
  }}));
  // Even a stale summary must never override a freshly redacted detail read.
  await page.route("**/socrates/sessions?limit=30", route => route.fulfill({json: {
    data: [{id, projectId: "cedar", title: "Eclipse title", preview: "Eclipse preview", updatedAt, messageCount: 1}],
    meta: null, error: null,
  }}));
  await page.route(`**/socrates/sessions/${id}/messages/${messageId}/feedback`, route => {
    withheld = true;
    return route.fulfill({status: 404, json: {data: null, error: {code: "socrates_feedback_message_not_found", message: "Reply unavailable."}}});
  });
  await page.route("**/documents/upload", route => {
    posts++;
    return route.fulfill({status: 503, json: {data: null, error: {code: "unavailable", message: "Upload unavailable."}}});
  });
  await page.route("**/documents/uploads/*", route => {
    checks++;
    return route.fulfill({status: 404, json: {data: null, error: {code: "project_not_found", message: "Project unavailable."}}});
  });
  const composer = page.getByRole("textbox", {name: /Ask Socrates/});
  const retry = page.getByRole("button", {name: "Retry history"});
  const citation = page.locator('a[href*="eclipse"]');
  const answer = page.getByText("Eclipse answer.", {exact: true});
  const expectCleared = async () => {
    await expect(page.locator("body")).not.toContainText("Eclipse");
    await expect(citation).toHaveCount(0);
    await expect(page.getByRole("button", {name: "Mark answer helpful"})).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("Eclipse");
  };
  await page.goto("/chat/" + id);
  await expect(answer.first()).toBeVisible();
  await expect(citation.first()).toBeVisible();
  await composer.fill("Independent personal draft");
  await page.getByRole("button", {name: "Mark answer helpful"}).press("Enter");
  await expect(page.getByRole("alert")).toContainText("A source changed");
  await expect(composer).toHaveCount(0);
  await expectCleared();
  await retry.press("Enter");
  await expect(page.getByText(placeholder, {exact: true}).first()).toBeVisible();
  await expect(page.getByRole("status", {name: "Socrates update"})).toContainText("could not be verified");
  await expect(composer).toHaveValue("Independent personal draft");
  await expectCleared();

  // Reauthorize the answer and then lose project access while checking a
  // previous upload. Only a missing operation permits a second upload.
  withheld = false;
  await page.reload();
  await expect(answer.first()).toBeVisible();
  await expect(composer).toHaveValue("Independent personal draft");
  await page.locator('input[type="file"][accept=".pdf,.docx"]').setInputFiles({
    name: "Eclipse.pdf", mimeType: "application/pdf", buffer: Buffer.from("synthetic test"),
  });
  const check = page.getByRole("button", {name: "Check upload and retry"});
  await check.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Project unavailable.");
  await expect(check).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await expectCleared();
  expect([posts, checks]).toEqual([1, 1]);
  await retry.press("Enter");
  await expect(answer.first()).toBeVisible();
  await expect(composer).toHaveValue("");
  expect(await page.pageErrors()).toEqual([]);
});

test("an older question opens an unsent draft only after the original conversation is rechecked", async ({page}, info) => {
  const state = await projectFixture(page, "light", true);
  const question = "Which gallery has the orchids?";
  const user = {id:"33333333-3333-4333-8333-333333333333",sessionId:id,createdAt:updatedAt,role:"user",
    responseStatus:null,answerPayloadJson:null,content:question};
  const hidden = {id:"44444444-4444-4444-8444-444444444444",sessionId:id,createdAt:updatedAt,role:"assistant",
    responseStatus:"failed",withheld:true,content:"Obsolete answer",answerPayloadJson:{citations:[{label:"Obsolete file"}]}};
  let reads = 0, changed = false;
  await page.route("**/socrates/sessions/" + id + "/messages", route => {
    reads++;
    const original = changed ? {...user,content:"Substituted question"} : user;
    return route.fulfill({json:{data:[original,hidden],error:null,meta:null}});
  });
  await page.route("**/socrates/sessions?limit=30",route=>route.fulfill({json:{
    data:[{id,projectId:"cedar",title:"Gallery question",preview:"Reply unavailable",updatedAt,messageCount:2}],
    error:null,meta:null,
  }}));
  await page.goto("/chat/" + id);
  const control = page.getByRole("button", {name:"Review question in a new chat"});
  await expect(control).toHaveAccessibleDescription(question);
  await expect(page.getByText(/opens an unsent draft/)).toBeVisible();
  await expect(page.getByText(placeholder,{exact:true}).first()).toBeVisible();
  await expect(page.getByText(/Obsolete/)).toHaveCount(0);
  await page.screenshot({path:info.outputPath("review-question.png"),animations:"disabled"});
  const scan = await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  changed = true;
  await control.press("Enter");
  await expect(page.getByRole("alert")).toContainText("A source changed");
  await expect(control).toHaveCount(0);
  await expect(page.getByText(question)).toHaveCount(0);
  await expect(page.getByText("Substituted question")).toHaveCount(0);
  const retryAfterWithdrawal = page.getByRole("button", {name:"Retry history"});
  await expect(retryAfterWithdrawal).toBeFocused();
  await expect(retryAfterWithdrawal).toHaveAccessibleDescription(/A source changed/);
  await expect(retryAfterWithdrawal).toBeInViewport({ratio:0.98});
  await expect(page).toHaveURL(new RegExp("/chat/" + id + "$"));
  changed = false;
  await page.getByRole("button",{name:"Retry history"}).press("Enter");
  await expect(control).toHaveAccessibleDescription(question);
  const before = reads;
  await control.press("Enter");
  await expect(page).toHaveURL(/\/chat$/);
  const draft = page.getByRole("textbox",{name:/Ask Socrates/});
  await expect(draft).toHaveValue(question);
  await expect(draft).toBeFocused();
  expect(reads).toBeGreaterThan(before);
  expect(state.messages).toEqual([]);
  expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toMatch(/Obsolete|orchids|Substituted/);
  await page.reload();
  await expect(draft).toHaveValue("");
  expect(state.messages).toEqual([]);
  expect(await page.pageErrors()).toEqual([]);
});

test("duplicate message identities cannot publish ambiguous questions before retry", async ({page}) => {
  await projectFixture(page, "light", true);
  const reads: boolean[] = [];
  let corrected = false;
  const row = { id:"abcd1111-2222-4333-8444-555555555555", sessionId:id, createdAt:updatedAt,
    role:"user", answerPayloadJson:null, responseStatus:"completed", content:"Ambiguous question one" };
  await page.route("**/socrates/sessions/" + id + "/messages", route => {
    // Development StrictMode can abort and remount the first reader.
    // Keep every initial response ambiguous until the explicit retry.
    reads.push(corrected);
    const data = !corrected ? [row, {...row, content:"Ambiguous question two"}] :
      [{ ...row, content:"Corrected question" }];
    return route.fulfill({json:{data,error:null,meta:null}});
  });
  await page.route("**/socrates/sessions?limit=30", route => route.fulfill({json:{data:[],error:null,meta:null}}));
  await page.addInitScript(() => {
    new MutationObserver(records => {
      if (records.some(record => [...record.addedNodes, record.target].some(node =>
        node.textContent?.includes("Ambiguous question")))) sessionStorage.setItem("conflicting-paint", "true");
    }).observe(document, { childList:true, subtree:true, characterData:true });
  });
  await page.goto("/chat/" + id);
  const retry = page.getByRole("button", { name:"Retry history" });
  await expect(retry).toBeVisible();
  await expect(page.locator("#question-" + row.id)).toHaveCount(0);
  await expect(page.getByRole("button", {name:"Review question in a new chat"})).toHaveCount(0);
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(value => !value)).toBe(true);
  const initialReads = reads.length;
  corrected = true;
  await retry.press("Enter");
  await expect(page.locator("#question-" + row.id)).toHaveText("Corrected question");
  expect(await page.evaluate(() => sessionStorage.getItem("conflicting-paint"))).toBeNull();
  expect(reads.slice(initialReads)).toEqual([true]);
  expect(await page.pageErrors()).toEqual([]);
});
