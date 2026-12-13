import type {
  ActivityItem,
  CalendarEvent,
  DashboardStat,
  DashboardSource,
  SourceCoverage,
  GitCommit,
  RecentChange,
  SlackMessage,
  SocratesQuery,
  Subscription,
  SubscriptionInput,
  TeamMember,
} from "../types/dashboard";
import { ApiError, apiJson } from "./client";
export { loadOperationalState } from "./operationalState";
export type { OperationalState } from "./operationalState";

export interface DashboardData {
  stats: DashboardStat[];
  coverage?: Record<DashboardSource, SourceCoverage>;
  team: TeamMember[];
  changes: RecentChange[];
  calendarEvents: CalendarEvent[];
  slackMessages: SlackMessage[];
  gitCommits: GitCommit[];
  activity: ActivityItem[];
  socratesQueries: SocratesQuery[];
  subscriptions: Subscription[];
  subscriptionsEnabled?: boolean;
  updatedAt: string | null;
}

export type DashboardOptions = { forceRefresh?: boolean; signal?: AbortSignal };

const STAT_ROUTES: Record<string, string> = {
  "open-prs": "/timeline?source=github",
  "commits-this-week": "/timeline?source=github",
  "slack-today": "/timeline?source=slack",
  "drive-files": "/memory?view=sources",
  "active-now": "/settings#workspace",
};

export function dashboardStatRoute(id: string, source?: string) {
  if (STAT_ROUTES[id]) return STAT_ROUTES[id];
  if (source === "github") return "/timeline?source=github";
  if (source === "slack") return "/timeline?source=slack";
  if (source === "team") return "/settings#workspace";
  return "/dashboard";
}

function activityRoute(source: ActivityItem["source"]) {
  if (source === "socrates") return "/chat";
  if (["github", "slack", "microsoft_teams", "zoho_mail", "zoho_cliq", "zoho_crm"].includes(source)) {
    return "/timeline?source=" + encodeURIComponent(source);
  }
  if (["document", "google_drive", "notion"].includes(source)) return "/memory?view=sources";
  if (source === "vscode") return "/settings#integrations";
  return "/timeline";
}

function initialsFor(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase() || "?";
}

function colorForSeed(seed: string) {
  const colors = ["#7C6FD9", "#2A9D8F", "#E5A663", "#C84A1F", "#4C78A8"];
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return colors[Math.abs(hash) % colors.length];
}

function toneToColor(tone?: string) {
  if (tone === "teal") return { iconColor: "#2A9D8F", iconBg: "rgba(42,157,143,0.08)" };
  if (tone === "violet") return { iconColor: "#7C6FD9", iconBg: "rgba(124,111,217,0.08)" };
  if (tone === "neutral") return { iconColor: "#8A8378", iconBg: "rgba(138,131,120,0.08)" };
  return { iconColor: "#C84A1F", iconBg: "rgba(200,74,31,0.08)" };
}

function mapSubscription(value: any): Subscription {
  const tone = toneToColor("neutral");
  const name = String(value.name ?? "Unnamed subscription");
  return {
    id: String(value.id),
    name,
    category: String(value.category ?? "other").toUpperCase(),
    cost: Number(value.cost ?? 0),
    billingType: value.billingType ?? "monthly",
    status: value.status ?? "active",
    provider: value.provider ?? null,
    externalRef: value.externalRef ?? null,
    renewsAt: value.renewsAt ?? null,
    iconLabel: name.charAt(0).toUpperCase() || "?",
    iconBg: tone.iconBg,
    iconTextColor: tone.iconColor,
  };
}

export async function listSubscriptions(projectId: string, signal?: AbortSignal) {
  const result = await apiJson<any[]>(`/v1/projects/${projectId}/subscriptions`, { signal, cache: "no-store" });
  return result.filter(visibleRow).map(mapSubscription);
}

export async function createSubscription(projectId: string, input: SubscriptionInput) {
  const result = await apiJson<any>(`/v1/projects/${projectId}/subscriptions`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return mapSubscription(result);
}

export async function updateSubscription(projectId: string, subscriptionId: string, input: SubscriptionInput) {
  const result = await apiJson<any>(`/v1/projects/${projectId}/subscriptions/${subscriptionId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return mapSubscription(result);
}

export async function deleteSubscription(projectId: string, subscriptionId: string) {
  await apiJson<{ ok: boolean }>(`/v1/projects/${projectId}/subscriptions/${subscriptionId}`, { method: "DELETE" });
}

type Visibility = { state?: string; status?: string; available?: boolean; withheld?: boolean };
const unavailableStates = new Set(["unavailable", "error", "revoked", "forbidden", "deleted", "redacted", "withheld"]);
function visibleRow(row: Visibility) {
  return row.available !== false && row.withheld !== true &&
    !unavailableStates.has(row.state ?? "") && !unavailableStates.has(row.status ?? "");
}

function sourceCoverage(states: unknown[], syncedAt?: string): SourceCoverage {
  const recorded = states.filter(value => value !== undefined && value !== null);
  // The source preview and each metric may have different freshness. A healthy
  // sibling metric must never override an unavailable or disconnected source.
  let state: SourceCoverage["state"] = "unknown";
  if (recorded.includes("not_configured")) state = "not_configured";
  else if (recorded.includes("not_connected")) state = "not_connected";
  else if (recorded.includes("retained")) state = "retained";
  else if (recorded.includes("degraded")) state = "degraded";
  else if (recorded.some(value => value !== "ready" && value !== "empty" && value !== "stale")) state = "unavailable";
  else if (recorded.includes("stale")) state = "stale";
  else if (recorded.includes("ready")) state = "ready";
  else if (recorded.includes("empty")) state = "empty";
  const validDate = syncedAt && Number.isFinite(Date.parse(syncedAt));
  return { state, lastSyncedAt: validDate && ["ready", "empty", "stale"].includes(state) ? syncedAt : null };
}

type ChangePayload = {
  id: string; title?: string; status?: string; timeAgo?: string; approvalRecorded?: boolean;
  acceptedBy?: string | null; acceptedAt?: string | null; revisionEvent?: string | null;
  proposalId?: string | null; sectionKey?: string | null; isReviewAction?: boolean;
  openTarget?: { targetType: string; targetRef?: { projectId?: string; sectionKey?: string; revisionId?: string; proposalId?: string } };
};

function mapChange(change: ChangePayload, projectId: string): RecentChange[] {
  const ref = change.openTarget?.targetRef;
  if (ref?.projectId && ref.projectId !== projectId) return [];
  const section = change.sectionKey ?? ref?.sectionKey;
  const proposal = change.proposalId ?? ref?.proposalId;
  const revision = Boolean(section || change.revisionEvent || change.openTarget?.targetType === "live_doc_section");
  let route: string | null = null;
  if (revision && section && change.id && (!ref?.sectionKey || ref.sectionKey === section) &&
      (!ref?.revisionId || ref.revisionId === change.id)) {
    route = "/memory?" + new URLSearchParams({ section, revision: change.id });
  } else if (!revision && proposal && (!ref?.proposalId || ref.proposalId === proposal)) {
    route = "/truth-inbox/" + encodeURIComponent("proposal:" + proposal);
  }
  const event = change.revisionEvent;
  let status: RecentChange["status"];
  if (change.status === "superseded") status = "superseded";
  else if (event === "proposal_rejected" || change.status === "rejected") status = "rejected";
  else if (event === "draft_created" || event === "draft_updated") status = "draft";
  else if (change.status === "accepted" && change.approvalRecorded === true &&
           (!revision || event === "proposal_accepted")) status = "accepted";
  else if (event === "proposal_created") status = "proposed";
  else if (change.status === "unverified" || event === "proposal_accepted") status = "unverified";
  else if (revision) status = "revision";
  else if (change.status === "pending" || change.status === "needs_review") status = change.status;
  else status = "unverified";
  return [{
    id: String(change.id), title: String(change.title ?? "Untitled change"),
    timeAgo: String(change.timeAgo ?? ""), status, route,
    isReviewAction: !revision && change.isReviewAction !== false && (status === "pending" || status === "needs_review"),
    ...(status === "accepted" ? {
      acceptedBy: change.acceptedBy || undefined, acceptedAt: change.acceptedAt || undefined,
    } : {}),
  }];
}

export async function getDashboard(projectId: string, options: DashboardOptions = {}): Promise<DashboardData> {
  const query = new URLSearchParams({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (options.forceRefresh) query.set("forceRefresh", "true");
  const [mc, subscriptions] = await Promise.all([
    apiJson<any>(`/v1/projects/${projectId}/mission-control?${query.toString()}`, { signal: options.signal, cache: "no-store" }),
    listSubscriptions(projectId, options.signal).catch(error => {
      // MVP deployments can turn off project expenses independently. A
      // permission denial or failed network read still invalidates the page.
      if (error instanceof ApiError && error.status === 403 && error.code === "feature_disabled") return null;
      throw error;
    }),
  ]);

  const states = mc.featureStates ?? {};
  if (!visibleRow(mc) || (states.missionControl && states.missionControl !== "ready")) {
    throw new ApiError({ status: 409, code: "dashboard_unavailable", message: "Project data is unavailable. Refresh to check access." });
  }
  const providerState = (item?: Visibility) => item && !visibleRow(item) ? "unavailable" : item?.state;
  const metrics = (source: DashboardSource) => (mc.stats ?? [])
    .filter((stat: DashboardStat) => stat.source === source).map(providerState);
  const coverage = {
    github: sourceCoverage([states.github, providerState(mc.githubPreview), ...metrics("github")], mc.githubPreview?.lastSyncedAt),
    slack: sourceCoverage([states.slack, ...metrics("slack")]),
    google_drive: sourceCoverage([states.googleDrive, providerState(mc.googleDrivePreview), ...metrics("google_drive")], mc.googleDrivePreview?.lastSyncedAt),
  };
  const unavailable = (source: string) => {
    const info = source === "slack" || source === "github" || source === "google_drive" ? coverage[source] : undefined;
    return info && !["ready", "empty", "unknown"].includes(info.state);
  };
  const github = mc.githubPreview;
  if (github && ["ready", "empty"].includes(coverage.github.state)) {
    if (github.repositoryCount === 1 && typeof github.repositoryLabel === "string") {
      coverage.github.repositoryScope = github.repositoryLabel;
    } else if (Number.isInteger(github.repositoryCount) && github.repositoryCount > 1) {
      coverage.github.repositoryScope = `${github.repositoryCount} repositories`;
    }
  }
  const allowed = (row: { state?: string; source?: string }) => visibleRow(row) && !unavailable(row.source ?? "");
  const rows = (items: any[], feature?: string) =>
    feature && states[feature] && !["ready", "empty"].includes(states[feature]) ? [] : (items ?? []).filter(allowed);
  return {
    coverage,
    stats: rows(mc.stats).map((stat: any): DashboardStat => ({
      id: String(stat.id),
      source: stat.source,
      label: stat.id === "commits-this-week" && github?.recentCommitWindowDays === 7
        ? `${String(stat.value) === "1" ? "commit" : "commits"} in the last 7 days`
        : String(stat.label ?? ""),
      value: String(stat.value ?? ""),
      trend: Array.isArray(stat.trend) ? stat.trend.filter(Number.isFinite) : [],
      route: dashboardStatRoute(String(stat.id), stat.source),
      ...toneToColor(stat.tone),
    })),
    team: rows(mc.team, "team").filter((member: any) => member.isActive !== false).map((member: any): TeamMember => ({
      id: String(member.id),
      name: String(member.name ?? "Unknown member"),
      initials: member.initials ?? initialsFor(String(member.name ?? "")),
      color: colorForSeed(String(member.name ?? member.id)),
      role: member.role,
    })),
    changes: rows(mc.recentChanges, "recentChanges").flatMap((change: ChangePayload) => mapChange(change, projectId)),
    calendarEvents: rows(mc.calendarEvents, "calendar").map((event: any): CalendarEvent => ({
      id: String(event.id),
      title: String(event.title ?? "Untitled event"),
      day: String(event.day ?? ""),
      time: String(event.time ?? ""),
      startsAt: String(event.startsAt),
      endsAt: event.endsAt ?? null,
    })),
    slackMessages: (unavailable("slack") ? [] : rows(mc.slackMessages)).map((message: any): SlackMessage => ({
      id: String(message.id),
      threadId: String(message.threadId),
      channelName: message.channelName ?? null,
      accountLabel: message.accountLabel ?? null,
      authorName: String(message.authorName ?? "Unknown"),
      initials: initialsFor(String(message.authorName ?? "")),
      avatarColor: colorForSeed(String(message.authorName ?? message.id)),
      timeAgo: String(message.timeAgo ?? ""),
      preview: String(message.preview ?? ""),
    })),
    gitCommits: (unavailable("github") ? [] : rows(mc.gitCommits)).map((commit: any): GitCommit => ({
      hash: String(commit.hash ?? commit.id),
      message: String(commit.message ?? ""),
      author: String(commit.author ?? "Unknown"),
      timeAgo: String(commit.timeAgo ?? ""),
      repository: commit.repository ?? mc.githubPreview?.repositoryLabel ?? null,
      branch: commit.branch ?? null,
    })),
    activity: rows(mc.activity, "activity")
      .filter((item: any) => item.source !== "system")
      .map((item: any): ActivityItem => ({
        id: String(item.id),
        source: item.source,
        text: String(item.text ?? ""),
        timeAgo: String(item.timeAgo ?? ""),
        route: activityRoute(item.source),
      })),
    socratesQueries: rows(mc.socratesQueries, "socrates").map((queryItem: any): SocratesQuery => ({
      id: String(queryItem.id),
      sessionId: String(queryItem.sessionId),
      query: String(queryItem.query ?? ""),
      askedBy: String(queryItem.askedBy ?? "Someone"),
      timeAgo: String(queryItem.timeAgo ?? ""),
    })),
    subscriptionsEnabled: subscriptions !== null && (!states.subscriptions || ["ready", "empty"].includes(states.subscriptions)),
    subscriptions: rows(subscriptions ?? [], "subscriptions"),
    updatedAt: typeof mc.updatedAt === "string" ? mc.updatedAt : null,
  };
}

export function refreshDashboard(projectId: string, signal?: AbortSignal) {
  return getDashboard(projectId, { forceRefresh: true, signal });
}
