import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {copyText} from '../lib/clipboard';
import {isDesktop} from '../lib/desktop';
import { Link } from "react-router-dom";
import { safeExternalUrl } from "../lib/socratesPresentation";
import { AlertTriangle, CheckCircle2, CircleDashed, Clipboard, Download, ExternalLink, HeartPulse, RefreshCw, Rocket, ShieldCheck, Sparkles, Workflow } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { useToastStore } from "../components/ui/Toaster";
import { McpAgentSetup } from "../components/delivery/McpAgentSetup";
import {
  generateAgentPostflight,
  generateAgentPreflight,
  generateWeeklyBrief,
  getDeliveryOverview,
  readAgentPack,
  type AgentPreflight,
  type BriefItem,
  type ContextHealthComponent,
  type DeliveryOverview,
  type ReleaseTruthItem,
  type WeeklyBrief
} from "../lib/api/delivery";

type Busy = "refresh" | "brief" | "preflight" | `postflight:${string}` | null;

export function DeliveryPage() {
  const { activeProject, user } = useAuth();
  if (!activeProject?.id) return null;
  // Keep drafts, pending actions and copied packs in the initiating scope.
  // Remount before rendering any previous project's data in the new scope.
  const internal = (activeProject.projectRole === "manager" || activeProject.projectRole === "dev") &&
    (user?.workspaceRoleDefault === "manager" || user?.workspaceRoleDefault === "dev") &&
    !!user.orgId && user.orgId === activeProject.organizationId;
  return <ProjectDelivery key={JSON.stringify([user?.id, user?.orgId, user?.workspaceRoleDefault, activeProject.id, activeProject.organizationId, activeProject.projectRole])}
    projectId={activeProject.id} actorUserId={internal ? user?.id : undefined} />;
}

function ProjectDelivery({ projectId, actorUserId }: { projectId: string; actorUserId?: string }) {
  const { add } = useToastStore();
  const session = useRef<AbortController | null>(null);
  const toast: typeof add = (message, type) => {
    if (session.current && !session.current.signal.aborted) add(message, type);
  };
  const [overview, setOverview] = useState<DeliveryOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [targetAgent, setTargetAgent] = useState<"codex" | "claude" | "cursor">("codex");
  const [preflight, setPreflight] = useState<AgentPreflight | null>(null);
  const [postflight, setPostflight] = useState<{ runId: string; summary: string; scoreLabel: string; recommendation: string; findings: Array<{ summary: string; severity: string }> } | null>(null);

  const pending = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    void checkedOverview(projectId, false, controller.signal)
      .then(data => { if (!controller.signal.aborted) setOverview(data); })
      .catch(caught => { if (!controller.signal.aborted) setError(messageOf(caught, "Delivery intelligence could not be loaded.")); });
    return () => {
      controller.abort();
      pending.current?.abort();
    };
  }, [projectId]);

  function invalidate(message: string) {
    pending.current?.abort();
    pending.current = null;
    setBusy(null);
    setOverview(null);
    setPreflight(null);
    setPostflight(null);
    setTaskPrompt("");
    setError(message);
  }

  // A check of one part of Delivery can invalidate all previously read evidence.
  // Unmount previews and setup while checking, abort their reads, and never
  // publish a pending result after its workspace or inputs are gone.
  async function verify(action: NonNullable<Busy>, failure: string, work: (signal: AbortSignal) => Promise<void>) {
    if (pending.current || !session.current || session.current.signal.aborted) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(action);
    try {
      await work(request.signal);
    } catch {
      if (!request.signal.aborted) invalidate(failure);
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(null);
      }
    }
  }

  function editTask() {
    if (busy === "preflight") {
      pending.current?.abort();
      pending.current = null;
      setBusy(null);
    }
    setPreflight(null);
  }

  const refresh = () => verify("refresh", "Delivery could not be verified. Check your access and try again.", async signal => {
    setOverview(null);
    setPreflight(null);
    setPostflight(null);
    setError(null);
    const data = await checkedOverview(projectId, true, signal);
    if (!signal.aborted) setOverview(data);
  });

  const buildBrief = () => verify("brief", "Weekly brief could not be verified. Check your access and try again.", async signal => {
    const brief = await generateWeeklyBrief(projectId);
    if (signal.aborted) return;
    setOverview(current => current ? { ...current, weeklyBrief: brief } : current);
    toast("Weekly brief saved.", "success");
  });

  const runPreflight = () => {
    if (taskPrompt.trim().length < 4) return;
    return verify("preflight", "Agent Preflight could not be verified. Check your access and try again.", async signal => {
      setPreflight(null);
      const result = await generateAgentPreflight(projectId, { taskPrompt: taskPrompt.trim(), targetAgent, budgetPreset: "normal" });
      if (signal.aborted) return;
      setPreflight(result);
      toast(result.ready ? "Agent Preflight is ready." : "Agent Preflight found decisions or safety gaps.", result.ready ? "success" : "info");
    });
  };

  const runPostflight = (runId: string) => verify(`postflight:${runId}`, "Agent Postflight could not be verified. Check your access and try again.", async signal => {
    setPostflight(null);
    const result = await generateAgentPostflight(projectId, runId);
    if (signal.aborted) return;
    const fresh = await checkedOverview(projectId, true, signal);
    if (signal.aborted) return;
    // A successful refresh can omit an archived run or a review whose
    // sources were just withdrawn. Treat that as lost access to its findings.
    const review = fresh.recentAgentRuns.find(row => row.id === runId)?.review;
    if (!review || review.summary !== result.review.summary || review.scoreLabel !== result.review.scoreLabel ||
        review.recommendation !== result.review.recommendation) throw new Error("Postflight changed");
    setOverview(fresh);
    setPostflight({ runId, summary: review.summary, scoreLabel: review.scoreLabel, recommendation: review.recommendation, findings: result.review.findings });
    toast("Agent Postflight completed. Accepted truth was not changed.", "success");
  });

  const editorSetup = <McpAgentSetup projectId={projectId} actorUserId={actorUserId}
    packId={busy || !overview || !actorUserId ? null : preflight?.contextPack.id ?? null} targetAgent={targetAgent} toast={toast} />;

  if (!overview && !error) return <div className="flex h-full items-center justify-center" role="status"><p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--text-muted)]">Loading delivery…</p></div>;
  if (!overview) return <div className="mx-auto h-full max-w-3xl overflow-y-auto px-5 py-6"><div className="max-w-md rounded-xl border border-[rgba(200,74,74,0.35)] bg-[rgba(200,74,74,0.05)] p-5 text-center" role="alert"><AlertTriangle className="mx-auto text-[#C84A4A]" size={20} /><p className="mt-2 text-sm text-[var(--text-default)]">{error}</p><button type="button" onClick={() => void refresh()} className="mt-3 rounded-lg border border-[var(--border-soft)] px-3 py-2 text-xs text-[var(--text-default)]">Try again</button></div>{editorSetup}</div>;

  return (
    <div className="h-full overflow-y-auto bg-[var(--bg)] px-4 py-5 sm:px-7 lg:px-10" aria-labelledby="delivery-heading">
      <div className="mx-auto max-w-6xl pb-12">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div><p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--terracotta-text)]">Decision to delivery</p><h1 id="delivery-heading" className="mt-1 text-2xl font-semibold text-[var(--text-default)]">Delivery Control</h1><p className="mt-1 max-w-2xl text-xs leading-5 text-[var(--text-muted)]">Track decisions, implementation and release readiness.</p></div>
          <button type="button" disabled={Boolean(busy)} onClick={() => void refresh()} className="flex items-center gap-1.5 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-default)] disabled:opacity-50"><RefreshCw size={13} className={busy === "refresh" ? "animate-spin" : ""} aria-hidden="true" />Refresh</button>
        </header>

        <ContextHealthPanel overview={overview} />
        <ReleaseTruthPanel overview={overview} />
        <WeeklyBriefPanel brief={overview.weeklyBrief} busy={busy === "brief"} onGenerate={() => void buildBrief()} />
        <AgentPreflightPanel projectId={projectId} taskPrompt={taskPrompt} targetAgent={targetAgent} result={busy ? null : preflight} busy={busy === "preflight"} onPrompt={value => { setTaskPrompt(value); editTask(); }} onAgent={value => { setTargetAgent(value); editTask(); }} onRun={() => void runPreflight()} onUnavailable={() => invalidate("This context pack could not be verified. Check your access and try again.")} toast={toast} />
        {editorSetup}
        <AgentPostflightPanel overview={overview} busy={busy} result={postflight} onRun={(runId) => void runPostflight(runId)} />

        <p className="mt-5 text-center font-mono text-[9px] uppercase tracking-[0.08em] text-[var(--text-faint)]">Authoritative projection generated {new Date(overview.generatedAt).toLocaleString()}{overview.cached ? " · cached briefly for speed" : ""}</p>
      </div>
    </div>
  );
}

function ContextHealthPanel({ overview }: { overview: DeliveryOverview }) {
  const health = overview.contextHealth;
  return <section className="mt-5 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-4" aria-labelledby="context-health-heading">
    <div className="flex flex-wrap items-start justify-between gap-3"><div className="flex items-start gap-2"><HeartPulse size={17} className="mt-0.5 text-[var(--terracotta-text)]" aria-hidden="true" /><div><h2 id="context-health-heading" className="text-base font-semibold text-[var(--text-default)]">Context Health</h2><p className="mt-1 text-xs text-[var(--text-muted)]">Separate evidence-backed components—never an opaque AI score.</p></div></div><StateBadge state={health.state} /></div>
    <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">{health.components.map((item) => <HealthCard key={item.key} item={item} />)}</div>
    <Limitations items={health.limitations} />
  </section>;
}

function HealthCard({ item }: { item: ContextHealthComponent }) {
  const destination = targetHref(item.openTarget);
  return <article className="rounded-lg border border-[var(--border-soft)] bg-[var(--bg-inset)] p-3"><div className="flex items-center justify-between gap-2"><h3 className="text-xs font-semibold text-[var(--text-default)]">{item.label}</h3><StateDot state={item.state} /></div><p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{item.summary}</p>{item.detail.length ? <ul className="mt-2 list-disc space-y-1 pl-4 text-[10px] leading-4 text-[var(--text-muted)]">{item.detail.slice(0, 4).map((line) => <li key={line}>{line}</li>)}</ul> : null}{destination ? <TargetLink href={destination} label="Open evidence" subject={item.label} /> : null}</article>;
}

function ReleaseTruthPanel({ overview }: { overview: DeliveryOverview }) {
  const release = overview.releaseTruth;
  const groups = useMemo(() => [
    ["Accepted changes", release.acceptedChanges],
    ["Implementation evidence", release.implementationEvidence],
    ["Unresolved decisions", release.unresolvedDecisions],
    ["Missing tests", release.missingTests],
    ["Unsafe areas", release.unsafeAreas],
    ["Stale agent context", release.staleAgentContext],
    ["Deployment evidence", release.deploymentEvidence]
  ] as Array<[string, ReleaseTruthItem[]]>, [release]);
  const assessedTarget = release.assessedRevision && release.assessedRepository && release.assessedEnvironment ? `Assessing ${release.assessedRepository}@${release.assessedRevision} in ${release.assessedEnvironment}.` : "No assessable production revision is recorded.";
  return <section className="mt-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-4" aria-labelledby="release-truth-heading"><div className="flex flex-wrap items-start justify-between gap-3"><div className="flex items-start gap-2"><Rocket size={17} className="mt-0.5 text-[var(--terracotta-text)]" aria-hidden="true" /><div><h2 id="release-truth-heading" className="text-base font-semibold text-[var(--text-default)]">Release Truth</h2><p className="mt-1 text-xs text-[var(--text-muted)]">What is approved, evidenced, unresolved, unsafe, tested, and deployed.</p></div></div><StateBadge state={release.readiness === "ready" ? "healthy" : release.readiness === "blocked" ? "blocked" : "attention"} label={release.readiness.replace(/_/g, " ")} /></div><p className="mt-3 rounded-lg bg-[var(--bg-inset)] p-3 text-xs text-[var(--text-muted)]">{release.summary}</p><p className="mt-2 font-mono text-[9px] text-[var(--text-muted)]">{assessedTarget} Scope: {release.assessmentScope}</p>{release.blockers.length ? <div className="mt-3 rounded-lg border border-[var(--amber-text)]/20 bg-[var(--tint-amber)] p-3"><p className="font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--amber-text)]">Release blockers</p><BulletList items={release.blockers} /></div> : null}<div className="mt-3 grid gap-3 md:grid-cols-2">{groups.map(([label, items]) => <ReleaseGroup key={label} label={label} items={items} />)}</div><Limitations items={release.limitations} /></section>;
}

function ReleaseGroup({ label, items }: { label: string; items: ReleaseTruthItem[] }) {
  return <details className="rounded-lg border border-[var(--border-soft)] bg-[var(--bg-inset)] p-3" open={label === "Unresolved decisions" || label === "Deployment evidence"}><summary className="cursor-pointer text-xs font-semibold text-[var(--text-default)]">{label} <span className="font-mono text-[9px] text-[var(--text-muted)]">({items.length})</span></summary>{items.length ? <div className="mt-2 space-y-2">{items.map((item) => <EvidenceRow key={item.id} item={item} />)}</div> : <p className="mt-2 text-[11px] text-[var(--text-muted)]">No persisted record in this category.</p>}</details>;
}

function EvidenceRow({ item }: { item: ReleaseTruthItem }) {
  const href = targetHref(item.openTarget);
  return <div className="rounded-md bg-[var(--bg-elevated)] p-2.5"><div className="flex items-start justify-between gap-2"><p className="text-xs font-medium text-[var(--text-default)]">{item.label}</p>{href ? <TargetLink href={href} label="Open" subject={item.label} compact /> : null}</div><p className="mt-1 text-[11px] leading-4 text-[var(--text-muted)]">{item.detail}</p><p className="mt-2 font-mono text-[8px] uppercase text-[var(--text-muted)]">{item.status.replace(/_/g, " ")}{item.occurredAt ? ` · ${new Date(item.occurredAt).toLocaleString()}` : ""}</p></div>;
}

function WeeklyBriefPanel({ brief, busy, onGenerate }: { brief: WeeklyBrief | null; busy: boolean; onGenerate: () => void }) {
  const sections: Array<[string, BriefItem[]]> = brief ? [["What changed", brief.content.whatChanged], ["Approved", brief.content.approved], ["Rejected", brief.content.rejected], ["Implemented", brief.content.implemented], ["Blocked", brief.content.blocked], ["Needs a decision", brief.content.needsDecision], ["Possible drift", brief.content.possibleDrift], ["Missing evidence", brief.content.missingEvidence]] : [];
  return <section className="mt-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-4" aria-labelledby="weekly-brief-heading"><div className="flex flex-wrap items-start justify-between gap-3"><div className="flex items-start gap-2"><Sparkles size={17} className="mt-0.5 text-[var(--terracotta-text)]" aria-hidden="true" /><div><h2 id="weekly-brief-heading" className="text-base font-semibold text-[var(--text-default)]">Weekly executive brief</h2><p className="mt-1 text-xs text-[var(--text-muted)]">A source-openable summary for the current project week.</p></div></div><button type="button" disabled={busy} onClick={onGenerate} className="rounded-lg bg-[var(--terracotta)] px-3 py-2 text-xs text-white disabled:opacity-50">{busy ? "Generating…" : brief ? "Regenerate brief" : "Generate brief"}</button></div>{brief ? <><p className="mt-3 font-mono text-[9px] uppercase tracking-[0.08em] text-[var(--text-muted)]">{brief.weekStart} to {brief.weekEnd} · saved {new Date(brief.generatedAt).toLocaleString()}</p><div className="mt-3 grid gap-3 md:grid-cols-2">{sections.map(([label, items]) => <details key={label} className="rounded-lg bg-[var(--bg-inset)] p-3"><summary className="cursor-pointer text-xs font-semibold text-[var(--text-default)]">{label} ({items.length})</summary>{items.length ? <div className="mt-2 space-y-2">{items.map((item) => <BriefRow key={item.id} item={item} />)}</div> : <p className="mt-2 text-[11px] text-[var(--text-muted)]">Nothing recorded this week.</p>}</details>)}</div><Limitations items={brief.content.limitations} /></> : <p className="mt-3 rounded-lg bg-[var(--bg-inset)] p-3 text-xs text-[var(--text-muted)]">Generate a summary of this week’s changes.</p>}</section>;
}

function BriefRow({ item }: { item: BriefItem }) { const href = targetHref(item.openTarget); return <div className="rounded-md bg-[var(--bg-elevated)] p-2.5"><div className="flex justify-between gap-2"><p className="text-xs font-medium text-[var(--text-default)]">{item.sourceLabel}</p>{href ? <TargetLink href={href} label="Source" subject={item.sourceLabel} compact /> : null}</div><p className="mt-1 text-[11px] leading-4 text-[var(--text-muted)]">{item.statement}</p></div>; }

function AgentPreflightPanel({ projectId, taskPrompt, targetAgent, result, busy, onPrompt, onAgent, onRun, onUnavailable, toast }: { projectId: string; taskPrompt: string; targetAgent: "codex" | "claude" | "cursor"; result: AgentPreflight | null; busy: boolean; onPrompt: (value: string) => void; onAgent: (value: "codex" | "claude" | "cursor") => void; onRun: () => void; onUnavailable: () => void; toast: (message: string, kind: "success" | "error" | "info") => void }) {
  return <section id="agent-preflight" className="mt-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-4" aria-labelledby="agent-preflight-heading">
    <div className="flex items-start gap-2"><ShieldCheck size={17} className="mt-0.5 text-[var(--terracotta-text)]" aria-hidden="true" /><div><h2 id="agent-preflight-heading" className="text-base font-semibold text-[var(--text-default)]">Agent Preflight</h2><p className="mt-1 text-xs text-[var(--text-muted)]">Prepare approved context and tests for your agent.</p></div></div>
    <label className="mt-4 block text-[10px] uppercase tracking-[0.08em] text-[var(--text-muted)]">Implementation task<textarea readOnly={busy} value={taskPrompt} onChange={(event) => onPrompt(event.target.value)} maxLength={6000} placeholder="Describe the exact task the agent should implement…" className="mt-1 min-h-24 w-full rounded-lg border border-[var(--border-soft)] bg-[var(--bg-inset)] p-3 text-sm text-[var(--text-default)] outline-none focus:border-[var(--terracotta)]" /></label>
    <div className="mt-3 flex flex-wrap items-end gap-3"><label className="text-[10px] uppercase tracking-[0.08em] text-[var(--text-muted)]">Target agent<select disabled={busy} value={targetAgent} onChange={(event) => onAgent(event.target.value as "codex" | "claude" | "cursor")} className="mt-1 block rounded-lg border border-[var(--border-soft)] bg-[var(--bg-inset)] px-3 py-2 text-xs text-[var(--text-default)]"><option value="codex">Codex</option><option value="claude">Claude</option><option value="cursor">Cursor</option></select></label><button type="button" disabled={busy || taskPrompt.trim().length < 4} onClick={onRun} className="rounded-lg bg-[var(--terracotta)] px-4 py-2.5 text-xs text-white disabled:opacity-50">{busy ? "Building preflight…" : "Build preflight"}</button></div>
    {result ? <div className="mt-4 rounded-lg bg-[var(--bg-inset)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><div><p className="text-xs font-semibold text-[var(--text-default)]">{result.ready ? "Task ready for an AI agent" : "Task is not ready yet"}</p><p className="mt-1 text-[11px] text-[var(--text-muted)]">{result.contextPack.title} · {result.contextPack.evidenceCount} evidence records</p><p className="mt-1 font-mono text-[9px] text-[var(--text-faint)]">Pack ID: {result.contextPack.id}</p></div><StateBadge state={result.ready ? "healthy" : result.readinessLabel === "blocked" ? "blocked" : "attention"} label={result.readinessLabel.replace(/_/g, " ")} /></div>
      {result.blockers.length ? <div className="mt-3 rounded-lg border border-[var(--amber-text)]/20 bg-[var(--tint-amber)] p-3"><p className="font-mono text-[9px] uppercase text-[var(--amber-text)]">Resolve before implementation</p><BulletList items={result.blockers} /><div className="mt-3 flex flex-wrap gap-3"><TargetLink href="/truth-inbox" label="Review in Truth Inbox" /><TargetLink href="/memory" label="Add current truth or acceptance criteria" /><TargetLink href="/chat" label="Ask Socrates" /></div></div> : null}
      <div className="mt-3 grid gap-3 md:grid-cols-2"><ResultList title="Current accepted truth" items={result.currentAcceptedTruth} emptyText="No accepted Product Brain truth matches this task yet." /><ResultList title="Technical constraints" items={result.technicalConstraints} emptyText="No task-specific technical constraints are recorded." /><ResultList title="Known conflicts" items={result.knownConflicts} emptyText="No unresolved conflict is linked to this task." /><ResultList title="Required tests" items={result.requiredTests} emptyText="No task-specific acceptance or test requirement is recorded." /><ResultList title="Implementation boundaries" items={result.implementationBoundaries} emptyText="No additional implementation boundary is recorded." /><ResultList title="Open questions" items={result.openQuestions} emptyText="No additional open question is recorded." /></div>
      <div className="mt-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-3"><p className="text-xs font-semibold text-[var(--text-default)]">Give this exact pack to {agentLabel(targetAgent)}</p><p className="mt-1 text-[11px] leading-4 text-[var(--text-muted)]">Connect {agentLabel(targetAgent)} to Orchestra MCP, then call <span className="font-mono text-[10px] text-[var(--text-default)]">orchestra.get_context_pack</span> with project <span className="font-mono text-[10px]">{projectId}</span> and pack <span className="font-mono text-[10px]">{result.contextPack.id}</span>. After implementation, record the run through <span className="font-mono text-[10px] text-[var(--text-default)]">orchestra.record_agent_run</span> so Postflight can review the evidence.</p>
        <PackActions key={result.contextPack.id} projectId={projectId} taskPrompt={taskPrompt.trim()}
          agent={targetAgent} result={result} onUnavailable={onUnavailable} toast={toast} />
      </div>
    </div> : null}
  </section>;
}

function AgentPostflightPanel({ overview, busy, result, onRun }: { overview: DeliveryOverview; busy: Busy; result: { runId: string; summary: string; scoreLabel: string; recommendation: string; findings: Array<{ summary: string; severity: string }> } | null; onRun: (runId: string) => void }) {
  return <section className="mt-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-4" aria-labelledby="agent-postflight-heading"><div className="flex items-start gap-2"><Workflow size={17} className="mt-0.5 text-[var(--terracotta-text)]" aria-hidden="true" /><div><h2 id="agent-postflight-heading" className="text-base font-semibold text-[var(--text-default)]">Agent Postflight</h2><p className="mt-1 text-xs text-[var(--text-muted)]">Review recorded files, requirements, tests, assumptions, documentation, risks, and product drift after an agent finishes.</p></div></div>{overview.recentAgentRuns.length ? <div className="mt-4 space-y-2">{overview.recentAgentRuns.map((run) => <article key={run.id} className="rounded-lg bg-[var(--bg-inset)] p-3"><div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-semibold text-[var(--text-default)]">{run.title}</p><p className="mt-1 font-mono text-[9px] uppercase text-[var(--text-muted)]">{run.status.replace(/_/g, " ")} · {run.provider ?? "agent"}{run.testStatus ? ` · tests ${run.testStatus}` : ""}</p>{run.prUrl ? <a href={run.prUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-[10px] text-[var(--terracotta-text)]">Open PR <ExternalLink size={10} aria-hidden="true" /></a> : run.commitSha ? <p className="mt-2 font-mono text-[9px] text-[var(--text-muted)]">{run.commitSha.slice(0, 12)}</p> : null}</div><div className="flex items-center gap-2">{run.review ? <StateBadge state={run.review.needsFollowUp ? "attention" : "healthy"} label={run.review.scoreLabel.replace(/_/g, " ")} /> : null}<button type="button" disabled={Boolean(busy)} onClick={() => onRun(run.id)} className="rounded-lg border border-[var(--border-soft)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-default)] disabled:opacity-50">{busy === `postflight:${run.id}` ? "Reviewing…" : run.review ? "Refresh review" : "Run postflight"}</button></div></div>{run.review && result?.runId !== run.id ? <p className="mt-2 text-[11px] leading-4 text-[var(--text-muted)]">{run.review.summary}</p> : null}{result?.runId === run.id ? <div className="mt-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-3"><p className="text-xs font-medium text-[var(--text-default)]">{result.scoreLabel.replace(/_/g, " ")} · {result.recommendation.replace(/_/g, " ")}</p><p className="mt-1 text-[11px] text-[var(--text-muted)]">{result.summary}</p><BulletList items={result.findings.map((finding) => `${finding.severity}: ${finding.summary}`)} /></div> : null}</article>)}</div> : <p className="mt-3 rounded-lg bg-[var(--bg-inset)] p-3 text-xs text-[var(--text-muted)]">No agent run is recorded yet. Build a Preflight context pack, record the agent run through MCP or the agent-run API, then return here for Postflight.</p>}<p className="mt-3 text-[10px] text-[var(--text-muted)]">Postflight output remains implementation evidence. It never becomes accepted truth automatically.</p></section>;
}

function ResultList({ title, items, emptyText }: { title: string; items: string[]; emptyText: string }) { return <div className="rounded-lg bg-[var(--bg-elevated)] p-3"><p className="font-mono text-[9px] uppercase tracking-[0.08em] text-[var(--text-muted)]">{title} ({items.length})</p>{items.length ? <BulletList items={items} /> : <p className="mt-2 text-[11px] text-[var(--text-muted)]">{emptyText}</p>}</div>; }
function BulletList({ items }: { items: string[] }) { return <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px] leading-4 text-[var(--text-muted)]">{items.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ul>; }
function Limitations({ items }: { items: string[] }) { return <details className="mt-3"><summary className="cursor-pointer text-[10px] uppercase tracking-[0.08em] text-[var(--text-muted)]">Safeguards and limitations ({items.length})</summary><BulletList items={items} /></details>; }
function StateBadge({ state, label }: { state: "healthy" | "attention" | "blocked" | "unknown"; label?: string }) { const classes = state === "healthy" ? "bg-[var(--tint-teal)] text-[var(--teal-text)]" : state === "attention" ? "bg-[var(--tint-amber)] text-[var(--amber-text)]" : state === "blocked" ? "bg-[rgba(200,74,74,0.08)] text-[#C84A4A]" : "bg-[var(--bg-inset)] text-[var(--text-muted)]"; return <span className={`rounded-full px-2.5 py-1 font-mono text-[9px] uppercase tracking-[0.08em] ${classes}`}>{label ?? state}</span>; }
function StateDot({ state }: { state: "healthy" | "attention" | "blocked" | "unknown" }) { return state === "healthy" ? <CheckCircle2 size={13} className="text-[var(--teal-text)]" aria-label="Healthy" /> : state === "blocked" ? <AlertTriangle size={13} className="text-[#C84A4A]" aria-label="Blocked" /> : state === "attention" ? <AlertTriangle size={13} className="text-[var(--amber-text)]" aria-label="Needs attention" /> : <CircleDashed size={13} className="text-[var(--text-muted)]" aria-label="Unknown" />; }
function TargetLink({ href, label, subject, compact = false }: {
  href: string; label: string; subject?: string; compact?: boolean
}) {
  const classes = `${compact ? "mt-0" : "mt-2"} inline-flex min-h-6 shrink-0 items-center gap-1 rounded px-1 text-xs text-[var(--terracotta-text)] underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2`;
  const name = subject ? label + " " + subject : label;
  if (/^https?:\/\//.test(href)) {
    return <a href={href} target="_blank" rel="noreferrer" className={classes} aria-label={name + " (opens in a new tab)"}>
      {label}<ExternalLink size={12} aria-hidden="true" />
    </a>;
  }
  return <Link to={href} className={classes} aria-label={name}>{label}</Link>;
}
function targetHref(target: { targetType: string; targetRef: Record<string, unknown> } | null) {
  if (!target) return null;
  const { targetType, targetRef } = target;
  if (targetType === "external_url") {
    const safe = safeExternalUrl(targetRef.url);
    if (!safe) return null;
    const url = new URL(safe);
    return url.username || url.password ? null : safe;
  }
  if (targetType === "change_proposal" && typeof targetRef.proposalId === "string") return `/truth-inbox/${encodeURIComponent(`proposal:${targetRef.proposalId}`)}`;
  if (targetType === "fde_finding" && typeof targetRef.findingId === "string" && targetRef.findingId.trim()) {
    return `/truth-inbox/${encodeURIComponent(`fde:${targetRef.findingId}`)}`;
  }
  if (["truth_inbox", "fde_finding"].includes(targetType)) return "/truth-inbox";
  if (["memory", "product_brain"].includes(targetType)) return "/memory";
  if (["integrations", "settings"].includes(targetType)) return "/settings";
  if (targetType === "socrates") return "/chat";
  if (["agent_context", "agent_context_pack", "agent_run"].includes(targetType)) return "/delivery#agent-preflight";
  return null;
}
function agentLabel(agent: "codex" | "claude" | "cursor") { return agent === "codex" ? "Codex" : agent === "claude" ? "Claude" : "Cursor"; }
type PackAction = "copy" | "download" | "preview";

function PackActions({ projectId, taskPrompt, agent, result, onUnavailable, toast }: {
  projectId: string; taskPrompt: string; agent: "codex" | "claude" | "cursor"; result: AgentPreflight;
  onUnavailable: () => void; toast: (message: string, kind: "success" | "error") => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<string>();
  // The parent removes this component when the user, role, project, task or agent changes.
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const { id, bodyMarkdown } = result.contextPack;

  async function perform(action: PackAction) {
    if (pending.current) return;
    if (action === "preview" && preview) { setPreview(undefined); return; }
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setChecking(true);
    try {
      const pack = await readAgentPack(projectId, id, signal);
      if (signal.aborted) return;
      if (pack.requiresRefresh || pack.id !== id || pack.status !== "active" || pack.taskPrompt !== taskPrompt ||
          pack.targetAgent?.kind !== agent || !pack.bodyMarkdown?.trim() || pack.bodyMarkdown !== bodyMarkdown) {
        throw new Error("Pack changed");
      }
      if (action === "preview") { setPreview(pack.bodyMarkdown); return; }
      const text = agentHandoff(result, projectId, agent, pack.bodyMarkdown);
      try {
        if (action === "copy") {
          await copyText(text);
          if (!signal.aborted) toast(`Exact ${agentLabel(agent)} context pack copied.`, "success");
        } else if (isDesktop()) {
          // Native save checks the pack again in the trusted main process.
          const bridge = window.orchestra as typeof window.orchestra & {
            downloadPreflight?: (project: string, pack: string, bodySha256: string) => Promise<{ ok: boolean }>;
          };
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pack.bodyMarkdown));
          if (signal.aborted) return;
          const bodySha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
          if (!(await bridge?.downloadPreflight?.(projectId, id, bodySha256))?.ok) throw new Error("Native save failed");
        } else {
          const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
          try {
            const link = document.createElement("a");
            link.href = url;
            link.download = `orchestra-preflight-${id}.md`;
            link.click();
          } finally { URL.revokeObjectURL(url); }
        }
      } catch {
        if (signal.aborted) return;
        toast(action === "copy" ? "The context pack could not be copied." : "The context pack could not be saved.", "error");
        // The native save rechecks access and returns the same failure for
        // denied sources and storage errors. Neither confirms the pack.
        if (action === "download" && isDesktop()) onUnavailable();
      }
    } catch {
      if (signal.aborted) return;
      toast("Could not verify this exact context pack. Check your access and build preflight again.", "error");
      onUnavailable();
    } finally {
      pending.current = null;
      if (!signal.aborted) setChecking(false);
    }
  }

  return <>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <button type="button" className="desk-secondary" disabled={checking} onClick={() => void perform("copy")}>
        <Clipboard size={12} aria-hidden="true" />Copy for {agentLabel(agent)}
      </button>
      <button type="button" className="desk-secondary" disabled={checking} onClick={() => void perform("download")}>
        <Download size={12} aria-hidden="true" />Download Markdown
      </button>
      <button type="button" className="desk-secondary" aria-expanded={!!preview} disabled={checking} onClick={() => void perform("preview")}>
        {preview ? "Close generated context pack" : "Open generated context pack"}
      </button>
      {checking && <span role="status" className="text-xs text-[var(--text-muted)]">Checking access…</span>}
    </div>
    {preview && <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg p-3 font-mono text-xs text-[var(--text-default)]">{preview}</pre>}
  </>;
}

function agentHandoff(result: AgentPreflight, projectId: string, agent: "codex" | "claude" | "cursor", body: string) { return [`# Orchestra Agent Preflight for ${agentLabel(agent)}`, "", `Project ID: ${projectId}`, `Context pack ID: ${result.contextPack.id}`, `Readiness: ${result.readinessLabel}`, "", "Retrieve the authoritative pack from Orchestra MCP before implementation:", `orchestra.get_context_pack({ projectId: \"${projectId}\", packId: \"${result.contextPack.id}\" })`, "", "After implementation, record files, tests, assumptions, limitations, commit/PR evidence, and this contextPackId through orchestra.record_agent_run so Orchestra Postflight can review the run.", "", body].join("\n"); }
async function checkedOverview(projectId: string, refresh: boolean, signal: AbortSignal) {
  const data = await getDeliveryOverview(projectId, refresh, signal);
  if (data.projectId !== projectId) throw new Error("Delivery returned a different project. Check your workspace and try again.");
  return data;
}

function messageOf(value: unknown, fallback: string) { return value instanceof Error && value.message ? value.message : fallback; }

export default DeliveryPage;
