import type { Page } from "@playwright/test";
import { emptyInbox, emptyResearchPage } from "./fixtures";

// Synthetic local profile and server replies. No native APIs or live connectors.
export function overviewFixture(populated: boolean) {
  const github = populated ? "ready" : "not_connected";
  return {
    updatedAt: "2026-10-21T02:00:00Z",
    stats: [
      { id: "open-prs", source: "github", value: populated ? 4 : "—", label: "Open PRs", state: github },
      { id: "slack-today", source: "slack", value: 0, label: "Slack today", state: populated ? "empty" : "not_connected" },
      { id: "commits-this-week", source: "github", value: populated ? 15 : "—", label: "Commits this week", state: github },
      { id: "drive-files", source: "google_drive", value: populated ? 8 : "—", label: "Drive files", state: populated ? "unavailable" : "not_connected" },
      { id: "active-now", source: "team", value: populated ? "2 / 3" : "1 / 1", label: "Active now", state: "ready" },
    ],
    team: [
      { id: "owner", name: "Ari Kim", role: "manager", isActive: true },
      ...(populated ? [{ id: "dev", name: "Fin Reyes", role: "dev", isActive: true }] : []),
    ],
    recentChanges: populated ? [
      { id: "edit-draft", status: "accepted", approvalRecorded: false, revisionEvent: "draft_updated", sectionKey: "release.scope",
        title: "Revise the pilot timetable", timeAgo: "2m ago",
        openTarget: { targetType: "live_doc_section", targetRef: { sectionKey: "release.scope", revisionId: "edit-draft" } } },
      { id: "proposal-3", proposalId: "proposal-3", title: "Require address validation at checkout", status: "needs_review", timeAgo: "18m ago",
        openTarget: { targetType: "change_proposal", targetRef: { proposalId: "proposal-3" } } },
      { id: "proposal-2", proposalId: "proposal-2", title: "Keep guest checkout for the pilot", status: "accepted",
        approvalRecorded: true, acceptedAt: "2026-10-21T01:00:00Z", acceptedBy: "Ari Kim", timeAgo: "1h ago",
        openTarget: { targetType: "change_proposal", targetRef: { proposalId: "proposal-2" } } },
    ] : [],
    githubPreview: { state: github, repositoryCount: populated ? 1 : 0, recentCommitWindowDays: 7, repositoryLabel: populated ? "cedar/checkout" : null, lastSyncedAt: populated ? "2026-10-20T21:13:00Z" : null },
    googleDrivePreview: { state: populated ? "degraded" : "not_connected", lastSyncedAt: populated ? "2026-10-19T19:34:00Z" : null, failedFileCount: populated ? 2 : 0 },
    featureStates: { missionControl: "ready", slack: populated ? "empty" : "not_connected", github, googleDrive: populated ? "error" : "not_connected" },
    activity: populated ? [{ id: "first", source: "document", text: "Pilot requirements were added to Project Memory.", timeAgo: "1h ago" }] : [],
    gitCommits: populated ? [{ hash: "9b861b", message: "Validate destination before payment", author: "Fin Reyes", timeAgo: "4h ago" }] : [],
    calendarEvents: [], slackMessages: [], socratesQueries: [],
  };
}

export async function projectFixture(page: Page, theme: "dark" | "light", populated: boolean, firstRun = false) {
  await page.clock.setFixedTime(new Date("2026-10-21T02:00:00.000Z"));
  const user = { id: "owner", orgId: "local", displayName: "Ari Kim", globalRole: "owner", workspaceRoleDefault: "manager" };
  const workspace = { projectId: "cedar", name: "Cedar Checkout", organizationId: "local", role: "manager", current: true };
  const state = { sourceReads: [] as string[], sourceScopes: [] as string[][], uploaded: populated, dashboard: overviewFixture(populated), refreshStatus: 200, messages: [] as string[], uploads: 0, workspaces: 0 };
  await page.addInitScript(({ theme, user, workspace, firstRun }) => {
    localStorage.setItem("orchestra-theme", theme);
    const success = async () => ({ ok: true, data: [] });
    Object.assign(window, { orchestra: {
      status: async () => ({ state: "ready" }),
      bootstrap: async () => ({ ok: true, data: { user, workspaces: firstRun ? [] : [workspace], onboarded: false } }),
      completeOnboarding: success, shared: { list: success },
    } });
  }, { theme, user, workspace, firstRun });
  const doc = { id: "pilot", projectId: workspace.projectId, title: "Pilot requirements", currentVersion: { id: "pilot-v1", parseRevision: 1, fileName: "Pilot requirements.pdf", status: "ready", mimeType: "application/pdf" } };
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const createdAt = "2026-10-20T00:00:00.000Z";
  const userMessageId = "33333333-3333-4333-8333-333333333333";
  const assistantMessageId = "44444444-4444-4444-8444-444444444444";
  let history: unknown[] = [];
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (!["localhost", "127.0.0.1"].includes(url.hostname)) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/v1/")) return route.continue();
    const send = (data: unknown) => route.fulfill({ json: { data, error: null, meta: null } });
    if (path.endsWith("/appearance-preference")) return send({ theme });
    if (path.endsWith("/context")) return route.fulfill({ json: emptyResearchPage });
    if (path.endsWith("/truth-inbox")) return send(emptyInbox);
    if (path === "/v1/projects") { state.workspaces++; return send({ id: workspace.projectId, name: workspace.name }); }
    if (path.endsWith("/me/workspaces/switch")) return send({ workspace, user });
    if (path.endsWith("/me/workspaces")) return send([workspace]);
    if (path.endsWith("/documents")) return send(state.uploaded ? [doc] : []);
    if (path.endsWith("/documents/upload")) { state.uploads++; state.uploaded = true; return send({ document: doc }); }
    if (path.endsWith("/documents/pilot/view")) {
      state.sourceReads.push(url.search);
      return send({ document: doc, version: doc.currentVersion,
      sections: [{ anchorId: "launch", pageNumber: 1, text: "The pilot launch date is 21 October 2026.", citationLabel: "Launch plan" }] });
    }
    if (path.endsWith("/mission-control")) {
      if (url.searchParams.has("forceRefresh") && state.refreshStatus !== 200) return route.fulfill({
        status: state.refreshStatus, json: { error: { code: "access_denied", message: "Dashboard access has changed." }, data: null },
      });
      return send(state.dashboard);
    }
    if (path.endsWith("/messages/stream/v1")) {
      const body = route.request().postDataJSON();
      state.messages.push(body.question);
      state.sourceScopes.push(body.selectedSources);
      const answer = "The pilot launches on 21 October 2026.";
      const payload = {
        citations: [{ label: "Pilot requirements", sourceType: "document", refId: "pilot", excerpt: "The pilot launch date is 21 October 2026.", openTargetId: "doc:launch" }],
        open_targets: [{ id: "doc:launch", sourceType: "document", targetType: "document_section", targetRef: { documentId: "pilot", versionId: "pilot-v1", anchorId: "launch" } }],
        suggested_prompts: [], confidence: "high", limitations: [],
      };
      history = [
        {id: userMessageId, sessionId, role: "user", content: body.question, createdAt},
        {id: assistantMessageId, sessionId, role: "assistant", content: answer, createdAt, answerPayloadJson: payload},
      ];
      const event = (name: string, value: unknown) => `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
      const message = { sessionId, userMessageId, assistantMessageId, createdAt };
      return route.fulfill({ status: 200, contentType: "text/event-stream", body:
        event("message_created", message) + event("delta", {text:answer}) + event("done", { ...payload, sessionId, answer_md: answer, message }) });
    }
    if (path.endsWith("/messages")) return send(history);
    if (/\/(csrf)$/.test(path)) return send({csrfToken: "test-only"});
    if (/\/(connectors|readiness|threads|sessions|prewarm|research|saved|subscriptions)$/.test(path)) return send([]);
    return route.fulfill({ status: 404, json: { error: { code: "missing_fixture", message: path } } });
  });
  return state;
}
