import { ArrowUpRight, FilePlus2, Users } from "lucide-react";
import { SiGithub, SiGoogledrive, SiSlack } from "react-icons/si";
import { Link } from "react-router-dom";
import type { DashboardData } from "../../lib/api/dashboard";
import type { DashboardSource, DashboardStat, RecentChange, SourceCoverage } from "../../lib/types/dashboard";

const statusLabels: Record<RecentChange["status"], string> = {
  accepted: "Accepted", pending: "Proposed", needs_review: "Needs review", rejected: "Rejected",
  revision: "Revision", draft: "Draft", unverified: "Unverified", proposed: "Proposed", superseded: "Superseded",
};

function needsDecision({ status, isReviewAction }: RecentChange) {
  return isReviewAction !== false && (status === "pending" || status === "needs_review");
}

const providerLabels = {
  github: { name: "GitHub", Icon: SiGithub },
  slack: { name: "Slack", Icon: SiSlack },
  google_drive: { name: "Google Drive", Icon: SiGoogledrive },
};
const coverageLabels: Record<SourceCoverage["state"], string> = {
  ready: "Connected", empty: "Connected", not_connected: "Not connected", not_configured: "Not configured",
  unavailable: "Sync unavailable", stale: "Out of date", unknown: "Status unknown",
  retained: "Disconnected · Saved history only", degraded: "Sync incomplete",
};

export function formatUpdatedAt(value: string | null) {
  if (!value) return "unknown";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "unknown";
}

function ChangeRow({ change }: { change: RecentChange }) {
  const color = needsDecision(change) ? "text-[var(--amber-text)]" : change.status === "accepted" ? "text-[var(--teal-text)]" : "text-[var(--text-muted)]";
  const contents = <>
    <span className={`text-xs font-medium ${color}`}>{statusLabels[change.status]}</span>
    <span className="min-w-0 flex-1">
      <span className="block text-[15px] font-medium leading-snug [overflow-wrap:anywhere]">{change.title}</span>
      <span className="mt-1 block text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">
        {change.acceptedAt && formatUpdatedAt(change.acceptedAt) !== "unknown"
          ? <time dateTime={change.acceptedAt}>{formatUpdatedAt(change.acceptedAt)}</time> : change.timeAgo}
        {change.acceptedBy && <> · {change.acceptedBy}</>}
      </span>
    </span>
    {change.route && <ArrowUpRight aria-hidden="true" className="self-start text-[var(--text-muted)]" size={16}/>}
  </>;
  const row = "grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1 py-4 [&>span:first-child]:col-span-2 sm:grid-cols-[84px_minmax(0,1fr)_auto] sm:[&>span:first-child]:col-span-1";
  return change.route
    ? <Link className={row + " hover:text-[var(--terracotta-text)]"} to={change.route}>{contents}</Link>
    : <div className={row}>{contents}</div>;
}

function Metric({ stat }: { stat: DashboardStat }) {
  const [value, total] = stat.id === "active-now" ? stat.value.split(/\s*\/\s*/) : [stat.value];
  const label = stat.id === "active-now"
    ? `active member${value === "1" ? "" : "s"}${total ? " of " + total : ""}`
    : stat.id === "slack-today" ? `Slack message${value === "1" ? "" : "s"} today` : stat.label;
  return <Link to={stat.route} className="inline-flex min-h-7 flex-wrap items-center gap-x-1 text-[13px] hover:underline">
    <strong className="font-medium tabular-nums">{value}</strong>{" "}
    <span className="text-[var(--text-muted)]">{label}</span>
    {stat.trend.length > 1 && <span className="text-xs text-[var(--text-muted)]">
      <span className="sr-only">Recorded values </span>({stat.trend.join(" → ")})
    </span>}
    <ArrowUpRight size={13} aria-hidden="true" className="text-[var(--text-muted)]" />
  </Link>;
}

function SourceRow({ provider, coverage, metrics }: {
  provider: DashboardSource; coverage: SourceCoverage; metrics: DashboardStat[];
}) {
  const { Icon, name } = providerLabels[provider];
  const attention = ["unavailable", "stale", "degraded"].includes(coverage.state);
  return <li className="flex gap-3 py-4">
    <Icon className="mt-1 shrink-0 text-[var(--text-muted)]" size={15} aria-hidden="true"/>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="text-sm font-medium">{name}</span>
        <span className={`text-xs ${attention ? "text-[var(--amber-text)]" : "text-[var(--text-muted)]"}`}>{coverageLabels[coverage.state]}</span>
      </div>
      {coverage.repositoryScope && <p className="mt-1 text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{coverage.repositoryScope}</p>}
      <div className="flex flex-wrap gap-x-4">{metrics.map(stat => <Metric key={stat.id} stat={stat}/>)}</div>
      {coverage.lastSyncedAt && <p className="mt-1 text-xs text-[var(--text-muted)]">Last sync <time dateTime={coverage.lastSyncedAt}>{formatUpdatedAt(coverage.lastSyncedAt)}</time></p>}
      {attention && <p className="mt-1 text-xs text-[var(--text-muted)]">Check the connection before relying on this source.</p>}
    </div>
  </li>;
}

export function ProjectOverview({ data }: { data: DashboardData }) {
  const decisions = data.changes.filter(needsDecision);
  const other = data.changes.filter(change => !needsDecision(change));
  const metrics = data.stats.filter(stat => !stat.source || stat.source === "team" || stat.source === "system");
  const headings = "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 border-b border-[var(--desk-rule)] pb-3";
  return <div className="mt-9 grid min-w-0 gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
    <section aria-labelledby="dashboard-changes">
      <div className={headings}>
        <h2 className="text-lg font-medium" id="dashboard-changes">Recent changes</h2>
        <Link className="desk-link" to="/truth-inbox">Open Truth Inbox <ArrowUpRight size={14} aria-hidden="true"/></Link>
      </div>
      {data.changes.length === 0 ? (
        <div className="py-5">
          <p className="font-medium">No recent review items.</p>
          <p className="mt-2 max-w-[46ch] text-sm leading-relaxed text-[var(--text-muted)]">Add a project brief, then ask Socrates which requirements it describes. You can check the original passage before proposing a change.</p>
          <Link className="desk-primary mt-5" to="/memory?view=sources"><FilePlus2 size={15} aria-hidden="true"/>Add documents</Link>
        </div>
      ) : (
        <div className="[&>*+*]:border-t [&>*+*]:border-[var(--desk-rule)]">
          {[...decisions, ...other].map(change => <ChangeRow key={change.id} change={change}/>)}
        </div>
      )}
      <Link to="/timeline" className="desk-link mt-2">Open decision log <ArrowUpRight size={14} aria-hidden="true"/></Link>
    </section>
    <section aria-labelledby="dashboard-coverage">
      <div className={headings}>
        <h2 className="text-lg font-medium" id="dashboard-coverage">Source coverage</h2>
        <Link className="desk-link" to="/settings#integrations">Integrations <ArrowUpRight size={14} aria-hidden="true"/></Link>
      </div>
      <ul className="[&>*+*]:border-t [&>*+*]:border-[var(--desk-rule)]">
        {(["github", "slack", "google_drive"] as const).map(provider => <SourceRow key={provider}
          provider={provider} coverage={data.coverage?.[provider] ?? { state: "unknown", lastSyncedAt: null }}
          metrics={data.stats.filter(stat => stat.source === provider)}/>)}
      </ul>
      {metrics.length > 0 && <div className="flex flex-wrap items-center gap-x-3 border-t border-[var(--desk-rule)] py-3">
        <Users aria-hidden="true" size={15} className="text-[var(--text-muted)]"/>
        {metrics.map(stat => <Metric key={stat.id} stat={stat}/>)}
      </div>}
    </section>
  </div>;
}
