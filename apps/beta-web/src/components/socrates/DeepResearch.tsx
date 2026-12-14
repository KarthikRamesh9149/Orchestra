import { AnimatePresence, motion } from "framer-motion";
import { Check, Minus, X } from "lucide-react";
import { flushSync } from "react-dom";
import { useEffect, useLayoutEffect, useId, useRef, useState, type MutableRefObject } from "react";
import { TbBrain, TbDownload, TbLock } from "react-icons/tb";
import { Link, useNavigate } from "react-router-dom";
import { useMotionPreference } from "../../hooks/useMotionPreference";
import { useAccessibleDialog } from "../../hooks/useAccessibleDialog";
import { safeMarkdownUrl } from "../../lib/socratesPresentation";
import { ApiError } from "../../lib/api/client";
import {
  addDeepResearchToMemory,
  cancelDeepResearchRun,
  downloadDeepResearchReport,
  getDeepResearchRun,
  getDeepResearchUsage,
  getResearchSourcePreview,
  setResearchActionCompletion,
  startDeepResearch,
  type DeepResearchResults as DeepResearchResultsData,
  type DeepResearchRun,
  type DeepResearchSourceKey,
  type DeepResearchUsage
} from "../../lib/api/research";

// ─── Types ────────────────────────────────────────────────────────────────────

export type DeepResearchPhase = "configure" | "starting" | "checking" | "running" | "paused" | "results"
  | "stopping" | "stop-unconfirmed" | "stopped" | "failed" | "error";
export const isResearchRunId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
type DeepOutputFormat = "Executive Summary" | "Full Report" | "Action Items Only";
type ReportDownloadFormat = "pdf" | "markdown";
type PrivacyMode = "internal_only" | "internal_plus_web";
type DisplayedReport = DeepResearchResultsData & { webNotice: string | null };
type SavedArtifact = Awaited<ReturnType<typeof addDeepResearchToMemory>>;
type ResearchStart = {
  projectId: string;
  controller: AbortController;
  receipt: Promise<DeepResearchRun>;
};
export type PendingResearchStart = MutableRefObject<ResearchStart | null>;

export function discardResearchStart(pending?: PendingResearchStart) {
  if (!pending?.current) return;
  pending.current.controller.abort();
  pending.current = null;
}

type ReportScope = {
  projectId: string;
  runId: string | null;
  controller: AbortController;
  poll?: AbortController;
  stopPending?: boolean;
  stopRequested?: boolean;
};
type ReportAccess = {
  signal: AbortSignal;
  onFailure: (error: unknown) => boolean;
};
const noAccess = "We can no longer verify access to this report. The report and source previews have been hidden.";
const providerNotice = "Requests already sent to a provider may still finish and incur charges.";
const denied = (error: unknown) => error instanceof ApiError && (
  [401, 403, 404, 409, 410].includes(error.status) || error.code === "source_access_changed"
);
const reportRefs = (source: DeepResearchResultsData["sources"][number]) =>
  Array.from(new Set([source.ref, ...(source.refs ?? [])].filter((ref): ref is string => !!ref && /^[EW][1-9]\d{0,2}$/.test(ref))));

// ─── Constants ────────────────────────────────────────────────────────────────

const RESEARCH_SOURCES: { key: DeepResearchSourceKey; label: string; detail: string; enabled: boolean }[] = [
  { key: "github", label: "GitHub", detail: "code activity and pull requests", enabled: false },
  { key: "slack", label: "Communications", detail: "connected message evidence", enabled: false },
  { key: "calendar", label: "Google Calendar", detail: "meetings and deadlines", enabled: false },
  { key: "docs", label: "Uploaded docs", detail: "project memory documents", enabled: true },
  { key: "decisions", label: "Recorded decisions", detail: "accepted decisions in this project", enabled: false }
];

const PROGRESS_LABELS: Record<string, string> = {
  queued: "Queued",
  retrieving_evidence: "Retrieving selected project evidence",
  evidence_ready: "Project evidence ready",
  searching_public_web: "Searching public web queries",
  preparing_synthesis: "Preparing the evidence pack",
  synthesizing_report: "Synthesizing the report",
  completed: "Complete",
  failed: "Failed"
};
const MAX_POLL_ATTEMPTS = 120;
const MAX_CONSECUTIVE_POLL_FAILURES = 4;

function webSearchProblem(capability: DeepResearchUsage["webSearch"]) {
  if (capability?.available === true && capability.reason === null) return null;
  switch (capability?.reason) {
    case "disabled": return "Public web search is turned off.";
    case "provider_unavailable": return "The public web search provider is unavailable.";
    case "pricing_unconfigured": return "Public web search needs a query budget that covers all planned searches.";
    default: return capability?.available === false
      ? "Public web search is unavailable." : "Public web search availability could not be verified.";
  }
}

function webSearchOutcome(run: DeepResearchRun) {
  switch (run.webSearchStatus) {
    case "not_requested": return "Public web search was off for this run.";
    case "used": return null; // The report already shows the web source count.
    case "no_results": return "Public web search returned no usable sources.";
    case "failed": return "Public web search failed.";
    default:
      // Older providers could return placeholder links and set webSearchUsed.
      // Only a recorded outcome confirms a completed public search.
      if (!run.webSearchRequested) return null;
      return run.webSearchUsed === true
        ? "This older report lists web references. Orchestra can’t verify that a public web search completed."
        : "Public web search was requested. Its outcome was not recorded.";
  }
}

function formatElapsed(totalSeconds: number) {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function severityStyle(severity: "HIGH" | "MEDIUM") {
  return severity === "HIGH"
    ? { color: "var(--red-text)", tint: "var(--tint-red)" }
    : { color: "var(--amber-text)", tint: "var(--tint-amber)" };
}

function ResearchSourceCard({ source, projectId, runId, access, cardId, refs }: {
  access: ReportAccess; cardId: string; refs: string[];
  source: DeepResearchResultsData["sources"][number]; projectId: string; runId: string;
}) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof getResearchSourcePreview>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const className = "rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-3 transition-colors hover:border-[var(--teal)]";
  const generic = source.href === "/memory" || source.href === "/timeline?source=github";
  const href = !generic && source.href ? safeMarkdownUrl(source.href) : null;
  const content = <><span className="block font-sans text-[13px] font-medium text-[var(--text-default)]">{source.label}</span><span className="mt-1 block font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-muted)]">{refs.length ? `${refs.join(" · ")} — ` : ""}{source.provider}</span></>;
  const show = async () => {
    if (open) { setOpen(false); return; }
    if (!refs[0] || access.signal.aborted) return;
    setOpen(true); setBusy(true); setError(null); setPreview(null);
    try {
      const evidence = await getResearchSourcePreview(projectId, runId, refs[0], access.signal);
      if (!access.signal.aborted) setPreview(evidence);
    } catch (caught) {
      if (!access.onFailure(caught)) setError(caught instanceof Error ? caught.message : "The cited source could not be opened.");
    } finally { if (!access.signal.aborted) setBusy(false); }
  };
  if (source.target && refs.length) return <div className={className}>
    <button id={cardId} type="button" aria-expanded={open} aria-busy={busy} className="w-full text-left" onClick={() => { if (!busy) void show(); }}>{content}</button>
    {open && (busy ? <p role="status" className="mt-2 text-xs text-[var(--text-muted)]">Opening source…</p>
      : error ? <p role="alert" className="mt-2 text-xs text-[var(--text-muted)]">{error}</p>
      : preview && <div className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{preview.detail && <p>{preview.detail}</p>}<p className="whitespace-pre-wrap break-words">{preview.text}</p></div>)}
  </div>;
  if (href) return href.startsWith("/")
    ? <Link id={cardId} to={href} className={className}>{content}</Link>
    : <a id={cardId} href={href} target="_blank" rel="noopener noreferrer" className={className}>{content}</a>;
  return <div id={cardId} tabIndex={-1} className={className}>{content}<p className="mt-2 text-xs text-[var(--text-muted)]">No exact source link is available.</p>
    {source.excerpt && <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{source.excerpt}</p>}</div>;
}

// ─── Results ──────────────────────────────────────────────────────────────────

function DeepResearchResults({
  access,
  results,
  stopRequested,
  projectId,
  runId,
  pendingAction,
  onToggleAction,
  onClose,
  onAddToMemory,
  onDownload,
  downloadFormat,
  onDownloadFormatChange,
  addingToMemory,
  downloading,
  savedArtifact,
  actionError,
  onOpenSaved
}: {
  access: ReportAccess;
  results: DisplayedReport;
  stopRequested: boolean;
  projectId: string;
  runId: string;
  pendingAction: string | null;
  onToggleAction: (actionId: string, completed: boolean) => void;
  onClose: () => void;
  onAddToMemory: () => void;
  onDownload: () => void;
  downloadFormat: ReportDownloadFormat;
  onDownloadFormatChange: (format: ReportDownloadFormat) => void;
  addingToMemory: boolean;
  downloading: boolean;
  savedArtifact: SavedArtifact | null;
  actionError: string | null;
  onOpenSaved: () => void;
}) {
  const reduceMotion = useMotionPreference();
  const s = results.stats;
  const prefix = useId();
  const ids = new Map<string, string | null>();
  for (const [index, source] of (results.sources ?? []).entries()) {
    for (const ref of reportRefs(source)) ids.set(ref, ids.has(ref) ? null : prefix + "-" + index);
  }
  const citation = (ref: string, inline: boolean) => {
    const id = ids.get(ref);
    if (!id) return <span key={ref}>{inline ? "[" + ref + " unavailable]" : ref + " unavailable"}</span>;
    return <button key={ref} type="button" aria-label={"Go to source " + ref} aria-controls={id}
      className={inline
        ? "mx-0.5 min-h-6 min-w-6 rounded px-0.5 font-mono text-xs text-[var(--teal-text)] underline underline-offset-2"
        : "min-h-7 min-w-8 rounded-md border border-[var(--border-soft)] px-2 text-[var(--teal-text)] hover:underline"}
      onClick={() => {
        const element = document.getElementById(id);
        element?.focus({ preventScroll: true });
        element?.scrollIntoView({ block: "center" });
      }}>{inline ? "[" + ref + "]" : ref}</button>;
  };

  // Preserve claim boundaries. A repeated citation in a later sentence needs its own jump.
  // Accept the same bracketed, comma/center-dot separated groups as researchAssertions.
  const inlineCitations = (text: string) => (text ?? "").split(/(\[[^\[\]]+\])/u)
    .map((part, index) => {
      if (index % 2 === 0) return part;
      if (!/^\[\s*[EW]\d+(?:\s*[,·]\s*[EW]\d+)*\s*\]$/iu.test(part)) {
        // Older reports may have used a private object identifier as the citation.
        if (/\b(?:chunk|section|message|thread|brain_node|brain_version|github_record|decision_record):[\w-]+|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/iu.test(part)) {
          return <span key={index}>[Source unavailable]</span>;
        }
        return part;
      }
      const refs = new Set(part.toUpperCase().match(/[EW]\d+/g));
      return <span key={index}>{Array.from(refs, ref => citation(ref, true))}</span>;
    });

  const references = (value: string) => {
    // Only current, validated E/W markers. Never expose legacy object IDs
    // or guess the target of an ambiguous reference.
    const refs = Array.from(new Set((value ?? "").split(/\s*·\s*/u).filter(ref => /^[EW][1-9]\d{0,2}$/.test(ref))));
    if (!refs.length) return null;
    return <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-xs text-[var(--text-muted)]">
      Sources
      {refs.map(ref => citation(ref, false))}
    </div>;
  };

  return (
    <div className="[overflow-wrap:anywhere]">
      <header className="flex flex-col items-start gap-4 border-b border-[var(--border-soft)] px-4 py-5 sm:px-7 lg:flex-row lg:justify-between lg:gap-5">
        <div>
          <h2 id="deep-research-dialog-title" className="pr-8 font-sans text-[22px] sm:text-[28px] font-medium leading-none text-[var(--text-default)]">Deep Research Complete</h2>
          {stopRequested && <p role="status" className="mt-2 text-[13px] text-[var(--text-default)]">Research finished before the stop was confirmed.</p>}
          <p className="mt-2 font-mono text-[11px] text-[var(--text-muted)]">
            Analyzed {s.totalSources} source{s.totalSources === 1 ? "" : "s"} · {s.slackMessages} message{s.slackMessages === 1 ? "" : "s"} · {s.commits} GitHub record{s.commits === 1 ? "" : "s"} · {s.docs} doc{s.docs === 1 ? "" : "s"} · {s.webSources} web source{s.webSources === 1 ? "" : "s"}
          </p>
          {results.webNotice && <p className="mt-2 text-[13px] text-[var(--text-default)]">{results.webNotice}</p>}
          <p className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">Completed in {s.duration}</p>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2 lg:mr-8 lg:flex-shrink-0">
          <label className="inline-flex items-center gap-2 font-sans text-[12px] text-[var(--text-muted)]">Report format
            <select value={downloadFormat} onChange={(event) => onDownloadFormatChange(event.target.value === "markdown" ? "markdown" : "pdf")} disabled={downloading} className="rounded-full border border-[var(--border-soft)] bg-[var(--bg-card)] px-3 py-2 font-sans text-[13px] text-[var(--text-default)] disabled:opacity-60">
              <option value="pdf">PDF (.pdf)</option>
              <option value="markdown">Markdown (.md)</option>
            </select>
          </label>
          <button type="button" onClick={onDownload} disabled={downloading} className="inline-flex items-center gap-2 rounded-full border border-[var(--teal)] px-4 py-2 font-sans text-[13px] text-[var(--teal-text)] transition-opacity hover:opacity-80 disabled:opacity-60">
            <TbDownload size={15} /> {downloading ? "Downloading…" : "Download Report"}
          </button>
          <button type="button" onClick={savedArtifact ? onOpenSaved : onAddToMemory} disabled={addingToMemory} className="inline-flex items-center gap-2 rounded-full bg-[var(--teal)] px-4 py-2 font-sans text-[13px] text-white transition-opacity hover:opacity-90 disabled:opacity-60">
            <TbBrain size={15} /> {addingToMemory ? "Adding…" : savedArtifact ? "Open saved report" : "Add to Memory"}
          </button>
        </div>
      </header>

      <div className="px-4 py-5 sm:px-7 sm:py-6">
        <section>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--teal-text)]">Executive Summary</p>
          <p className="mt-3 max-w-[920px] font-sans text-[14px] leading-7 text-[var(--text-default)]">{inlineCitations(results.executiveSummary)}</p>
        </section>

        {results.findings.length > 0 && (
          <section className="mt-7">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--teal-text)]">Critical Findings</p>
            <div className="mt-3 space-y-3">
              {results.findings.map((finding, idx) => {
                const sev = severityStyle(finding.severity);
                return (
                  <article key={`${finding.title}-${idx}`} className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-[var(--bg-inset)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]">{finding.category}</span>
                      <span className="rounded-full px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em]" style={{ background: sev.tint, color: sev.color }}>{finding.severity}</span>
                    </div>
                    <h3 className="mt-2 font-sans text-[15px] font-medium text-[var(--text-default)]">{finding.title}</h3>
                    <p className="mt-1 font-sans text-[13px] leading-6 text-[var(--text-muted)]">{finding.description}</p>
                    {references(finding.sources)}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {(results.sources ?? []).length > 0 && (
          <section className="mt-7">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--teal-text)]">Sources</p>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {results.sources.map((source, index) => {
                const cardId = prefix + "-" + index;
                const refs = reportRefs(source).filter(ref => ids.get(ref) === cardId);
                return <ResearchSourceCard access={access} cardId={cardId} key={runId + "-" + cardId + "-" + refs.join("-")}
                  refs={refs} source={source} projectId={projectId} runId={runId} />;
              })}
            </div>
          </section>
        )}

        {results.marketContext.length > 0 && (
          <section className="mt-7">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--teal-text)]">Domain & Market Context</p>
            <div className="mt-3 grid gap-3">
              {results.marketContext.map((item, idx) => (
                <div key={`${item.title}-${idx}`} className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-inset)] p-4">
                  <div className="flex items-center gap-2">
                    <span className="font-sans text-[14px] font-medium text-[var(--text-default)]">{item.title}</span>
                    <span className="rounded-full border border-[var(--border-stronger)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-muted)]">Web Source</span>
                  </div>
                  <p className="mt-2 font-sans text-[13px] leading-6 text-[var(--text-muted)]">{inlineCitations(item.body)}</p>
                </div>
              ))}
            </div>
          </section>
        )}

        {results.expansionOpportunities.length > 0 && (
          <section className="mt-7">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--teal-text)]">Expansion Opportunities</p>
            <div className="mt-3 space-y-2">
              {results.expansionOpportunities.map((item, idx) => (
                <div key={idx} className="flex gap-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-card)] p-3">
                  <span className="mt-2 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-[var(--teal)]" />
                  <p className="font-sans text-[13px] leading-6 text-[var(--text-muted)]">{inlineCitations(item)}</p>
                </div>
              ))}
            </div>
          </section>
        )}

        {results.recommendedActions.length > 0 && (
          <section className="mt-7">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--teal-text)]">Recommended Actions</p>
            <div className="mt-3 space-y-2">
              {results.recommendedActions.map((item, index) => {
                const done = item.completed === true;
                return (
                  <div key={item.id ?? index} className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-3">
                  <button type="button" aria-pressed={done} aria-busy={pendingAction === item.id} disabled={!item.id || pendingAction !== null}
                    onClick={() => { if (item.id) onToggleAction(item.id, !done); }} className="flex w-full items-start gap-3 text-left">
                    <motion.span
                      animate={{ scale: done && !reduceMotion ? [1, 1.16, 1] : 1 }}
                      transition={reduceMotion ? { duration: 0 } : undefined}
                      className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border"
                      style={{ borderColor: done ? "var(--teal)" : "var(--border-stronger)", background: done ? "var(--teal)" : "transparent", color: "white" }}
                    >
                      {done ? <Check size={12} strokeWidth={2.4} /> : null}
                    </motion.span>
                    <span className="min-w-0 flex-1">
                      <span className="mr-2 rounded-full bg-[var(--bg-inset)] px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--teal-text)]">{item.priority}</span>
                      <span className={["font-sans text-[13px] text-[var(--text-default)]", done ? "line-through opacity-60" : ""].join(" ")}>{item.action}</span>
                    </span>
                  </button>
                  {references(item.source)}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <div className="mt-8 flex flex-col items-start gap-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-inset)] p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="font-sans text-[13px] text-[var(--text-muted)]">Save this report to Memory so Socrates can reference it in future conversations.</p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={savedArtifact ? onOpenSaved : onAddToMemory} disabled={addingToMemory} className="rounded-full bg-[var(--teal)] px-5 py-2.5 font-sans text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60">{addingToMemory ? "Adding…" : savedArtifact ? "Open saved report" : "Add to Memory"}</button>
            <button type="button" onClick={onClose} className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--text-muted)] hover:text-[var(--text-default)]">Close</button>
          </div>
        </div>
        {savedArtifact ? <p role="status" className="mt-3 font-sans text-[12px] text-[var(--teal-text)]">Saved to Project Memory as a generated research note. It is not accepted Product Brain truth.</p> : null}
        {actionError ? <p role="alert" className="mt-3 rounded-lg border border-[var(--red)]/20 bg-[var(--tint-red)] p-3 font-sans text-[12px] text-[var(--red-text)]">{actionError}</p> : null}
      </div>
    </div>
  );
}

// ─── Modal ────────────────────────────────────────────────────────────────────

export function DeepResearchModal({
  projectId,
  pendingStart,
  existingRunId,
  recentRunId,
  onRememberRun,
  onRunOpened,
  onConfigureNew,
  onPhaseChange,
  open,
  minimized,
  onClose,
  onMinimize,
  onElapsedChange
}: {
  projectId: string;
  pendingStart?: PendingResearchStart;
  existingRunId?: string | null;
  recentRunId?: string | null;
  onRememberRun?: (id: string | null) => void;
  onRunOpened?: (id: string) => void;
  onConfigureNew?: () => void;
  onPhaseChange?: (phase: DeepResearchPhase) => void;
  open: boolean;
  minimized: boolean;
  onClose: () => void;
  onMinimize: () => void;
  onElapsedChange: (seconds: number) => void;
}) {
  const navigate = useNavigate();
  const reduceMotion = useMotionPreference();
  const [phase, setPhase] = useState<DeepResearchPhase>(open && existingRunId ? "checking" : "configure");
  const starting = phase === "starting";
  const [inheritedStart, setInheritedStart] = useState(false);
  // A new conversation inherits the receipt only. Its default form values
  // cannot describe the privacy or source choices of the original request.
  const awaitingReceipt = starting && inheritedStart;
  const polling = phase === "running" || phase === "checking";
  const canCheck = phase === "paused" || phase === "stop-unconfirmed";
  const minimizeOnClose = starting || polling || canCheck || phase === "stopping";
  useEffect(() => { if (open) onPhaseChange?.(phase); }, [phase, open, onPhaseChange]);
  const [focus, setFocus] = useState("");
  const [sources, setSources] = useState(() => RESEARCH_SOURCES.map((s) => ({ ...s })));
  const [format, setFormat] = useState<DeepOutputFormat>("Full Report");
  const [progress, setProgress] = useState(0);
  const [progressStage, setProgressStage] = useState("queued");
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const actionRequest = useRef<symbol | null>(null);
  const webSearchDescription = useId();
  const stopDescription = useId();
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("internal_only");
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  const [usage, setUsage] = useState<DeepResearchUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [webRefusal, setWebRefusal] = useState<DeepResearchUsage["webSearch"]>();
  const [runId, setRunId] = useState<string | null>(open ? existingRunId ?? null : null);
  const [results, setResults] = useState<DisplayedReport | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [addingToMemory, setAddingToMemory] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadSelection, setDownloadSelection] = useState<{projectId: string; runId: string; format: ReportDownloadFormat} | null>(null);
  const [savedArtifact, setSavedArtifact] = useState<SavedArtifact | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const startInFlightRef = useRef(false);
  const downloadInFlightRef = useRef(false);
  const active = useRef<ReportScope | null>(null);
  const saving = useRef(false);
  const minimizedRef = useRef(minimized);
  useLayoutEffect(() => { minimizedRef.current = minimized; }, [minimized]);
  const close = () => {
    // Aborting the renderer request cannot cancel work accepted by the server.
    // Keep the pending receipt or run ID available through the status control.
    if (minimizeOnClose) return onMinimize();
    active.current?.controller.abort();
    onClose();
  };
  const dialogRef = useAccessibleDialog<HTMLElement>(close, false, open && !minimized);

  const limitReached = usage ? usage.used >= usage.limit : false;
  const webProblem = !usage && !usageError && !webRefusal
    ? "Checking public web search availability…"
    : webSearchProblem(webRefusal ?? usage?.webSearch);
  const downloadFormat = downloadSelection?.projectId === projectId && downloadSelection.runId === runId ? downloadSelection.format : "pdf";

  const clearActions = () => {
    setResults(null);
    setActionError(null);
    setSavedArtifact(null);
    setAddingToMemory(false);
    saving.current = false;
    setPendingAction(null);
    actionRequest.current = null;
    setDownloadSelection(null);
    startInFlightRef.current = false;
  };

  const withdraw = (scope: ReportScope) => {
    if (scope.controller.signal.aborted) return;
    // Abort the entire run before scheduling React updates. Sibling requests
    // must observe the withdrawal even if their response is already buffered.
    scope.controller.abort();
    discardResearchStart(pendingStart);
    flushSync(() => {
      clearActions();
      onRememberRun?.(null);
      setUsage(null);
      setFocus("");
      setStartedAt(null);
      setErrorMsg(noAccess);
      setPhase("error");
    });
  };

  const handleFailure = (scope: ReportScope, error: unknown) => {
    if (scope.controller.signal.aborted) return true;
    if (!denied(error)) return false;
    withdraw(scope);
    return true;
  };

  // A cancellation may race completion. Both GET and POST return the
  // authoritative run, and only the explicit cancelled stage confirms a stop.
  const applyOutcome = (scope: ReportScope, run: DeepResearchRun) => {
    if (!run?.id || !run.projectId) throw new Error("The server did not identify the research run.");
    if (run.id !== scope.runId || run.projectId !== scope.projectId) {
      withdraw(scope);
      return true;
    }
    onRememberRun?.(run.id);
    if (run.status === "completed") {
      if (!run.results) throw new Error("The report could not be retrieved.");
      if (!minimizedRef.current) setResults({ ...run.results, webNotice: webSearchOutcome(run) });
      setProgress(100);
      setProgressStage("completed");
      setPhase("results");
      return true;
    }
    if (run.status === "failed") {
      if (run.progress?.stage === "cancelled") {
        setErrorMsg(null);
        setPhase("stopped");
      } else {
        setErrorMsg(run.error || (run.webSearchStatus === "failed" ? "Public web search failed." : "Deep Research failed."));
        setPhase("failed");
      }
      return true;
    }
    return false;
  };

  const initialize = (id: string | null) => {
    active.current?.controller.abort();
    const scope: ReportScope = { projectId, runId:id, controller:new AbortController() };
    active.current = scope;
    clearActions();
    setPhase(id ? "checking" : "configure");
    setFocus("");
    setSources(RESEARCH_SOURCES.map(source => ({ ...source })));
    setPrivacyMode("internal_only");
    setWebSearchEnabled(false);
    setWebRefusal(undefined);
    setProgress(0);
    setProgressStage("queued");
    setStartedAt(null);
    setRunId(id);
    setErrorMsg(null);
    setConfigError(null);
    setUsage(null);
    setUsageError(null);
    onElapsedChange(0);
    const { signal } = scope.controller;
    void getDeepResearchUsage(projectId, signal)
      .then(u => { if (!signal.aborted) setUsage(u); })
      .catch(error => {
        if (!handleFailure(scope, error)) setUsageError(error instanceof Error ? error.message : "Could not load Deep Research usage.");
      });
    // A chat route may change after dispatch and before the server returns
    // its ID. Attach this route to the same POST, never submit a second one.
    const pending = pendingStart?.current;
    if (pending) {
      if (id || pending.projectId !== projectId) discardResearchStart(pendingStart);
      else void receiveStart(scope, pending, true);
    }
  };

  // ProjectChat remounts on actor and membership changes. This instance
  // additionally owns one open project and run, including its URL handoff.
  useLayoutEffect(() => () => { active.current?.controller.abort(); }, []);
  useLayoutEffect(() => {
    if (!open) {
      discardResearchStart(pendingStart);
      active.current?.controller.abort();
      active.current = null;
      clearActions();
      setStartedAt(null);
      setRunId(null);
      setPhase("configure");
      return;
    }
    const current = active.current;
    if (current && !current.controller.signal.aborted && current.projectId === projectId &&
        existingRunId && existingRunId === current.runId) return;
    initialize(existingRunId ?? null);
  }, [open, projectId, existingRunId]); // eslint-disable-line react-hooks/exhaustive-deps

  // A report completed in the background is only a status notification.
  // Check access again before displaying any of its contents.
  useLayoutEffect(() => {
    if (open && !minimized && phase === "results" && !results && runId) setPhase("checking");
  }, [open, minimized, phase, results, runId]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || minimized || !dialog) return;
    // Preserve the opener captured by useAccessibleDialog on mount.
    // Run, Minimize, and result actions disappear on phase changes.
    const input = dialog.querySelector<HTMLElement>("[data-dialog-initial-focus]");
    const closeButton = dialog.querySelector<HTMLElement>("[data-research-dismiss]");
    (input ?? closeButton)?.focus();
  }, [phase, open, minimized, dialogRef]);

  useEffect(() => {
    if (!open || phase !== "running" || !startedAt) return;
    const interval = window.setInterval(() => {
      onElapsedChange(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [open, phase, startedAt, onElapsedChange]);

  // A resumed check has a fresh polling budget. Never repeat a generation
  // request to recover status. Replacing the scope stops all local requests.
  useEffect(() => {
    const scope = active.current;
    if (!open || !polling || !runId || !scope || scope.runId !== runId || scope.projectId !== projectId) return;
    const poll = new AbortController();
    scope.poll = poll;
    const signal = AbortSignal.any([scope.controller.signal, poll.signal]);
    let cancelled = false;
    let timeout: number | null = null;
    let attempts = 0;
    let consecutiveFailures = 0;
    const tick = async () => {
      if (cancelled || signal.aborted) return;
      if (++attempts > MAX_POLL_ATTEMPTS) {
        setErrorMsg("We stopped checking automatically after five minutes.");
        setPhase("paused");
        return;
      }
      try {
        const run = await getDeepResearchRun(projectId, runId, signal);
        if (cancelled || signal.aborted || applyOutcome(scope, run)) return;
        if (run.status !== "queued" && run.status !== "running") throw new Error("The server returned an unknown research status.");
        setProgress(run.progress.percent);
        setProgressStage(run.progress.stage);
        setPhase("running");
        consecutiveFailures = 0;
        const createdAt = Date.parse(run.createdAt);
        if (Number.isFinite(createdAt)) setStartedAt(current => current ?? createdAt);
      } catch (error) {
        if (cancelled || signal.aborted || handleFailure(scope, error)) return;
        if (++consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          setErrorMsg(error instanceof Error ? error.message : "Deep Research status could not be refreshed.");
          setPhase("paused");
          return;
        }
      }
      if (!cancelled && !signal.aborted) timeout = window.setTimeout(tick, 2500);
    };
    void tick();
    return () => {
      cancelled = true;
      if (scope.poll === poll) scope.poll = undefined;
      if (timeout !== null) window.clearTimeout(timeout);
    };
  }, [open, polling, runId, projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const runResearch = async () => {
    const scope = active.current;
    if (phase !== "configure" || startInFlightRef.current || pendingStart?.current || !scope || scope.runId || scope.controller.signal.aborted) return;
    setErrorMsg(null);
    setConfigError(null);
    setProgress(0);
    setProgressStage("queued");
    const normalizedFocus = focus.trim();
    const selected = sources.filter((s) => s.enabled).map((s) => s.key);
    if (normalizedFocus.length < 3) {
      setConfigError("Enter a specific research focus of at least 3 characters.");
      return;
    }
    if (webSearchEnabled && (webProblem || privacyMode !== "internal_plus_web")) {
      setConfigError(webProblem ?? "Choose Internal + public web before enabling public web search.");
      return;
    }
    if (selected.length === 0 && !webSearchEnabled) {
      setConfigError(webProblem ? "Select at least one internal source." : "Select at least one internal source or explicitly enable public web search.");
      return;
    }
    const requestedSources = webSearchEnabled ? [...selected, "web" as const] : selected;
    const controller = pendingStart ? new AbortController() : scope.controller;
    const receipt = startDeepResearch(projectId, {
      researchFocus: normalizedFocus,
      sources: requestedSources,
      outputFormat: format,
      privacyMode: webSearchEnabled ? privacyMode : "internal_only",
      webSearchEnabled
    }, controller.signal);
    const start = { projectId, controller, receipt };
    if (pendingStart) pendingStart.current = start;
    await receiveStart(scope, start);
  };

  async function receiveStart(scope: ReportScope, start: ResearchStart, inherited = false) {
    const { signal } = scope.controller;
    startInFlightRef.current = true;
    setInheritedStart(inherited);
    setPhase("starting");
    try {
      const run = await start.receipt;
      if (signal.aborted || start.controller.signal.aborted) return;
      if (run.projectId !== projectId || !isResearchRunId(run.id)) return withdraw(scope);
      scope.runId = run.id;
      onRememberRun?.(run.id);
      setRunId(run.id);
      setStartedAt(Date.now());
      setProgress(run.progress?.percent ?? 0);
      setProgressStage(run.progress?.stage ?? "queued");
      onElapsedChange(0);
      setPhase(run.status === "running" || run.status === "queued" ? "running" : "checking");
      onRunOpened?.(run.id);
    } catch (error) {
      if (signal.aborted || start.controller.signal.aborted) return;
      // Only known preflight refusals happen before quota allocation.
      // All access conflicts, including source withdrawals, still fail closed.
      if (error instanceof ApiError && error.status === 409 &&
          (error.code === "deep_research_web_unavailable" || error.code === "deep_research_web_cost_unconfigured")) {
        // A rejection supersedes earlier usage data, even when a new chat
        // inherits a pending start and its usage check is still in flight.
        setWebRefusal({ available: false, reason: error.code === "deep_research_web_cost_unconfigured" ? "pricing_unconfigured" : null });
        setPrivacyMode("internal_only");
        setWebSearchEnabled(false);
        setConfigError(error.message);
        setPhase("configure");
        return;
      }
      const setupRequired = error instanceof ApiError && (
        (error.status === 409 && (error.code === "ai_not_configured" || error.code === "research_embeddings_required")) ||
        (error.status === 503 && error.code === "ai_pricing_unconfigured")
      );
      if (!setupRequired && handleFailure(scope, error)) return;
      if (error instanceof ApiError && (setupRequired || [400, 422, 429].includes(error.status))) {
        setConfigError(error.message);
        setPhase("configure");
        return;
      }
      setErrorMsg("We didn’t receive a run ID. Research may already have started. Submitting again could use another research slot.");
      setPhase("error");
    } finally {
      if (!signal.aborted) {
        startInFlightRef.current = false;
        if (pendingStart?.current === start) pendingStart.current = null;
      }
    }
  }

  const handleToggleAction = async (actionId: string, completed: boolean) => {
    const scope = active.current;
    if (!runId || actionRequest.current || !scope || scope.runId !== runId || scope.controller.signal.aborted) return;
    const { signal } = scope.controller;
    const request = Symbol("research action");
    actionRequest.current = request;
    setPendingAction(actionId);
    setActionError(null);
    try {
      const saved = await setResearchActionCompletion(projectId, runId, actionId, completed, signal);
      if (signal.aborted || actionRequest.current !== request) return;
      if (saved.actionId !== actionId || saved.completed !== completed) throw new Error("The saved recommendation state was not confirmed. Reopen this report to check it.");
      setResults(current => current && ({
        ...current, recommendedActions: current.recommendedActions.map(action => action.id === actionId ? { ...action, completed: saved.completed } : action),
      }));
    } catch (caught) {
      if (!handleFailure(scope, caught) && actionRequest.current === request) setActionError(caught instanceof Error ? caught.message : "Could not save this recommendation.");
    } finally {
      if (!signal.aborted && actionRequest.current === request) { actionRequest.current = null; setPendingAction(null); }
    }
  };

  const handleAddToMemory = async () => {
    const scope = active.current;
    if (!runId || saving.current || !scope || scope.runId !== runId || scope.controller.signal.aborted) return;
    const { signal } = scope.controller;
    saving.current = true;
    setAddingToMemory(true);
    setActionError(null);
    try {
      const saved = await addDeepResearchToMemory(projectId, runId, signal);
      if (!signal.aborted) setSavedArtifact(saved);
    } catch (error) {
      if (!handleFailure(scope,error)) setActionError(error instanceof Error ? error.message : "Could not save this report to Project Memory.");
    } finally {
      if (!signal.aborted) {
        saving.current = false;
        setAddingToMemory(false);
      }
    }
  };

  const handleDownload = async () => {
    const scope = active.current;
    if (!runId || downloadInFlightRef.current || !scope || scope.runId !== runId || scope.controller.signal.aborted) return;
    downloadInFlightRef.current = true;
    const selectedFormat = downloadFormat;
    setDownloading(true);
    setActionError(null);
    try {
      await downloadDeepResearchReport(projectId, runId, selectedFormat, scope.controller.signal);
    } catch (error) {
      if (!handleFailure(scope, error)) {
        setActionError(selectedFormat === "pdf" && error instanceof ApiError && error.status === 422 && error.code === "report_pdf_unsupported_characters"
          ? "PDF cannot represent every character in this report. Choose Markdown (.md) to download the complete report."
          : error instanceof Error ? error.message : "Could not download this report.");
      }
    } finally {
      downloadInFlightRef.current = false;
      setDownloading(false);
    }
  };

  const openSavedArtifact = () => {
    if (!savedArtifact || !active.current || active.current.controller.signal.aborted) return;
    close();
    navigate(savedArtifact.destination.route);
  };

  const checkStatus = () => {
    const scope = active.current;
    if (!canCheck || !runId || !scope || scope.runId !== runId ||
        scope.projectId !== projectId || scope.controller.signal.aborted) return;
    setErrorMsg(null);
    setPhase("checking");
  };

  const stopResearch = async () => {
    const scope = active.current;
    if ((!polling && !canCheck) || !isResearchRunId(runId) || !scope || scope.stopPending ||
        scope.projectId !== projectId || scope.runId !== runId || scope.controller.signal.aborted) return;
    scope.stopPending = true;
    scope.stopRequested = true;
    // Retire the earlier status read synchronously. Its buffered result cannot
    // replace the stop receipt, even if it settles in the same turn.
    scope.poll?.abort();
    setErrorMsg(null);
    setPhase("stopping");
    const { signal } = scope.controller;
    try {
      const run = await cancelDeepResearchRun(projectId, runId, signal);
      if (signal.aborted || applyOutcome(scope, run)) return;
    } catch (error) {
      if (handleFailure(scope, error)) return;
    } finally {
      scope.stopPending = false;
    }
    setErrorMsg("Research may still be running. Check its status or retry stopping this run.");
    setPhase("stop-unconfirmed");
  };

  if (!open || minimized) return null;
  const scope = active.current;
  const unavailable = phase === "error" && errorMsg === noAccess;
  const configureNewRun = () => {
    if (existingRunId && onConfigureNew) onConfigureNew();
    else initialize(null);
  };
  const stopButton = isResearchRunId(runId) && (
    <button type="button" aria-describedby={stopDescription} disabled={phase === "stopping"}
      onClick={() => void stopResearch()}
      className="rounded-full border border-[var(--red-text)] px-4 py-2 font-sans text-[13px] font-medium text-[var(--red-text)] hover:underline disabled:cursor-wait">
      {phase === "stopping" ? "Stopping…" : phase === "stop-unconfirmed" ? "Retry stop" : "Stop research"}
    </button>
  );

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-[500] flex items-center justify-center bg-black/55 px-2 py-3 backdrop-blur-[2px] sm:px-6 sm:py-6"
        initial={reduceMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }}
        exit={reduceMotion ? undefined : { opacity: 0 }}
        transition={reduceMotion ? { duration: 0 } : undefined}
      >
        <motion.section
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="deep-research-dialog-title"
          tabIndex={-1}
          layout={!reduceMotion}
          initial={reduceMotion ? false : { opacity: 0, scale: 0.97, y: 18 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={reduceMotion ? undefined : { opacity: 0, scale: 0.97, y: 18 }}
          transition={{ duration: reduceMotion ? 0 : 0.25, ease: "easeOut" }}
          className={["relative rounded-2xl border bg-[var(--bg-elevated)] shadow-[var(--shadow-elevated)]",
            phase === "results" ? "overflow-y-auto" : "overflow-hidden"].join(" ")}
          style={{
            borderColor: "var(--border-soft)",
            width: phase === "results" ? "min(1100px, calc(100vw - 16px))" : "min(720px, calc(100vw - 16px))",
            height: phase === "results" ? "min(92vh, 900px)" : "auto",
            maxHeight: "92vh"
          }}
        >
          <button type="button" data-research-dismiss onClick={close}
            aria-label={minimizeOnClose ? "Minimize Deep Research" : "Close Deep Research"}
            className={["absolute z-10 text-[var(--text-muted)] hover:text-[var(--text-default)]",
              phase === "configure" ? "right-5 top-5" : "right-2 top-2 grid h-8 w-8 place-items-center"].join(" ")}>
            {minimizeOnClose ? <Minus size={16} /> : <X size={16} />}
          </button>

          {/* ── Configure ── */}
          {(phase === "configure" || starting) && (
            <div className="max-h-[92vh] overflow-y-auto p-4 pt-12 sm:p-7">
              <h2 id="deep-research-dialog-title" className="font-sans text-[18px] font-medium text-[var(--text-default)]">
                {awaitingReceipt ? "Starting Deep Research" : "Configure your Deep Research"}
              </h2>
              <p role={awaitingReceipt ? "status" : undefined} className="mt-1 font-sans text-[13px] text-[var(--text-muted)]">
                {awaitingReceipt ? "Waiting for confirmation of your research request."
                  : "Choose the exact internal sources and privacy boundary Socrates may use."}
              </p>
              {recentRunId && onRunOpened && !starting && (
                <button type="button" onClick={() => onRunOpened(recentRunId)}
                  className="mt-3 min-h-7 font-sans text-[13px] text-[var(--teal-text)] underline underline-offset-2">
                  Reopen last run
                </button>
              )}

              {!awaitingReceipt && <fieldset aria-label="Research options" disabled={starting} className="mt-6 min-w-0 space-y-5">
                <label className="block">
                  <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Research focus</span>
                  <input
                    data-dialog-initial-focus={starting ? undefined : true}
                    value={focus}
                    onChange={(e) => setFocus(e.target.value)}
                    placeholder="e.g. auth flow reliability, onboarding drop-off, API latency issues"
                    className="mt-2 w-full rounded-xl border border-[var(--border-soft)] bg-[var(--bg-inset)] px-3 py-3 font-sans text-[13px] text-[var(--text-default)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--teal)]"
                  />
                </label>

                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Sources to include</p>
                  <div className="mt-2 space-y-2">
                    {sources.map((source) => (
                      <button
                        type="button"
                        key={source.key}
                        aria-pressed={source.enabled}
                        onClick={() => setSources((cur) => cur.map((s) => (s.key === source.key ? { ...s, enabled: !s.enabled } : s)))}
                        className="flex w-full items-center gap-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <span
                          className="flex h-5 w-5 items-center justify-center rounded-full border text-[var(--teal-text)]"
                          style={{ borderColor: source.enabled ? "var(--teal)" : "var(--border-stronger)", background: source.enabled ? "var(--tint-teal)" : "transparent" }}
                        >
                          {source.enabled && <Check size={12} strokeWidth={2.4} />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block font-sans text-[13px] font-medium text-[var(--text-default)]">
                            {source.label} <span className="font-normal text-[var(--text-muted)]">— {source.detail}</span>
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <fieldset>
                  <legend className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Privacy boundary</legend>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    {([
                      { value: "internal_only" as const, label: "Internal only", detail: "Never call public web search" },
                      { value: "internal_plus_web" as const, label: "Internal + public web", detail: "Public queries use only your focus text" }
                    ]).map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={privacyMode === option.value}
                        disabled={option.value === "internal_plus_web" && !!webProblem}
                        aria-describedby={option.value === "internal_plus_web" && webProblem ? webSearchDescription : undefined}
                        onClick={() => {
                          setPrivacyMode(option.value);
                          if (option.value === "internal_only") setWebSearchEnabled(false);
                        }}
                        className="rounded-xl border p-3 text-left disabled:cursor-not-allowed disabled:opacity-50"
                        style={{ borderColor: privacyMode === option.value ? "var(--teal)" : "var(--border-soft)", background: "var(--bg-card)" }}
                      >
                        <span className="block font-sans text-[13px] font-medium text-[var(--text-default)]">{option.label}</span>
                        <span className="mt-1 block font-sans text-[11px] text-[var(--text-muted)]">{option.detail}</span>
                      </button>
                    ))}
                  </div>
                </fieldset>

                <div className="grid rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] sm:grid-cols-[auto_1fr] sm:items-center">
                  <button
                    type="button"
                    aria-pressed={webSearchEnabled}
                    aria-describedby={webSearchDescription}
                    disabled={!!webProblem || privacyMode !== "internal_plus_web"}
                    onClick={() => setWebSearchEnabled((value) => !value)}
                    className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-left disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="flex h-5 w-5 items-center justify-center rounded-full border text-[var(--teal-text)]" style={{ borderColor: webSearchEnabled ? "var(--teal)" : "var(--border-stronger)", background: webSearchEnabled ? "var(--tint-teal)" : "transparent" }}>
                      {webSearchEnabled ? <Check size={12} strokeWidth={2.4} /> : null}
                    </span>
                    <span className="min-w-0 flex-1"><span className="block font-sans text-[13px] font-medium text-[var(--text-default)]">Use public web search</span><span className="font-sans text-[11px] text-[var(--text-muted)]">Current public context and benchmarks</span></span>
                  </button>
                  <p id={webSearchDescription} aria-live="polite" className="mx-3 mb-3 border-t border-[var(--border-soft)] pt-2 text-xs leading-5 text-[var(--text-muted)] sm:mb-0 sm:ml-0 sm:border-l sm:border-t-0 sm:pl-3 sm:pt-0">
                    {webProblem && <span className="block font-medium text-[var(--text-default)]">{webProblem}</span>}
                    Only the research focus generates public queries. Internal evidence text is never sent to web search.
                  </p>
                </div>

                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Output format</p>
                  <div className="mt-2 grid grid-cols-1 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-inset)] p-1 sm:grid-cols-3">
                    {(["Executive Summary", "Full Report", "Action Items Only"] as DeepOutputFormat[]).map((option) => (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={format === option}
                        onClick={() => setFormat(option)}
                        className="rounded-lg px-3 py-2 font-sans text-[12px] transition-colors"
                        style={{ background: format === option ? "var(--bg-card)" : "transparent", color: format === option ? "var(--teal-text)" : "var(--text-muted)" }}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                </div>
              </fieldset>}

              {configError ? <p role="alert" className="mt-4 rounded-lg border border-[var(--red)]/20 bg-[var(--tint-red)] p-3 font-sans text-[12px] text-[var(--red-text)]">{configError}</p> : null}
              {usageError ? <p role="alert" className="mt-4 rounded-lg border border-[var(--amber)]/20 bg-[var(--tint-amber)] p-3 font-sans text-[12px] text-[var(--amber-text)]">{usageError}</p> : null}

              <div className="mt-7 flex flex-col-reverse items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
                <button type="button" onClick={close} className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--text-muted)] hover:text-[var(--text-default)]">{starting ? "Minimize" : "Cancel"}</button>
                <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
                  {limitReached ? (
                    <span className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--text-muted)]">
                      <TbLock size={13} /> Limit reached · resets {usage?.resetLabel}
                    </span>
                  ) : (
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">{usage ? `${usage.used}/${usage.limit} used` : "~1-2 min"}</span>
                  )}
                  <button
                    type="button"
                    onClick={runResearch}
                    disabled={limitReached || starting}
                    className="rounded-full px-5 py-2.5 font-sans text-[14px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-55"
                    style={{ background: "var(--teal)" }}
                  >
                    {starting ? "Starting…" : "Run Research"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Running ── */}
          {(polling || phase === "stopping") && (
            <div className="max-h-[92vh] overflow-y-auto p-7 [overflow-wrap:anywhere]">
              <h2 id="deep-research-dialog-title" className="pr-4 font-sans text-[18px] font-medium text-[var(--text-default)]">
                {phase === "stopping" ? "Stopping Deep Research" : phase === "checking" ? "Checking research status" : "Socrates is running Deep Research"}
              </h2>
              {phase === "stopping" ? (
                <p role="status" className="mt-2 font-sans text-[13px] text-[var(--text-muted)]">Waiting for confirmation from the server…</p>
              ) : phase === "checking" ? (
                <p role="status" className="mt-2 font-sans text-[13px] text-[var(--text-muted)]">Checking the existing run…</p>
              ) : (
                <>
                  <p className="mt-1 font-sans text-[13px] text-[var(--text-muted)]">Analyzing only the sources and privacy boundary you selected.</p>
                  <div className="mt-6 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-inset)] p-4">
                    <div className="flex items-center gap-3 font-mono text-[13px] text-[var(--text-default)]">
                      <span aria-hidden="true" className="motion-safe:animate-spin h-3.5 w-3.5 rounded-full border-2 border-[var(--teal)] border-t-transparent" />
                      <span className="min-w-0 flex-1">{PROGRESS_LABELS[progressStage] ?? "Working"}</span>
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">{progress}%</span>
                    </div>
                    <div className="mt-5 h-1.5 overflow-hidden rounded-full bg-[var(--bg-hover)]">
                      <div role="progressbar" aria-label="Deep Research progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} className="h-full rounded-full bg-[var(--teal)] motion-safe:transition-[width] motion-safe:duration-300 motion-safe:ease-out" style={{ width: `${progress}%` }} />
                    </div>
                  </div>
                </>
              )}

              <p className="mt-5 font-sans text-[12px] text-[var(--text-muted)]">Minimizing keeps this run available and does not cancel it.</p>
              <p id={stopDescription} className="mt-1 font-sans text-[12px] text-[var(--text-muted)]">{providerNotice}</p>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
                {stopButton}
                <button type="button" onClick={onMinimize} className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--text-muted)] hover:text-[var(--text-default)]">Minimize</button>
              </div>
            </div>
          )}

          {phase === "stopped" && (
            <div className="max-h-[92vh] overflow-y-auto p-7 [overflow-wrap:anywhere]">
              <h2 id="deep-research-dialog-title" className="pr-4 font-sans text-[18px] font-medium text-[var(--text-default)]">Deep Research stopped</h2>
              <p role="status" className="mt-2 font-sans text-[13px] text-[var(--text-muted)]">The server confirmed the stop. {providerNotice}</p>
              <div className="mt-6 flex flex-wrap items-center gap-4">
                <button type="button" data-dialog-initial-focus onClick={close} className="rounded-full bg-[var(--teal)] px-5 py-2.5 font-sans text-[13px] font-medium text-white hover:underline">Close</button>
                <button type="button" onClick={configureNewRun} className="min-h-7 font-sans text-[13px] text-[var(--teal-text)] underline underline-offset-2">Set up a new run</button>
              </div>
            </div>
          )}

          {/* ── Paused status checks, denied access or a confirmed failure ── */}
          {(canCheck || phase === "error" || phase === "failed") && (
            <div className="max-h-[92vh] overflow-y-auto p-7 [overflow-wrap:anywhere]">
              <h2 id="deep-research-dialog-title" className="pr-4 font-sans text-[18px] font-medium text-[var(--text-default)]">
                {phase === "stop-unconfirmed" ? "Stop not confirmed" : phase === "paused" ? "Research updates paused" : unavailable ? "Research report unavailable"
                  : phase === "failed" ? "Deep Research failed" : "Could not confirm the research request"}
              </h2>
              <p role="alert" className="mt-2 font-sans text-[13px] text-[var(--text-muted)]">{errorMsg}</p>
              {phase === "paused" && <p className="mt-2 font-sans text-[13px] text-[var(--text-default)]">
                Research may still be running. Check the status to resume updates without starting a new run.
              </p>}
              {canCheck && <p id={stopDescription} className="mt-2 font-sans text-[12px] text-[var(--text-muted)]">{providerNotice}</p>}
              <div className="mt-6 flex flex-wrap items-center gap-4">
                <button type="button" data-dialog-initial-focus onClick={() => {
                  if (canCheck) checkStatus();
                  else if (unavailable && runId) initialize(runId);
                  else configureNewRun();
                }} className="rounded-full bg-[var(--teal)] px-5 py-2.5 font-sans text-[13px] font-medium text-white hover:underline">
                  {canCheck ? "Check status" : unavailable && runId ? "Check access again"
                    : phase === "failed" ? "Set up a new run" : "Review settings"}
                </button>
                {canCheck && stopButton}
                <button type="button" onClick={close} className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--text-muted)] hover:text-[var(--text-default)]">{canCheck ? "Minimize" : "Close"}</button>
              </div>
            </div>
          )}

          {/* ── Results ── */}
          {phase === "results" && results && runId && scope && scope.projectId === projectId && scope.runId === runId && !scope.controller.signal.aborted && (
            <DeepResearchResults
              access={{signal:scope.controller.signal, onFailure: error => handleFailure(scope,error)}}
              results={results}
              stopRequested={!!scope.stopRequested}
              projectId={projectId}
              runId={runId}
              pendingAction={pendingAction}
              onToggleAction={(actionId, completed) => void handleToggleAction(actionId, completed)}
              onClose={close}
              onAddToMemory={handleAddToMemory}
              onDownload={handleDownload}
              downloadFormat={downloadFormat}
              onDownloadFormatChange={(selectedFormat) => { if (runId && !downloadInFlightRef.current) setDownloadSelection({projectId,runId,format:selectedFormat}); }}
              addingToMemory={addingToMemory}
              downloading={downloading}
              savedArtifact={savedArtifact}
              actionError={actionError}
              onOpenSaved={openSavedArtifact}
            />
          )}
        </motion.section>
      </motion.div>
    </AnimatePresence>
  );
}

// ─── Minimized pill ───────────────────────────────────────────────────────────

const researchStatus: Record<Exclude<DeepResearchPhase, "running">, string> = {
  configure: "Deep Research",
  starting: "Starting Deep Research…",
  checking: "Checking research status…",
  paused: "Research updates paused",
  stopping: "Stopping Deep Research…",
  "stop-unconfirmed": "Stop not confirmed",
  stopped: "Deep Research stopped",
  results: "Research report ready",
  failed: "Deep Research failed",
  error: "Research needs attention",
};

export function DeepResearchMinimizedPill({
  visible,
  elapsedSeconds,
  phase = "running",
  onView
}: {
  visible: boolean;
  elapsedSeconds: number;
  phase?: DeepResearchPhase;
  onView: () => void;
}) {
  const reduceMotion = useMotionPreference();
  const viewRef = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const wasVisible = useRef(visible);
  useEffect(() => {
    // An inherited status must not steal focus from the new conversation.
    const minimizedHere = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!minimizedHere || document.activeElement === viewRef.current) return;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    viewRef.current?.focus();
  }, [visible]);
  // Remove the old View button as soon as the dialog opens. A delayed
  // exit can otherwise remove its replacement after a quick Escape.
  if (!visible) return null;
  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: reduceMotion ? 0 : 0.15 }}
      className="mx-auto w-full max-w-[720px] shrink-0 px-3 sm:px-6"
    >
      <div className="ml-auto flex w-fit max-w-full items-center gap-2 rounded-2xl border border-white/15 bg-[#151412] py-0.5 pl-3 pr-1.5 shadow-sm sm:gap-3 sm:pl-4">
        {(phase === "running" || phase === "checking" || phase === "starting" || phase === "stopping") && <span aria-hidden="true"
          className="motion-safe:animate-spin h-3.5 w-3.5 shrink-0 rounded-full border-2 border-[var(--teal)] border-t-transparent"
        />}
        <span role="status" className="min-w-0 font-mono text-[12px] leading-4 text-white [overflow-wrap:anywhere]">
          {phase === "running" ? <>Deep Research running<span aria-hidden="true"> · {formatElapsed(elapsedSeconds)}</span></>
            : researchStatus[phase]}
        </span>
        <button ref={viewRef} type="button" onClick={() => {
          // The pill disappears when the dialog opens. Return focus to
          // the original trigger so the dialog can restore it on close.
          const opener = trigger.current ?? viewRef.current?.closest("[data-chat-scroll]")?.querySelector<HTMLElement>("[data-research-trigger]");
          opener?.focus({ preventScroll: true });
          onView();
        }}
          className="min-h-9 min-w-11 shrink-0 rounded-xl px-1 font-mono text-[12px] text-[#55C9BE] underline underline-offset-2">View</button>
      </div>
    </motion.div>
  );
}

// ─── Trigger button (used in ChatInput) ──────────────────────────────────────

export function DeepResearchButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      data-research-trigger
      onClick={onClick}
      title="Run Deep Research"
      className="group flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 transition-all"
      style={{ borderColor: "var(--border-soft)", background: "var(--bg-card)" }}
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--teal)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border-soft)"; }}
    >
      <TbBrain size={14} style={{ color: "var(--teal)" }} />
      <span className="font-mono text-[10px] uppercase tracking-[0.12em]" style={{ color: "var(--text-muted)" }}>
        Deep Research
      </span>
    </button>
  );
}
