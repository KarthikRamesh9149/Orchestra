import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { server } from "../test/server";
import {
  createSubscription,
  deleteSubscription,
  getDashboard,
  updateSubscription,
} from "./api/dashboard";
import { clearAuth } from "./api";

const api = "http://localhost:3000";
const projectId = "11111111-1111-4111-8111-111111111111";
const subscription = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Supabase Pro",
  category: "database",
  cost: 25,
  billingType: "monthly",
  status: "active",
  provider: "Supabase",
  externalRef: "https://supabase.com/dashboard/project/example",
  renewsAt: "2026-09-01T00:00:00.000Z",
};

describe("backend-complete Dashboard API", () => {
  beforeEach(() => clearAuth());

  it("maps authoritative destinations and fields while excluding system telemetry", async () => {
    server.use(
      http.get(`${api}/v1/projects/${projectId}/mission-control`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("forceRefresh")).toBe("true");
        return HttpResponse.json({ data: {
          stats: [{ id: "open-prs", label: "Open PRs", value: 2, source: "github", tone: "orange" }],
          team: [], recentChanges: [], calendarEvents: [], slackMessages: [], gitCommits: [], socratesQueries: [],
          activity: [
            { id: "customer-1", source: "github", text: "PR opened", timeAgo: "now" },
            { id: "internal-1", source: "system", text: "Dashboard Mission Control Opened", timeAgo: "now" },
          ],
          updatedAt: "2026-08-20T02:00:00.000Z",
        }, meta: null, error: null });
      }),
      http.get(`${api}/v1/projects/${projectId}/subscriptions`, () =>
        HttpResponse.json({ data: [subscription], meta: null, error: null }))
    );

    const result = await getDashboard(projectId, { forceRefresh: true });
    expect(result.stats[0].route).toBe("/timeline?source=github");
    expect(result.activity).toEqual([expect.objectContaining({ id: "customer-1", route: "/timeline?source=github" })]);
    expect(result.subscriptions[0]).toMatchObject({ cost: 25, billingType: "monthly", externalRef: subscription.externalRef });
    expect(result.updatedAt).toBe("2026-08-20T02:00:00.000Z");
  });

  it.each(["feature_disabled", "forbidden"])("distinguishes an optional subscription feature from revoked access (%s)", async code => {
    server.use(
      http.get(`${api}/v1/projects/${projectId}/mission-control`, () =>
        HttpResponse.json({ data: { subscriptions:[subscription], recentChanges:[{id:"p",title:"Active request", status:"pending"}] } })),
      http.get(`${api}/v1/projects/${projectId}/subscriptions`, () =>
        HttpResponse.json({ data:null, error:{ code, message:"Access unavailable" } }, {status:403})),
    );
    if (code === "forbidden") {
      await expect(getDashboard(projectId)).rejects.toMatchObject({status:403, code});
      return;
    }
    const result = await getDashboard(projectId);
    expect(result.subscriptionsEnabled).toBe(false);
    expect(result.subscriptions).toEqual([]);
    expect(result.changes[0].title).toBe("Active request");
  });

  it("sends complete create, update, and delete contracts", async () => {
    const methods: string[] = [];
    server.use(
      http.get(`${api}/v1/auth/csrf`, () =>
        HttpResponse.json({ data: { csrfToken: "csrf-test-token" }, meta: null, error: null })),
      http.post(`${api}/v1/projects/${projectId}/subscriptions`, async ({ request }) => {
        methods.push(request.method);
        expect(await request.json()).toMatchObject({ name: "Supabase Pro", cost: 25, billingType: "monthly", externalRef: subscription.externalRef });
        return HttpResponse.json({ data: subscription, meta: null, error: null });
      }),
      http.patch(`${api}/v1/projects/${projectId}/subscriptions/${subscription.id}`, async ({ request }) => {
        methods.push(request.method);
        expect(await request.json()).toMatchObject({ status: "paused", cost: 30, renewsAt: subscription.renewsAt });
        return HttpResponse.json({ data: { ...subscription, status: "paused", cost: 30 }, meta: null, error: null });
      }),
      http.delete(`${api}/v1/projects/${projectId}/subscriptions/${subscription.id}`, ({ request }) => {
        methods.push(request.method);
        return HttpResponse.json({ data: { ok: true }, meta: null, error: null });
      })
    );

    const input = { ...subscription };
    delete (input as Partial<typeof input>).id;
    await createSubscription(projectId, input as any);
    await updateSubscription(projectId, subscription.id, { ...input, cost: 30, status: "paused" } as any);
    await deleteSubscription(projectId, subscription.id);
    expect(methods).toEqual(["POST", "PATCH", "DELETE"]);
  });
});

describe("Dashboard evidence boundaries", () => {
  it("keeps revision identity, requires approval proof and suppresses unavailable previews and counts", async () => {
    const reads: string[] = [];
    server.use(
      http.get(`${api}/v1/projects/${projectId}/mission-control`, ({request}) => {
        reads.push(request.cache);
        return HttpResponse.json({ data: {
          featureStates: { slack: "not_connected", github: "error", googleDrive: "error" },
          githubPreview: { state: "ready", lastSyncedAt: "2026-10-02T00:00:00Z" },
          googleDrivePreview: { state: "degraded", lastError: "secret error", lastSyncedAt: "2026-09-01T00:00:00Z" },
          stats: [
            { id: "open-prs", source: "github", value: "private metric", state: "ready" },
            { id: "slack-today", source: "slack", value: 0, state: "not_connected" },
          ],
          slackMessages: [{ id: "retained", preview: "private message" }],
          gitCommits: [{ hash: "hash", message: "private commit" }],
          recentChanges: [
            { id: "draft", status: "accepted", title: "Proposed scope", sectionKey: "release.scope", revisionEvent: "draft_updated",
              openTarget: { targetType: "live_doc_section", targetRef: { projectId, sectionKey: "release.scope", revisionId: "draft" } } },
            { id: "rev", status: "accepted", title: "Final scope", sectionKey: "release.scope", revisionEvent: "proposal_accepted", approvalRecorded: true, acceptedBy: "Ari", acceptedAt: "2026-10-02T00:00:00Z" },
            { id: "unconfirmed", status: "accepted", title: "Legacy claim", proposalId: "unconfirmed", acceptedAt: "2026-10-02T00:00:00Z" },
            { id: "packet", status: "needs_review", title: "Policy update", proposalId: "packet" },
            { id: "hidden", state: "unavailable", title: "private change" },
            { id: "blocked", status: "unavailable", title: "private decision" },
            { id: "withheld", withheld: true, title: "private message" },
            { id: "denied", available: false, title: "private request" },
            { id: "foreign", title: "private project", openTarget: { targetType: "change_proposal", targetRef: { projectId: "other", proposalId: "foreign" } } },
          ],
          activity: [{ id: "past", source: "slack", text: "private activity" }],
        } });
      }),
      http.get(`${api}/v1/projects/${projectId}/subscriptions`, ({request}) => {
        reads.push(request.cache);
        return HttpResponse.json({ data: [] });
      })
    );
    const mapped = await getDashboard(projectId);
    expect(reads).toEqual(["no-store", "no-store"]);
    expect(JSON.stringify(mapped)).not.toContain("private");
    expect(JSON.stringify(mapped)).not.toContain("secret error");
    expect(mapped.changes.map(item => item.status)).toEqual(["draft", "accepted", "unverified", "needs_review"]);
    expect(mapped.changes[0].route).toBe("/memory?section=release.scope&revision=draft");
    expect(mapped.changes[3].route).toBe("/truth-inbox/proposal%3Apacket");
    expect(mapped.stats.every(stat => stat.value !== "0")).toBe(true);
  });
});

it("keeps historical proposal events out of today's queue and names retained or degraded connections without previewing their data", async () => {
  server.use(
    http.get(`${api}/v1/projects/${projectId}/mission-control`, () => HttpResponse.json({data:{
      featureStates:{slack:"retained", github:"retained", googleDrive:"error"},
      githubPreview:{state:"retained",repositoryCount:1, repositoryLabel:"private/repo",lastSyncedAt:"2026-12-01T00:00:00Z"},
      googleDrivePreview:{state:"degraded",lastError:"private sync error"},
      stats:[{id:"commits-this-week",value:"private",state:"unavailable",source:"github"},
        {id:"slack-today",value:"private",state:"unavailable",source:"slack"}],
      slackMessages:[{preview:"private"}],gitCommits:[{message:"private"}],
      recentChanges:[
        {id:"historical",revisionEvent:"proposal_created",sectionKey:"billing",proposalId:"p1",status:"historical"},
        {id:"p1",proposalId:"p1",status:"superseded",isReviewAction:false},
        {id:"p2",proposalId:"p2",status:"needs_review",isReviewAction:true},
        {id:"p3",proposalId:"p3",status:"pending",isReviewAction:false},
        {id:"p4",revisionEvent:"proposal_accepted",status:"unverified",approvalRecorded:false},
      ]}})),
    http.get(`${api}/v1/projects/${projectId}/subscriptions`, () => HttpResponse.json({data:[]})),
  );
  const mapped = await getDashboard(projectId);
  expect(mapped.coverage?.slack.state).toBe("retained");
  expect(mapped.coverage?.github.state).toBe("retained");
  expect(mapped.coverage?.google_drive.state).toBe("degraded");
  expect(JSON.stringify(mapped)).not.toContain("private");
  expect(mapped.changes.map(item => item.status)).toEqual(["proposed", "superseded", "needs_review", "pending", "unverified"]);
  expect(mapped.changes.filter(item => item.isReviewAction).map(item => item.id)).toEqual(["p2"]);
});
