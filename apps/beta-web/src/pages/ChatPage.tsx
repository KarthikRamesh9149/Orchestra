import { AnimatePresence, motion } from "framer-motion";
import { useMotionPreference } from "../hooks/useMotionPreference";
import {
  ArrowUp,
  Paperclip,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
} from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { SocratesLogo } from "../components/ui/SocratesLogo";
import { useToastStore } from "../components/ui/Toaster";
import { useAuth } from "../context/AuthContext";
import { ApiError } from "../lib/api/client";
import {
  cancelSocratesV1,
  getSocratesHistory,
  isSocratesAccessDenied,
  listSocratesSessions,
  prewarmSocratesV1,
  streamSocratesV1,
  uploadDoc,
  createDocumentUploadOperationId,
  reconcileDocumentUpload,
  type SocratesHistoryMessage,
  type SocratesQuestionSource,
  type SocratesScope,
  type SocratesSessionSummary,
} from "../lib/api/socrates";
import { resolveOpenTarget, safeMarkdownUrl, targetForCitation, type ResolvedOpenTarget } from "../lib/socratesPresentation";
import { saveSocratesFeedback, type SocratesFeedbackReason } from "../lib/api/feedback";
import {
  DeepResearchButton, DeepResearchMinimizedPill, DeepResearchModal, discardResearchStart,
  isResearchRunId, type DeepResearchPhase, type PendingResearchStart,
} from "../components/socrates/DeepResearch";
import {
  CHAT_MESSAGE_LIMIT,
  chatDraftKey,
  suggestQuestion,
  useChatStore,
  makeMessageId,
  type Citation,
  type Conversation,
  type Message,
  type OpenTarget,
} from "../store/chatStore";

// Keeping controllers outside a route instance prevents an internal
// /chat -> /chat/:sessionId remount from orphaning the authorized request.
interface ActiveChatRequest {
  projectId: string;
  generation: number;
  baseMessages: Message[];
  controller: AbortController;
  assistantMessageId: string | null;
  partialAnswer: string;
  invalidated?: boolean;
  completionRead?: Promise<SocratesHistoryMessage[]>;
  cancelRequested: boolean;
  cancelPromise: Promise<boolean> | null;
}

const activeChatRequests = new Map<string, ActiveChatRequest>();
// The router can replace the whole page as well as the composer. Every new
// selection gets a fresh object. Never retain an old selection or write focus
// instructions to storage, the URL or history.
const firstTurnFocus = new WeakMap<Record<string, string | null>, number>();
// A first-turn Stop can finish before the newly assigned session has mounted.
// Carry only its acknowledgement across that single handoff, never any text.
let firstTurnStop: {sessionId: string; assistantId: string; confirmed: boolean} | null = null;
const stopStatus = (confirmed: boolean) => confirmed
  ? "Response stopped." : "Cancellation wasn’t confirmed. Reload to check the response.";
// A later route read, permission failure or send supersedes a pending
// reconciliation. An older promise must not restore content after withdrawal.
const reconciliationReads = new Map<string, AbortController>();
function cancelReconciliation(sessionId: string) {
  reconciliationReads.get(sessionId)?.abort();
  reconciliationReads.delete(sessionId);
}
function withdrawRequest(sessionId: string) {
  if (firstTurnStop?.sessionId === sessionId) firstTurnStop = null;
  cancelReconciliation(sessionId);
  const request = activeChatRequests.get(sessionId);
  if (!request) return;
  request.invalidated = true;
  request.partialAnswer = "";
  request.baseMessages = [];
  activeChatRequests.delete(sessionId);
  request.controller.abort();
}

// A first turn can move from /chat to /chat/:id before a read settles.
// Apply project authorization results even after the initiating route unmounts.
function sourceWithdrawn(error: ApiError) {
  return error.status !== 401 && error.status !== 403 &&
    (error.code === "source_access_changed" || error.code === "socrates_message_not_found" ||
      (error.status === 404 && error.code === "socrates_feedback_message_not_found"));
}

function handleChatDenial(projectId: string, error: unknown) {
  if (!isSocratesAccessDenied(error)) return false;
  const chat = useChatStore.getState();
  if (sourceWithdrawn(error)) chat.invalidateSources(projectId);
  else if (error.status === 404 && ["session_not_found", "socrates_session_not_found"].includes(error.code)) return false;
  else chat.revokeProjectAccess(projectId, error.message);
  return true;
}

const streamObservers = new Set<() => void>();
let streamPaintPending = false;
function publishStream() {
  if (streamPaintPending) return;
  streamPaintPending = true;
  requestAnimationFrame(() => {
    streamPaintPending = false;
    for (const observer of streamObservers) observer();
  });
}
// Identity resets must stop work even while no chat route is mounted.
useChatStore.subscribe((state, previous) => {
  if (state.generation === previous.generation && state.projectId === previous.projectId) return;
  firstTurnStop = null;
  for (const id of reconciliationReads.keys()) cancelReconciliation(id);
  for (const [id, request] of activeChatRequests) {
    if (request.generation !== state.generation || request.projectId !== state.projectId) {
      withdrawRequest(id);
    }
  }
  publishStream();
});

const FAILED_ANSWER = "Socrates could not complete this answer. Try asking again.";
const SocratesMarkdown = lazy(() => import("../components/ui/SocratesMarkdown").then((module) => ({ default: module.SocratesMarkdown })));

function AnswerMarkdown({ content, streaming = false, citations, openTargets, primarySource }: {
  content: string; streaming?: boolean; citations?: Citation[]; openTargets?: OpenTarget[]; primarySource?: ResolvedOpenTarget;
}) {
  return (
    <Suspense fallback={<p className="whitespace-pre-wrap font-sans text-[14px] leading-relaxed text-[var(--text-default)]">{content}</p>}>
      <SocratesMarkdown content={content} streaming={streaming} citations={citations} openTargets={openTargets} primarySource={primarySource} />
    </Suspense>
  );
}

// Older providers could write arbitrary follow-ups and warning text. A
// server-generated degradation notice is independent of that channel.
function answerGuidance(payload?: SocratesHistoryMessage["answerPayloadJson"]) {
  const model = payload?.modelMetadata;
  if (model?.provider && model.provider !== "deterministic" && !model.degraded && model.guidanceVersion !== 1) {
    return { suggestions: [], limitations: [] };
  }
  return { suggestions: payload?.suggested_prompts ?? [], limitations: payload?.limitations ?? [] };
}

// A history row can be shown without being eligible to seed another chat.
// Only a unique user-authored turn in this session can carry a question pin.
function consistentQuestionHistory(sessionId: string, rows: SocratesHistoryMessage[]) {
  const guid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
  return guid.test(sessionId) && rows.every(row => row.sessionId === sessionId && guid.test(row.id)) &&
    new Set(rows.map(row => row.id.toLowerCase())).size === rows.length;
}

function reusableQuestion(message: SocratesHistoryMessage) {
  return message.role === "user" && !message.withheld && message.answerPayloadJson === null &&
    (message.responseStatus === null || message.responseStatus === "completed") &&
    !message.citations?.length && !message.openTargets?.length && !message.feedback?.length && !!message.content.trim();
}

function historyMessageToUi(message: SocratesHistoryMessage, canReview: boolean): Message | null {
  if (message.withheld) return {
    id: message.id, role: message.role, timestamp: message.createdAt, withheld: true,
    content: "This message is unavailable because its sources or permissions changed or could not be verified. Ask again to check current evidence.",
  };
  if (message.role === "assistant" && message.responseStatus === "streaming" && !message.content.trim()) return null;
  const payload = message.answerPayloadJson;
  const citations = payload?.citations?.length
    ? payload.citations.map((citation) => ({
        id: citation.id,
        evidenceNumber: citation.evidenceNumber,
        label: citation.label ?? "Source",
        excerpt: citation.excerpt ?? "",
        refId: citation.refId ?? "",
        sourceType: citation.sourceType ?? "unknown",
        confidence: citation.confidence,
        openTargetId: citation.openTargetId ?? null,
      }))
    : (message.citations ?? []).map((citation) => ({
        label: citation.label,
        excerpt: citation.excerpt ?? "",
        refId: citation.refId ?? "",
        sourceType: citation.sourceType ?? "unknown",
        confidence: citation.confidence == null ? undefined : Number(citation.confidence),
      }));
  const openTargets: OpenTarget[] = payload?.open_targets?.length
    ? payload.open_targets
    : (message.openTargets ?? []).map((target) => ({
        id: target.id,
        targetType: target.targetType,
        targetRef: target.targetPayloadJson,
      }));
  return {
    id: message.id,
    role: message.role,
    content: message.content.trim() || (message.responseStatus === "failed" ? FAILED_ANSWER : ""),
    timestamp: message.createdAt,
    isError: message.responseStatus === "failed",
    originalQuestion: canReview && reusableQuestion(message),
    citations,
    openTargets,
    ...answerGuidance(payload),
    confidence: payload?.confidence,
    artifact: payload?.artifact ?? undefined,
    sourceStates: payload?.sourceStates ?? {},
    modelMetadata: payload?.modelMetadata ?? {},
    feedback: message.feedback?.[0],
  };
}

function summaryToConversation(summary: SocratesSessionSummary): Conversation {
  return {
    id: summary.id,
    title: summary.title,
    preview: summary.preview,
    timestamp: summary.updatedAt,
    messageCount: summary.messageCount,
    hasArtifacts: false,
    messages: [],
  };
}

function historyToConversation(sessionId: string, history: SocratesHistoryMessage[]): Conversation {
  // Reject an ambiguous transcript before it can publish a question,
  // reply, preview, or duplicate keyboard target. UUID case is immaterial.
  const seen = new Set<string>();
  for (const row of history) {
    const id = typeof row?.id === "string" ? row.id.toLowerCase() : "";
    if (!id || /\s/.test(id) || seen.has(id) || (row.sessionId && row.sessionId !== sessionId)) {
      throw new ApiError({ status: 409, code: "ambiguous_history", message: "The conversation could not be verified." });
    }
    seen.add(id);
  }
  // Treat the server response as authoritative, but normalize ordering here as
  // a final guard against cache/proxy reordering and same-timestamp rows.
  const canReview = consistentQuestionHistory(sessionId, history);
  const messages = history
    .map(row => historyMessageToUi(row, canReview))
    .filter((message): message is Message => Boolean(message))
    .sort((left, right) => {
      const timestampOrder = Date.parse(left.timestamp) - Date.parse(right.timestamp);
      if (timestampOrder !== 0) return timestampOrder;
      if (left.role !== right.role) return left.role === "user" ? -1 : 1;
      return left.id.localeCompare(right.id);
    });
  const firstUser = messages.find((message) => message.role === "user");
  const latest = messages[messages.length - 1];
  return {
    id: sessionId,
    title: firstUser?.content.slice(0, 72) ?? "Socrates chat",
    preview: latest?.content.slice(0, 120) ?? "",
    timestamp: latest?.timestamp ?? new Date().toISOString(),
    messageCount: history.length,
    hasArtifacts: messages.some((message) => Boolean(message.artifact)),
    messages,
  };
}

function typingMessage(): Message {
  return {
    id: "typing",
    role: "assistant",
    content: "",
    timestamp: new Date().toISOString(),
    isStreaming: true,
  };
}

function streamingMessage(request: ActiveChatRequest): Message {
  return {
    id: request.assistantMessageId ?? "typing",
    role: "assistant",
    content: request.partialAnswer,
    timestamp: new Date().toISOString(),
    isStreaming: true,
  };
}

function requestServerCancellation(projectId: string, sessionId: string, request: ActiveChatRequest) {
  request.cancelRequested = true;
  if (!request.assistantMessageId || request.cancelPromise) return;
  request.cancelPromise = cancelSocratesV1(projectId, sessionId, request.assistantMessageId)
    .then((result) => result.cancelled);
  request.controller.abort(new DOMException("Cancelled", "AbortError"));
}

// ─── Typing indicator ─────────────────────────────────────────────────────────

function TypingIndicator() {
  const reduceMotion = useMotionPreference();
  return (
    <div className="flex items-center gap-2 py-1" role="status" aria-live="polite">
      <span className="flex items-center gap-1.5" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <motion.span
            key={i}
            className="h-2 w-2 rounded-full"
            style={{ background: "var(--teal)" }}
            animate={reduceMotion ? undefined : { scale: [0.5, 1, 0.5], opacity: [0.3, 1, 0.3] }}
            transition={{ duration: 0.9, repeat: Infinity, delay: i * 0.3, ease: "easeInOut" }}
          />
        ))}
      </span>
      <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]">Thinking…</span>
    </div>
  );
}

// ─── Message components ───────────────────────────────────────────────────────

function formatTime(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const h = d.getHours() % 12 || 12;
  const m = d.getMinutes().toString().padStart(2, "0");
  return `${h}:${m} ${d.getHours() >= 12 ? "PM" : "AM"}`;
}

const UserMessage = memo(function UserMessage({ msg }: { msg: Message }) {
  const prefersReducedMotion = useMotionPreference();
  return (
    <motion.div
      initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2, ease: "easeOut" }}
      className="flex justify-end"
    >
      <div className="max-w-[90%] sm:max-w-[65%]">
        <div className="rounded-2xl rounded-br-md px-4 py-3" style={{ background: "var(--bg-hover)", border: "1px solid var(--border-soft)" }}>
          <p id={`question-${msg.id}`} className="font-sans text-[14px] leading-relaxed text-[var(--text-default)]">{msg.content}</p>
        </div>
        <p className="mt-1 text-right font-mono text-[10px] text-[var(--text-muted)]">{formatTime(msg.timestamp)}</p>
      </div>
    </motion.div>
  );
});

function OpenTargetLink({ target, label }: { target: OpenTarget; label?: string }) {
  const resolved = resolveOpenTarget(target);
  if (!resolved) return null;
  const className = "font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--teal-text)] underline decoration-1 underline-offset-2";
  const ariaLabel = `${resolved.label}${label ? `: ${label}` : ""}`;
  return resolved.external ? (
    <a
      href={resolved.href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      aria-label={ariaLabel}
    >
      {resolved.label}
    </a>
  ) : (
    <Link to={resolved.href} className={className} aria-label={ariaLabel}>
      {resolved.label}
    </Link>
  );
}

function answerNotices(msg: Message) {
  const gaps = new Map<string, boolean>();
  for (const state of Object.values(msg.sourceStates ?? {})) {
    if (state.state === "ready" || !state.message || /^(?:Not searched for this question\.)$|did not need|was skipped/i.test(state.message)) continue;
    // Empty and unconfigured sources are routine; a failed search may
    // materially change an otherwise useful answer.
    const unavailable = state.state === "unavailable" && !/not (?:connected|configured|enabled)/i.test(state.message);
    gaps.set(state.message, unavailable || gaps.get(state.message) === true);
  }
  const warnings = new Set([...gaps].flatMap(([message, unavailable]) => unavailable ? [message] : []));
  const details = new Set([...gaps].flatMap(([message, unavailable]) => unavailable ? [] : [message]));
  for (const limitation of msg.limitations ?? []) {
    if (gaps.has(limitation)) continue;
    if (/^Project evidence was skipped because the prompt (?:was simple chat|did not ask about the project)\.$/i.test(limitation)) continue;
    if (/^(?:Communication messages(?: and GitHub evidence)? are evidence, not|GitHub evidence is not) accepted product truth unless accepted through review\.$/i.test(limitation)) {
      details.add(limitation);
    } else {
      warnings.add(limitation);
    }
  }
  return { warnings: [...warnings], details: [...details] };
}

function extractEvidenceFallback(msg: Message) {
  if (msg.isStreaming || !msg.modelMetadata?.degraded) return null;
  // Persisted answers and non-UI clients keep the full server explanation.
  // Move that exact opening note into the one visible warning on this view.
  const note = /^## Evidence-only fallback\r?\n\r?\n(The AI synthesis provider is unavailable,[^\r\n]+|I could not verify the generated answer against its citations\. Review these excerpts before using them\.)\r?\n\r?\n(?=\S)/.exec(msg.content);
  return note ? { explanation: note[1], body: msg.content.slice(note[0].length) } : null;
}

const AssistantMessage = memo(function AssistantMessage({
  msg,
  isTyping,
  onSuggestion,
  projectId,
  sessionId,
}: {
  msg: Message;
  isTyping?: boolean;
  onSuggestion?: (prompt: string, messageId: string) => void;
  projectId?: string;
  sessionId?: string;
}) {
  const prefersReducedMotion = useMotionPreference();
  const [citationOpen, setCitationOpen] = useState<number | null>(null);
  const [feedback, setFeedback] = useState(msg.feedback);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackReason, setFeedbackReason] = useState<Exclude<SocratesFeedbackReason, "helpful">>("incorrect");
  const [correctionText, setCorrectionText] = useState(msg.feedback?.correctionText ?? "");
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const feedbackRequest = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { feedbackRequest.current = null; }, [projectId, sessionId, msg.id]);
  const openTargets = msg.openTargets ?? [];
  const citationTargets = new Set((msg.citations ?? []).map((citation) => targetForCitation(citation, openTargets)));
  const standaloneTargets = openTargets.filter((target) => !citationTargets.has(target));
  const singleCitation = msg.citations?.length === 1 && standaloneTargets.length === 0 ? msg.citations[0] : undefined;
  const singleTarget = singleCitation && targetForCitation(singleCitation, openTargets);
  const resolvedSource = singleTarget && (!singleCitation?.openTargetId || singleTarget.id === singleCitation.openTargetId)
    ? resolveOpenTarget(singleTarget) : null;
  const primarySource = !msg.isError && resolvedSource && safeMarkdownUrl(resolvedSource.href) ? resolvedSource : undefined;
  const evidenceQuote = primarySource ? singleCitation?.excerpt : undefined;
  const { warnings, details } = msg.isStreaming ? { warnings: [], details: [] } : answerNotices(msg);
  const fallback = extractEvidenceFallback(msg);
  const sectionLinks = standaloneTargets.length > 0 && (
    <div className="mt-3 flex flex-wrap items-center gap-3" aria-label="Evidence links">
      {standaloneTargets.map((target, index) => (
        <OpenTargetLink key={target.id ?? `${target.targetType}-${index}`} target={target} />
      ))}
    </div>
  );
  const groupSections = fallback && msg.citations?.some(c => targetForCitation(c, openTargets)) &&
    standaloneTargets.length > 2 && standaloneTargets.every(target => target.targetType === "live_doc_section" && resolveOpenTarget(target));
  const degraded = msg.modelMetadata?.degraded;
  const evidenceOnly = fallback || msg.citations?.length || warnings.some((warning) => /evidence.only|retrieved evidence/i.test(warning));
  const warningPanel = !msg.isStreaming && (warnings.length > 0 || degraded) ? (
    <div role="status" aria-label="Answer limitations" className="my-3 rounded-lg border border-[var(--border-soft)] bg-[var(--tint-amber)] px-3 py-2">
      <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--amber-text)]">
        <TriangleAlert size={13} aria-hidden="true" />
        {degraded && evidenceOnly ? "Evidence-only fallback" : "Answer limitations"}
      </p>
      {fallback || warnings.length === 0 ? (
        <p className="mt-1 text-xs text-[var(--text-default)]">{fallback?.explanation ?? "AI synthesis did not complete; verify the answer before acting."}</p>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-[var(--text-default)]">
          {warnings.map((warning) => <li key={warning}>{warning}</li>)}
        </ul>
      ) : null}
    </div>
  ) : null;

  const submitFeedback = async (reason: SocratesFeedbackReason, correction?: string) => {
    if (!projectId || !sessionId || feedbackBusy || feedbackRequest.current) return;
    const request = Symbol();
    const {generation} = useChatStore.getState();
    const current = () => {
      const chat = useChatStore.getState();
      return feedbackRequest.current === request && chat.generation === generation &&
        chat.projectId === projectId && chat.activeId === sessionId && !chat.accessError;
    };
    feedbackRequest.current = request;
    if (!current()) { feedbackRequest.current = null; return; }
    setFeedbackBusy(true);
    setFeedbackError(null);
    try {
      const saved = await saveSocratesFeedback(projectId, sessionId, msg.id, {
        reason,
        correctionText: correction?.trim() || null,
      });
      if (!current()) return;
      setFeedback(saved);
      setFeedbackOpen(false);
    } catch (caught) {
      if (!current() || handleChatDenial(projectId, caught)) return;
      if (caught instanceof ApiError && caught.status === 404) {
        // A deleted session loses its draft. Other personal drafts remain.
        const chat = useChatStore.getState();
        chat.removeConversation(projectId, sessionId);
        chat.invalidateSources(projectId);
        return;
      }
      setFeedbackError(caught instanceof Error ? caught.message : "Feedback could not be saved.");
    } finally {
      if (current()) setFeedbackBusy(false);
      if (feedbackRequest.current === request) feedbackRequest.current = null;
    }
  };

  return (
    <motion.div
      initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2, ease: "easeOut" }}
      className="flex flex-col gap-2"
    >
      <div className="flex items-center gap-2">
        <SocratesLogo size={9} className="text-[var(--text-default)]" />
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">Socrates</span>
        <span style={{ color: "var(--text-faint)" }}>·</span>
        <span className="font-mono text-[10px] text-[var(--text-muted)]">{formatTime(msg.timestamp)}</span>
      </div>
      <div className="desk-answer">
        {isTyping && !msg.content ? (
          <TypingIndicator />
        ) : (
          <>
            {degraded ? warningPanel : null}
            {msg.isError ? (
              <div
                className="flex items-start gap-2.5 rounded-xl border px-4 py-3"
                style={{ borderColor: "rgba(200,74,74,0.35)", background: "rgba(200,74,74,0.05)" }}
              >
                <TriangleAlert size={15} strokeWidth={1.8} className="mt-0.5 flex-shrink-0" style={{ color: "#C84A4A" }} />
                <p className="font-sans text-[13.5px] leading-relaxed text-[var(--text-default)]">{msg.content}</p>
              </div>
            ) : (
              <AnswerMarkdown content={fallback?.body ?? msg.content} streaming={msg.isStreaming} citations={msg.citations} openTargets={openTargets} primarySource={primarySource} />
            )}
            {msg.isStreaming && msg.content ? (
              <span className="mt-2 inline-block font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]" role="status">Writing answer…</span>
            ) : null}
            {!primarySource && msg.citations && msg.citations.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {msg.citations.map((c: Citation, i: number) => {
                  const target = targetForCitation(c, openTargets);
                  return (
                  <div
                    key={c.id ?? `${c.sourceType}:${c.refId}:${i}`}
                    className="rounded-lg border px-3 py-2 text-left transition-colors hover:border-[var(--teal)]"
                    style={{ borderColor: "var(--border-soft)", background: "var(--bg-page)" }}
                  >
                    <button
                      type="button"
                      aria-expanded={citationOpen === i}
                      onClick={() => setCitationOpen(citationOpen === i ? null : i)}
                      className="block max-w-[420px] text-left"
                    >
                      <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-muted)]">{c.label}</span>
                    </button>
                    {citationOpen === i && c.excerpt && (
                      <p className="mt-0.5 max-w-[420px] font-sans text-[11px] italic text-[var(--text-muted)]">"{c.excerpt}"</p>
                    )}
                    {target ? <div className="mt-1.5"><OpenTargetLink target={target} label={c.label} /></div> : null}
                  </div>
                );})}
              </div>
            )}
            {groupSections ? (
              <details className="desk-answer-details">
                <summary className="cursor-pointer text-xs text-[var(--text-muted)]">
                  Related Live Doc sections ({standaloneTargets.length})
                </summary>
                {sectionLinks}
              </details>
            ) : sectionLinks}
            {!degraded ? warningPanel : null}
            {!msg.isStreaming && (details.length > 0 || evidenceQuote || (msg.confidence && msg.citations?.length)) ? (
              <details className="desk-answer-details">
                <summary className="cursor-pointer font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--text-muted)]">Answer details</summary>
                <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px] text-[var(--text-muted)]">
                  {evidenceQuote ? <li>Evidence excerpt: <q>{evidenceQuote}</q></li> : null}
                  {msg.confidence ? <li>{msg.confidence} confidence</li> : null}
                  {details.map((detail) => <li key={detail}>{detail}</li>)}
                </ul>
              </details>
            ) : null}
            {!msg.isStreaming && msg.artifact && (
              <section className="mt-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-4" aria-label={`Artifact: ${msg.artifact.title}`}>
                <p className="font-mono text-[9px] uppercase tracking-[0.12em] text-[var(--terracotta-text)]">{msg.artifact.type.replace(/_/g, " ")} artifact</p>
                <h3 className="mt-1 font-sans text-[14px] font-semibold text-[var(--text-default)]">{msg.artifact.title}</h3>
                {msg.artifact.contentMd ? <div className="mt-2"><AnswerMarkdown content={msg.artifact.contentMd} /></div> : null}
                <p className="mt-2 font-mono text-[9px] text-[var(--text-muted)]">{msg.artifact.sourceRefs?.length ?? 0} supporting source{msg.artifact.sourceRefs?.length === 1 ? "" : "s"}</p>
              </section>
            )}
            {msg.suggestions && msg.suggestions.length > 0 && onSuggestion && (
              <div className="mt-3 flex flex-wrap gap-2">
                {msg.suggestions.slice(0, 3).map((prompt, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => onSuggestion(prompt, msg.id)}
                    className="flex items-center gap-1.5 rounded-full border px-3 py-1.5 transition-all duration-150 hover:-translate-y-px hover:border-[var(--terracotta)]"
                    style={{ borderColor: "var(--border-soft)", background: "var(--bg-card)" }}
                  >
                    <Sparkles size={11} strokeWidth={1.8} style={{ color: "var(--terracotta)" }} />
                    <span className="font-sans text-[12px] text-[var(--text-default)]">{prompt}</span>
                  </button>
                ))}
              </div>
            )}
            {!msg.isStreaming && !msg.isError && projectId && sessionId ? (
              <div className="mt-3 border-t border-[var(--border-soft)] pt-2" aria-label="Socrates answer feedback">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--text-muted)]">Was this useful?</span>
                  <button type="button" disabled={feedbackBusy} aria-pressed={feedback?.reason === "helpful"} onClick={() => void submitFeedback("helpful")} className={feedback?.reason === "helpful" ? "rounded-md bg-[var(--tint-teal)] p-1.5 text-[var(--teal-text)]" : "rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-inset)] hover:text-[var(--text-default)]"} aria-label="Mark answer helpful"><ThumbsUp size={13} aria-hidden="true" /></button>
                  <button type="button" disabled={feedbackBusy} aria-pressed={Boolean(feedback && feedback.reason !== "helpful")} onClick={() => setFeedbackOpen((open) => !open)} className={feedback && feedback.reason !== "helpful" ? "rounded-md bg-[var(--tint-amber)] p-1.5 text-[var(--amber-text)]" : "rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-inset)] hover:text-[var(--text-default)]"} aria-label="Report an answer problem"><ThumbsDown size={13} aria-hidden="true" /></button>
                  {feedback ? <span className="text-[10px] text-[var(--text-muted)]">Feedback saved{feedback.needsHumanReview ? " · queued for human review" : ""}</span> : null}
                </div>
                {feedbackOpen ? <div className="mt-2 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-inset)] p-3"><label className="block font-mono text-[9px] uppercase tracking-[0.08em] text-[var(--text-muted)]">What went wrong?<select value={feedbackReason} onChange={(event) => setFeedbackReason(event.target.value as Exclude<SocratesFeedbackReason, "helpful">)} className="mt-1 block w-full rounded-md border border-[var(--border-soft)] bg-[var(--bg-elevated)] px-2.5 py-2 font-sans text-xs normal-case tracking-normal text-[var(--text-default)]"><option value="incorrect">Incorrect</option><option value="outdated">Outdated</option><option value="missing_evidence">Missing evidence</option><option value="wrong_source">Wrong source</option><option value="wrong_current_truth">Wrong current truth</option></select></label><label className="mt-2 block font-mono text-[9px] uppercase tracking-[0.08em] text-[var(--text-muted)]">Correction or context (optional)<textarea value={correctionText} maxLength={2000} onChange={(event) => setCorrectionText(event.target.value)} className="mt-1 min-h-20 w-full rounded-md border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-2.5 font-sans text-xs normal-case tracking-normal text-[var(--text-default)]" placeholder="What should Socrates have said or cited?" /></label><p className="mt-2 text-[10px] leading-4 text-[var(--text-muted)]">This creates a review case. It never changes accepted Product Brain truth automatically.</p><div className="mt-2 flex justify-end gap-2"><button type="button" disabled={feedbackBusy} onClick={() => setFeedbackOpen(false)} className="rounded-md border border-[var(--border-soft)] px-3 py-1.5 text-xs text-[var(--text-default)]">Cancel</button><button type="button" disabled={feedbackBusy} onClick={() => void submitFeedback(feedbackReason, correctionText)} className="rounded-md bg-[var(--terracotta)] px-3 py-1.5 text-xs text-white disabled:opacity-50">{feedbackBusy ? "Saving…" : "Save feedback"}</button></div></div> : null}
                {feedbackError ? <p className="mt-2 text-[10px] text-[#C84A4A]" role="alert">{feedbackError}</p> : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </motion.div>
  );
});

// ─── Chat input ───────────────────────────────────────────────────────────────

const SOURCE_SCOPES: SocratesScope[] = ["All", "Slack", "GitHub", "Docs"];

interface ChatInputProps {
  focusDraft: boolean;
  conversationId?: string;
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onStop: () => void;
  isGenerating: boolean;
  onDeepResearch: () => void;
  scope: SocratesScope;
  onScopeChange: (scope: SocratesScope) => void;
  onAttach: (file: File) => void;
  attachDisabled: boolean;
  isUploading: boolean;
}

function ChatInput({
  focusDraft,
  conversationId,
  value,
  onChange,
  onSend,
  onStop,
  isGenerating,
  onDeepResearch,
  scope,
  onScopeChange,
  onAttach,
  attachDisabled,
  isUploading,
}: ChatInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const tooLong = value.length > CHAT_MESSAGE_LIMIT;
  const sendDisabled = !isGenerating && (tooLong || !value.trim() || attachDisabled);

  useLayoutEffect(() => {
    const {projectId, generation, lastActiveByProject: selection} = useChatStore.getState();
    const resume = projectId && conversationId && selection[projectId] === conversationId &&
      firstTurnFocus.get(selection) === generation;
    firstTurnFocus.delete(selection);
    if (focusDraft || (resume && document.activeElement === document.body)) {
      textareaRef.current?.focus({preventScroll:true});
    }
  }, [focusDraft, conversationId]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const sizeComposer = () => {
      const short = window.innerHeight <= 520;
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, short ? Math.max(42, window.innerHeight * 0.18) : 144)}px`;
      // Keep the editing controls together when a quote or additional lines
      // grow the field. Leave readers alone while they are reading an answer.
      if (short && document.activeElement === el) {
        const panel = el.closest<HTMLElement>("[data-chat-scroll]");
        const card = composerRef.current?.getBoundingClientRect();
        if (!panel || !card) return;
        const viewport = panel.getBoundingClientRect();
        if (card.top < viewport.top || card.height > viewport.height) panel.scrollTop += card.top - viewport.top;
        else if (card.bottom > viewport.bottom) panel.scrollTop += card.bottom - viewport.bottom;
      }
    };
    sizeComposer();
    window.addEventListener("resize", sizeComposer);
    return () => window.removeEventListener("resize", sizeComposer);
  }, [value, focused]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (isGenerating) onStop();
      else if (!sendDisabled) onSend();
    }
  };

  return (
    <div
      className="flex-shrink-0 pb-3 pt-3 sm:pb-6 [@media(max-height:520px)]:py-1"
      style={{ background: "linear-gradient(to top, var(--bg-page) 60%, transparent)" }}
    >
      <div className="mx-auto max-w-[720px] px-3 sm:px-6">
        <div
          ref={composerRef}
          data-socrates-composer=""
          className="rounded-2xl border transition-all duration-150 [@media(max-height:520px)]:!p-2"
          style={{
            background: "var(--bg-card)",
            borderColor: focused ? "var(--terracotta)" : "var(--border-soft)",
            boxShadow: focused
              ? "0 2px 12px rgba(0,0,0,0.06)"
              : "0 2px 8px rgba(0,0,0,0.04)",
            padding: "12px 16px",
          }}
        >
          <textarea
            ref={textareaRef}
            aria-label="Ask Socrates anything about your project…"
            aria-invalid={tooLong || undefined}
            aria-describedby={tooLong ? "chat-message-limit" : undefined}
            value={value}
            onChange={(e) => {
              onChange(e.target.value);
            }}
            onKeyDown={handleKeyDown}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder="Ask Socrates anything about your project…"
            rows={1}
            className="w-full resize-none bg-transparent font-sans text-[14px] outline-none [@media(max-height:520px)]:block"
            style={{
              color: "var(--text-default)",
              maxHeight: 144,
              overflowY: "auto",
            }}
          />
          {tooLong && <p id="chat-message-limit" role="alert" className="mt-1 text-xs text-[var(--terracotta-text)]">
            Your message has {value.length.toLocaleString("en-US")} characters. Shorten it to {CHAT_MESSAGE_LIMIT.toLocaleString("en-US")} or fewer to send.
          </p>}
          <div className="mt-2 flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between">
            {/* Source scope toggles + Deep Research */}
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {SOURCE_SCOPES.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={scope === s}
                  onClick={() => onScopeChange(s)}
                  title={s === "All" ? "Search all project memory" : `Limit answers to ${s} evidence`}
                  className="h-6 rounded px-2 font-mono text-[10px] transition-colors"
                  style={{
                    background: scope === s ? "var(--teal)" : "var(--bg-inset)",
                    color: scope === s ? "#fff" : "var(--text-muted)",
                  }}
                >
                  {s}
                </button>
              ))}
              <span className="mx-0.5 h-3 w-px" style={{ background: "var(--border-soft)" }} />
              <DeepResearchButton onClick={onDeepResearch} />
            </div>

            <div className="flex items-center gap-1.5 self-end">
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.docx"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onAttach(file);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                aria-label={attachDisabled ? "Add a document after opening a project" : "Add a PDF or DOCX to project memory"}
                title={attachDisabled ? "Open a project to add documents" : "Add a PDF or DOCX to project memory"}
                disabled={attachDisabled || isUploading}
                onClick={() => fileInputRef.current?.click()}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-default)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isUploading ? (
                  <span aria-hidden className="h-3.5 w-3.5 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin" />
                ) : (
                  <Paperclip size={14} strokeWidth={1.7} />
                )}
              </button>
              <motion.button
                type="button"
                aria-label={isGenerating ? "Stop generating response" : "Send message"}
                whileHover={{ scale: value.trim() || isGenerating ? 1.06 : 1 }}
                whileTap={{ scale: 0.94 }}
                onClick={isGenerating ? onStop : onSend}
                disabled={sendDisabled}
                className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-white transition-all"
                style={{
                  background: value.trim() || isGenerating ? "var(--terracotta)" : "var(--text-default)",
                  opacity: sendDisabled ? 0.25 : 1,
                  cursor: sendDisabled ? "not-allowed" : "pointer",
                }}
              >
                {isGenerating ? (
                  <Square size={11} strokeWidth={0} className="fill-white" />
                ) : (
                  <ArrowUp size={16} strokeWidth={2.5} />
                )}
              </motion.button>
            </div>
          </div>
        </div>
        <p className="mt-1.5 text-center font-mono text-[9px] uppercase tracking-[0.12em] text-[var(--text-faint)]">
          Check sources before acting.
        </p>
      </div>
    </div>
  );
}

function ArtifactsHero() {
  return (
    <div className="flex max-w-full flex-col items-center text-center">
      <p className="mb-3 text-sm font-medium text-[var(--text-muted)]">Ask your project</p>
      <h1 data-testid="socrates-hero-word" className="font-sans text-[clamp(2.375rem,6vw,5.5rem)] font-semibold leading-none tracking-[-0.075em] text-[var(--text-default)]">
        Socrates
      </h1>
      <div className="mt-5 h-px w-12 bg-[var(--terracotta-text)]" aria-hidden="true"/>
    </div>
  );
}

// ─── Rotating suggestion ──────────────────────────────────────────────────────

const SUGGESTION_POOL = [
  { display: "SUMMARIZE THE PROJECT MEMORY", prompt: "Summarize the project memory." },
  { display: "WHAT DECISIONS ARE STILL OPEN?", prompt: "What decisions are still open?" },
  { display: "SUMMARIZE THIS WEEK'S CHANGES", prompt: "Summarize this week's changes." },
  { display: "WHAT'S BLOCKING THE NEXT RELEASE?", prompt: "What's blocking the next release?" },
  { display: "WHAT DO THE UPLOADED DOCS COVER?", prompt: "What do the uploaded docs cover?" },
  { display: "WHAT REQUIREMENTS ARE IN MEMORY?", prompt: "What requirements are in project memory?" },
  { display: "WHAT SHOULD A PM REVIEW NEXT?", prompt: "What should a PM review next?" },
  { display: "WHO OWNS THE AUTH MODULE?", prompt: "Who owns the auth module?" },
];

function RotatingSuggestion({ paused, onSelect }: { paused: boolean; onSelect: (p: string) => void }) {
  const [index, setIndex] = useState(0);
  const prefersReducedMotion = useMotionPreference();
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (paused || focused || prefersReducedMotion) return;
    const t = setInterval(() => setIndex((i) => (i + 1) % SUGGESTION_POOL.length), 3500);
    return () => clearInterval(t);
  }, [paused, focused, prefersReducedMotion]);

  const current = SUGGESTION_POOL[index];

  return (
    <div className="mb-3 flex justify-center">
      <AnimatePresence mode="popLayout">
        <motion.button
          key={index}
          type="button"
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={prefersReducedMotion ? undefined : { opacity: 0, y: -6 }}
          transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.25 }}
          onClick={() => onSelect(current.prompt)}
          className="flex cursor-pointer items-center gap-2 rounded-full border px-4 py-2 transition-all duration-150 hover:-translate-y-px"
          style={{ borderColor: "var(--border-soft)", background: "var(--bg-card)" }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg-card)"; }}
        >
          <Sparkles size={13} strokeWidth={1.8} style={{ color: "var(--terracotta)" }} />
          <span className="font-mono text-[10px] uppercase tracking-[0.14em]" style={{ color: "var(--text-default)" }}>
            {current.display}
          </span>
        </motion.button>
      </AnimatePresence>
    </div>
  );
}

// ─── Chat page ────────────────────────────────────────────────────────────────

export function ChatPage() {
  const { activeProject, user } = useAuth();
  const path = useParams<{ "*": string }>()["*"];
  const [params] = useSearchParams();
  const denied = useChatStore(state => state.projectId === activeProject?.id ? state.accessError : null);
  const generation = useChatStore(state => state.generation);
  // A denial from the rail, a background stream or this route must unmount
  // the same composer and dispose of its uploads, dialogs and local excerpts.
  if (denied) return <HistoryError message={denied} retry={() => useChatStore.setState({accessError: null})} />;
  return <WorkspaceChat key={JSON.stringify([user?.id, user?.orgId, activeProject?.id, activeProject?.projectRole, generation])}
    routeKey={JSON.stringify([path, params.getAll("message")])} />;
}

function WorkspaceChat({routeKey}: {routeKey: string}) {
  // Keep only a pending receipt and navigation ID across chat threads.
  // Reports still require fresh reads. Changing authority discards both.
  const pendingStart: PendingResearchStart = useRef(null);
  useLayoutEffect(() => () => discardResearchStart(pendingStart), []);
  const [recentRunId, rememberRun] = useState<string | null>(null);
  return <ProjectChat key={routeKey} pendingStart={pendingStart} recentRunId={recentRunId} onRememberRun={rememberRun} />;
}

function HistoryError({message, retry}: {message: string; retry: () => void}) {
  const description = useId();
  const action = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) action.current?.focus();
  }, []);
  return (
    <div className="flex h-full items-center justify-center px-6" role="alert">
      <div className="max-w-md rounded-xl border border-[rgba(200,74,74,0.35)] bg-[rgba(200,74,74,0.05)] px-5 py-4 text-center">
        <TriangleAlert className="mx-auto mb-2" size={18} style={{ color: "#C84A4A" }} />
        <p id={description} className="font-sans text-[14px] text-[var(--text-default)]">{message}</p>
        <button ref={action} aria-describedby={description} className="desk-secondary mt-3" type="button" onClick={retry}>Retry history</button>
      </div>
    </div>
  );
}

function ProjectChat({pendingStart, recentRunId, onRememberRun}: {
  pendingStart: PendingResearchStart;
  recentRunId: string | null;
  onRememberRun: (id: string | null) => void;
}) {
  const chatParams = useParams<{ "*": string }>();
  const conversationId = chatParams["*"]?.split("/")[0] || undefined;
  const [searchParams, setSearchParams] = useSearchParams();
  const researchParams = searchParams.getAll("researchRun");
  const savedResearchRun = researchParams.length === 1 && isResearchRunId(researchParams[0]) ? researchParams[0] : null;
  const setResearchRun = (id: string | null) => setSearchParams(current => {
    const next = new URLSearchParams(current);
    if (id) next.set("researchRun", id); else next.delete("researchRun");
    return next;
  }, { replace: true });
  const navigate = useNavigate();
  const { activeProject } = useAuth();
  const projectId = activeProject?.id ?? null;
  const draftConversationId = conversationId ?? null;
  const initialDraftSelection = useRef(useChatStore.getState().lastActiveByProject);
  const updateConversation = useChatStore((state) => state.updateConversation);
  const upsertConversation = useChatStore((state) => state.upsertConversation);
  const setConversations = useChatStore((state) => state.setConversations);
  const setProject = useChatStore((state) => state.setProject);
  const setActiveId = useChatStore((state) => state.setActiveId);
  const setDraft = useChatStore((state) => state.setDraft);
  const clearDraft = useChatStore((state) => state.clearDraft);
  const storedDraft = useChatStore((state) =>
    projectId ? state.drafts[chatDraftKey(projectId, draftConversationId)] ?? "" : ""
  );
  const routedConversation = useChatStore((state) =>
    conversationId && state.projectId === projectId
      ? state.conversations.find((conversation) => conversation.id === conversationId) ?? null
      : null
  );
  const addToast = useToastStore((s) => s.add);
  const prefersReducedMotion = useMotionPreference();

  const [messages, setMessages] = useState<Message[]>([]);
  const [isTyping, setIsTyping] = useState(false);
  // Older inbound links may still include a question. Consume it once,
  // remove it from history, and preserve the user's draft across reloads.
  const legacyQuestion = searchParams.get("prefill")?.trim();
  const sourceQuestion = useRef<ReturnType<typeof useChatStore.getState>["sourceQuestion"]>(useChatStore.getState().sourceQuestion ?? (
    !conversationId && projectId && legacyQuestion && legacyQuestion.length + (storedDraft ? storedDraft.length + 2 : 0) <= CHAT_MESSAGE_LIMIT
      ? {projectId, text: legacyQuestion} : null
  ));
  const hasQuestion = !conversationId && sourceQuestion.current?.projectId === projectId;
  const initialInput = hasQuestion ? [storedDraft, sourceQuestion.current?.text].filter(Boolean).join("\n\n") : storedDraft;
  const [input, setInput] = useState(initialInput);
  const inputRevision = useRef(0);
  useLayoutEffect(() => {
    // Keep the suggestion only in this composer. Leaving or reloading the
    // page restores the user's existing draft without a copied source excerpt.
    if (sourceQuestion.current) useChatStore.setState({sourceQuestion: null});
  }, []);
  // New chat records the selection before Router commits its navigation. A
  // keystroke can still reach this old route in that interval; persist it for
  // the explicitly selected new chat, never overwrite the previous draft.
  const isNewChatNavigationPending = () => {
    const state = useChatStore.getState();
    return Boolean(projectId && conversationId && state.projectId === projectId && state.activeId === null &&
      state.lastActiveByProject !== initialDraftSelection.current && state.lastActiveByProject[projectId] === null);
  };
  const updateDraftInput = (value: string) => {
    inputRevision.current++;
    setInput(value);
    if (projectId && !sourceQuestion.current) setDraft(projectId, isNewChatNavigationPending() ? null : draftConversationId, value);
  };
  const scope = useChatStore((state) => state.sourceScope);
  const setScope = useChatStore((state) => state.setSourceScope);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [uploadFailed, setUploadFailed] = useState(false);
  const uploadRef = useRef<{ projectId: string; file: File; operationId: string; controller: AbortController | null } | null>(null);
  useEffect(() => {
    setIsUploading(false);
    setUploadNotice(null);
    setUploadFailed(false);
    return () => { uploadRef.current?.controller?.abort(); uploadRef.current = null; };
  }, [projectId]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const resumeStart = !savedResearchRun && !!pendingStart.current;
  const [deepResearchOpen, setDeepResearchOpen] = useState(resumeStart);
  const [deepResearchMinimized, setDeepResearchMinimized] = useState(resumeStart);
  const [deepResearchElapsed, setDeepResearchElapsed] = useState(0);
  const [researchPhase, setResearchPhase] = useState<DeepResearchPhase>(resumeStart ? "starting" : "configure");
  const [historyLoading, setHistoryLoading] = useState(Boolean(conversationId));
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const authorized = useRef(false);
  const authorizationRead = useRef<Promise<void> | null>(null);
  const questionRead = useRef<AbortController | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  useLayoutEffect(() => () => { questionRead.current?.abort(); }, []);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [shortViewport, setShortViewport] = useState(() => window.innerHeight <= 520);
  useLayoutEffect(() => {
    // A focused reader control may have scrolled the document before the
    // route changed. Chat owns its own scrollport below the project header.
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
    const resize = () => setShortViewport(window.innerHeight <= 520);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const trackReadingPosition = (event: React.UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    // A short window shares its scrollport with the composer. Being near
    // it does not mean that the reader has finished reading the answer.
    pinnedToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < (shortViewport ? 2 : 80);
    setShowJumpToLatest(!pinnedToBottom.current);
  };
  const handleConversationKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.defaultPrevented ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const pane = event.currentTarget;
    // Commit a single step before a streaming update can change the
    // layout. Overlap successive pages so a short answer and its source
    // remain readable together. Leave nested controls' native keys alone.
    const end = Math.max(0, pane.scrollHeight - pane.clientHeight);
    const step = Math.max(1, Math.floor(pane.clientHeight * 0.6));
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = end; break;
      case "PageUp": next = Math.max(0, pane.scrollTop - step); break;
      case "PageDown": next = Math.min(end, pane.scrollTop + step); break;
      default: return;
    }
    event.preventDefault();
    pane.scrollTop = next;
    pinnedToBottom.current = next === end && (event.key === "End" || event.key === "PageDown");
    setShowJumpToLatest(next < end);
  };
  const requestInFlightRef = useRef(false);
  const mountedRef = useRef(false);
  useLayoutEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const visibleRoute = useRef({ projectId, conversationId });
  visibleRoute.current = { projectId, conversationId };
  const hasMessages = messages.length > 0;
  const firstUnavailableReply = messages.find(row => row.role === "assistant" && row.withheld);
  const canRevisitQuestions = !!conversationId && !!firstUnavailableReply && messages.some(row => row.originalQuestion);
  const targetIds = searchParams.getAll("message");
  const targetRequested = Boolean(conversationId && targetIds.length);
  const matchingRows = targetRequested && targetIds.length === 1
    ? messages.filter(row => row.id === targetIds[0]) : [];
  const linkedMessage = matchingRows.length === 1 && !matchingRows[0].withheld ? matchingRows[0] : null;
  const linkedRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!targetRequested || historyLoading || historyError) return;
    linkedRef.current?.focus({preventScroll:true});
    linkedRef.current?.scrollIntoView?.({block:"center"});
  }, [targetRequested, historyLoading, historyError, linkedMessage?.id]);
  const [announcement, setAnnouncement] = useState("");
  const wasReplying = useRef(false);
  const previousWithdrawals = useRef(new Set<string>());
  useEffect(() => {
    const withdrawals = new Set(messages.filter(row => row.withheld).map(row => row.id));
    const last = messages[messages.length - 1];
    if ([...withdrawals].some(id => !previousWithdrawals.current.has(id))) {
      setAnnouncement("Some messages were removed. Sources or permissions changed or could not be verified.");
    } else if (isTyping) {
      setAnnouncement("");
    } else if (wasReplying.current && last?.role === "assistant" && !last.isStreaming && !last.withheld) {
      setAnnouncement(last.isError ? "The response did not complete." : "Socrates finished answering.");
    }
    previousWithdrawals.current = withdrawals;
    wasReplying.current = isTyping;
  }, [isTyping, messages]);

  // Each route instance observes the authorized request, rather than relying
  // on callbacks captured by the instance that initiated it. Transient tokens
  // are frame-batched and never persisted to storage.
  useEffect(() => {
    const paint = () => {
      const state = useChatStore.getState();
      if (!projectId || state.projectId !== projectId || !authorized.current) return;
      // A first message can receive its server ID while this route is away.
      // Follow the remembered selection on remount, not a stale route callback.
      if (!conversationId && state.activeId) {
        // The first status read may still be pending when the chat restores.
        const research = savedResearchRun ? `?researchRun=${savedResearchRun}` : "";
        navigate(`/chat/${state.activeId}${research}`, { replace: true });
        return;
      }
      const pending = activeChatRequests.get(conversationId ?? `pending:${projectId}`);
      if (pending && pending.projectId === projectId && pending.generation === state.generation) {
        setMessages([...pending.baseMessages, streamingMessage(pending)]);
        setIsTyping(true);
      } else {
        setIsTyping(false);
      }
    };
    streamObservers.add(paint);
    paint();
    return () => { streamObservers.delete(paint); };
  }, [projectId, conversationId, navigate, savedResearchRun]);

  // Clear the render cache before paint when the active tenant changes.
  useLayoutEffect(() => {
    if (!projectId) return;
    const previous = useChatStore.getState();
    setProject(projectId, activeProject?.projectRole);
    if (!conversationId && sourceQuestion.current?.projectId === projectId && useChatStore.getState().activeId) {
      setActiveId(null);
    }
    if (previous.projectId === projectId) return;
    setMessages([]);
    setIsTyping(false);
    setActiveConvId(null);
    setHistoryError(null);
  }, [projectId, activeProject?.projectRole, setProject, setActiveId, conversationId]);

  // Warm the short-lived, project-scoped evidence snapshot while the user is
  // reading or typing. This never blocks chat rendering and performs no model
  // call; it only coalesces the reads Socrates would otherwise repeat.
  useEffect(() => {
    if (!projectId || historyLoading || !authorized.current) return;
    const controller = new AbortController();
    const { generation } = useChatStore.getState();
    const windowWithIdle = window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const run = () => {
      if (controller.signal.aborted) return;
      void prewarmSocratesV1(projectId, controller.signal).catch(error => {
        const state = useChatStore.getState();
        if (controller.signal.aborted || !mountedRef.current || !authorized.current ||
            state.projectId !== projectId || state.generation !== generation) return;
        // Warmup is optional, but an explicit loss of access still applies to
        // the visible answer. An older server may not implement this route.
        if (error instanceof ApiError && (error.status === 401 || error.status === 403 ||
            (error.status === 404 && error.code === "project_not_found"))) {
          state.revokeProjectAccess(projectId, error.message);
        }
      });
    };
    if (windowWithIdle.requestIdleCallback) {
      const idleId = windowWithIdle.requestIdleCallback(run, { timeout: 1500 });
      return () => { controller.abort(); windowWithIdle.cancelIdleCallback?.(idleId); };
    }
    const timeoutId = window.setTimeout(run, 700);
    return () => { controller.abort(); window.clearTimeout(timeoutId); };
  }, [historyLoading, projectId]);

  useLayoutEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const generation = useChatStore.getState().generation;
    const current = () => !signal.aborted && useChatStore.getState().generation === generation &&
      useChatStore.getState().projectId === projectId;
    authorized.current = false;
    setHistoryLoading(true);
    setHistoryError(null);
    if (conversationId) cancelReconciliation(conversationId);
    // The rail and the route must agree. Never reuse an earlier title, body,
    // citation, upload or attachment while a new route is awaiting permission.
    useChatStore.setState({ conversations: [] });
    setMessages([]);
    setIsTyping(false);
    setActiveConvId(conversationId ?? null);

    const load = async () => {
      if (conversationId) {
        try {
          const inFlight = activeChatRequests.get(conversationId);
          let history = await getSocratesHistory(projectId, conversationId, signal);
          if (!current()) return;
          // A returning reader can race the final history read of the same
          // stream. Honor either withdrawal, otherwise use the later request.
          if (inFlight?.completionRead && !history.some(row => row.withheld)) {
            history = await inFlight.completionRead;
            if (!current()) return;
          }
          const conversation = historyToConversation(conversationId, history);
          if (history.some(message => message.withheld)) withdrawRequest(conversationId);
          if (firstTurnStop?.sessionId === conversationId) {
            const {assistantId, confirmed} = firstTurnStop;
            firstTurnStop = null;
            if (!history.some(row => row.id === assistantId)) {
              conversation.messages.push({id: assistantId, role: "assistant", content: stopStatus(confirmed),
                timestamp: new Date().toISOString(), isError: true});
            }
          }
          const pending = activeChatRequests.get(conversationId);
          if (pending) {
            // Keep only the current unsaved question alongside the freshly
            // authorized prefix. Never resurrect an old assistant response.
            const question = pending.baseMessages[pending.baseMessages.length - 1];
            const rows = conversation.messages.filter(row => row.id !== pending.assistantMessageId);
            if (question && !rows.some(row => row.id.toLowerCase() === question.id.toLowerCase())) rows.push(question);
            pending.baseMessages = rows;
            // The first accepted user message may precede the session summary.
            // Preserve only that in-flight question and the authorized prefix.
            conversation.messages = rows;
          }
          authorized.current = true;
          upsertConversation(conversation);
          setActiveId(conversationId);
          setMessages(pending ? [...pending.baseMessages, streamingMessage(pending)] : conversation.messages);
          setIsTyping(Boolean(pending));
        } catch (caught) {
          if (!current()) return;
          authorized.current = false;
          if (handleChatDenial(projectId, caught)) return;
          withdrawRequest(conversationId);
          if (caught instanceof ApiError && (caught.status === 404 || caught.code === "ambiguous_history")) {
            useChatStore.getState().removeConversation(projectId, conversationId);
          }
          setMessages([]);
          setIsTyping(false);
          setHistoryError(caught instanceof Error ? caught.message : "This conversation could not be loaded.");
          return;
        } finally {
          if (current()) setHistoryLoading(false);
        }
      }
      try {
        const summaries = await listSocratesSessions(projectId, signal);
        if (!current()) return;
        setConversations(summaries.filter(row => row.projectId === projectId).map(summaryToConversation));
        if (!conversationId) {
          authorized.current = true;
          publishStream();
        }
      } catch (caught) {
        if (!current()) return;
        if (handleChatDenial(projectId, caught)) {
          authorized.current = false;
          return;
        }
        if (!conversationId || !authorized.current) {
          setHistoryError(caught instanceof Error ? caught.message : "Conversation history could not be loaded.");
        }
      } finally {
        if (!signal.aborted && !conversationId) setHistoryLoading(false);
      }
    };
    authorizationRead.current = load();
    return () => { authorized.current = false; authorizationRead.current = null; controller.abort(); };
  }, [conversationId, projectId, historyAttempt, setActiveId, setConversations, upsertConversation]);

  const accessBlocked = Boolean(historyError && !authorized.current);
  useLayoutEffect(() => {
    if (!accessBlocked) return;
    const upload = uploadRef.current;
    uploadRef.current = null;
    upload?.controller?.abort();
    setUploadNotice(null);
    setUploadFailed(false);
    setIsUploading(false);
    discardResearchStart(pendingStart);
    setDeepResearchOpen(false);
    setDeepResearchMinimized(false);
  }, [accessBlocked, pendingStart]);

  // Only a successfully hydrated route may observe later stream completions.
  useEffect(() => {
    if (!authorized.current || !conversationId) return;
    const pending = activeChatRequests.get(conversationId);
    if (pending) setMessages([...pending.baseMessages, streamingMessage(pending)]);
    else setMessages(routedConversation?.messages ?? []);
    setIsTyping(Boolean(pending));
  }, [conversationId, routedConversation]);

  // Keep drafts scoped to both workspace and conversation. The persisted
  // store survives route unmounts and reloads within the signed-in tab.
  useEffect(() => {
    if (!sourceQuestion.current) setInput(storedDraft);
  }, [draftConversationId, projectId, storedDraft]);

  useEffect(() => {
    if (!searchParams.has("prefill")) return;
    const clean = new URLSearchParams(searchParams);
    clean.delete("prefill");
    setSearchParams(clean, {replace: true});
    if (!hasQuestion && legacyQuestion) addToast("Open a new chat with room in the draft to use this question.", "info");
  }, [searchParams, setSearchParams, hasQuestion, legacyQuestion, addToast]);

  useEffect(() => {
    if (!targetRequested && pinnedToBottom.current) bottomRef.current?.scrollIntoView({ behavior: "auto" });
  }, [messages, isTyping, targetRequested]);

  const sendMessage = async (text: string, suggestion?: Extract<SocratesQuestionSource, {kind: "suggestion"}>) => {
    // Wait for the new route rather than submit a new-chat draft into the old
    // server session while its navigation is still pending.
    if (isNewChatNavigationPending() || !authorized.current) return;
    if (text.length > CHAT_MESSAGE_LIMIT) return;
    const trimmed = text.trim();
    const currentConvId = activeConvId ?? conversationId ?? null;
    const submittedDraftId = draftConversationId;
    if (!trimmed || requestInFlightRef.current || activeChatRequests.has(currentConvId ?? `pending:${projectId}`)) return;

    if (!projectId) {
      addToast("Open or create a project before asking Socrates.", "info");
      return;
    }

    if (currentConvId) cancelReconciliation(currentConvId);
    firstTurnStop = null;
    requestInFlightRef.current = true;
    const generation = useChatStore.getState().generation;
    const selectionAtSubmit = useChatStore.getState().lastActiveByProject;
    const isCurrentIdentity = () => !activeRequest.invalidated && generation === useChatStore.getState().generation && useChatStore.getState().projectId === projectId;
    const isVisible = () => mountedRef.current && isCurrentIdentity() && visibleRoute.current.projectId === projectId &&
      (visibleRoute.current.conversationId ?? null) === (convId ?? null);
    let convId = currentConvId;
    const userMsg: Message = {
      id: makeMessageId(),
      role: "user",
      content: trimmed,
      timestamp: new Date().toISOString(),
    };
    const baseMessages = [...messages.filter((message) => message.id !== "typing"), userMsg];

    const handoff = hasQuestion ? sourceQuestion.current : null;
    const submittedRevision = inputRevision.current;
    // Clicking a follow-up submits a separate prompt. Never clear the user's
    // draft or copy a generated prompt into it after a failed request.
    if (!suggestion) {
      sourceQuestion.current = null;
      setInput("");
      clearDraft(projectId, submittedDraftId);
    }

    const controller = new AbortController();
    const activeRequest: ActiveChatRequest = {
      projectId,
      generation,
      baseMessages,
      controller,
      assistantMessageId: null,
      partialAnswer: "",
      cancelRequested: false,
      cancelPromise: null,
    };
    const pendingRequestId = convId ?? `pending:${projectId}`;
    activeChatRequests.set(pendingRequestId, activeRequest);
    publishStream();
    const typingPlaceholder = typingMessage();
    setMessages([...baseMessages, typingPlaceholder]);
    setIsTyping(true);

    let assistantMsg: Message;
    try {
      const answer = await streamSocratesV1(projectId, trimmed, convId, {
        scope,
        questionSource: suggestion ?? handoff?.questionSource,
        signal: controller.signal,
        handlers: {
          onMessageCreated: (message) => {
            if (!isCurrentIdentity()) { controller.abort(); return; }
            activeRequest.assistantMessageId = message.assistantMessageId;
            if (message.userMessageId) userMsg.id = message.userMessageId;
            const acceptedSessionId = message.sessionId ?? convId;
            if (!acceptedSessionId) return;
            if (!convId) {
              const stillOnNewChat = isVisible();
              convId = acceptedSessionId;
              activeChatRequests.delete(pendingRequestId);
              activeChatRequests.set(convId, activeRequest);
              upsertConversation({
                id: convId,
                title: trimmed.slice(0, 40),
                preview: trimmed.slice(0, 80),
                timestamp: message.createdAt,
                messageCount: baseMessages.length,
                hasArtifacts: false,
                messages: baseMessages,
              });
              // Preserve the accepted chat across navigation, but never steal
              // selection after the user explicitly chose another/new chat.
              const selectionUnchanged = useChatStore.getState().lastActiveByProject === selectionAtSubmit;
              if (selectionUnchanged) setActiveId(convId);
              if (stillOnNewChat && selectionUnchanged) {
                setActiveConvId(convId);
                setActiveId(convId);
                // Keying by route removes the focused composer on the first accepted
                // turn. Carry focus only when the user is still working there.
                if (document.activeElement?.closest("[data-socrates-composer]")) {
                  firstTurnFocus.set(useChatStore.getState().lastActiveByProject, generation);
                }
                navigate(`/chat/${convId}`, { replace: true });
              }
            } else {
              updateConversation(convId, (conversation: Conversation) => ({
                ...conversation,
                title: conversation.messageCount === 0 ? trimmed.slice(0, 40) : conversation.title,
                messages: baseMessages,
                messageCount: baseMessages.length,
                preview: trimmed.slice(0, 80),
              }));
            }
            if (activeRequest.cancelRequested) requestServerCancellation(projectId, acceptedSessionId, activeRequest);
            publishStream();
          },
          onDelta: (_delta, accumulated) => {
            if (!isCurrentIdentity()) { controller.abort(); return; }
            activeRequest.partialAnswer = accumulated;
            publishStream();
          },
          onReconnect: (attempt, maxAttempts) => {
            addToast(`Reconnecting to Socrates (${attempt}/${maxAttempts})…`, "info");
          }
        }
      });
      if (controller.signal.aborted || !convId) return;
      assistantMsg = {
        id: answer.message.assistantMessageId,
        role: "assistant",
        content: answer.answer_md?.trim() || "I couldn't find anything in project memory to answer that.",
        timestamp: new Date().toISOString(),
        citations: answer.citations ?? [],
        openTargets: answer.open_targets ?? [],
        confidence: answer.confidence ?? "medium",
        ...answerGuidance(answer),
        artifact: answer.artifact ?? undefined,
        sourceStates: answer.sourceStates ?? {},
        modelMetadata: answer.modelMetadata ?? {},
      };
    } catch (error) {
      if (!isCurrentIdentity()) return;
      const key = chatDraftKey(projectId, submittedDraftId);
      const untouched = inputRevision.current === submittedRevision && !(key in useChatStore.getState().drafts);
      if (isSocratesAccessDenied(error) && sourceWithdrawn(error) && !activeRequest.assistantMessageId && !suggestion && storedDraft && untouched) {
        // Restore only the original authored text, never the withdrawn quote.
        setDraft(projectId, submittedDraftId, storedDraft);
      }
      if (handleChatDenial(projectId, error)) return;
      if (!activeRequest.assistantMessageId) {
        if (isVisible()) setMessages(activeRequest.baseMessages.slice(0, -1));
        if (!suggestion && untouched) {
          if (isVisible()) {
            sourceQuestion.current = handoff;
            setInput(text);
          }
          // Only the user's pre-handoff draft can cross a navigation or reload.
          if (!handoff || storedDraft) setDraft(projectId, submittedDraftId, handoff ? storedDraft : text);
        }
        addToast(error instanceof Error ? error.message : "Socrates could not accept that message.", "error");
        return;
      }
      if (controller.signal.aborted || (error as Error)?.name === "AbortError") {
        let cancellationConfirmed = false;
        try {
          cancellationConfirmed = Boolean(await activeRequest.cancelPromise);
        } catch (denial) {
          if (!isCurrentIdentity() || handleChatDenial(projectId, denial)) return;
          addToast("Cancellation wasn’t confirmed. Reload to check the response.", "error");
        }
        if (!currentConvId && convId && isCurrentIdentity()) {
          firstTurnStop = {sessionId: convId, assistantId: activeRequest.assistantMessageId, confirmed: cancellationConfirmed};
        }
        assistantMsg = {
          id: activeRequest.assistantMessageId ?? makeMessageId(),
          role: "assistant",
          content: stopStatus(cancellationConfirmed),
          timestamp: new Date().toISOString(),
          isError: true,
        };
      } else {
      assistantMsg = {
        id: makeMessageId(),
        role: "assistant",
        content:
          "I couldn't reach project memory just now. Check that documents are uploaded and try again in a moment.",
        timestamp: new Date().toISOString(),
        isError: true,
      };
      }
    } finally {
      requestInFlightRef.current = false;
      if (activeChatRequests.get(pendingRequestId) === activeRequest) activeChatRequests.delete(pendingRequestId);
      if (convId && activeChatRequests.get(convId) === activeRequest) activeChatRequests.delete(convId);
      publishStream();
      if (isVisible()) setIsTyping(false);
    }

    if (!convId || !isCurrentIdentity()) return;
    const settledConvId = convId;
    const finalMessages = [...activeRequest.baseMessages, assistantMsg];
    const storeFinalMessages = (nextMessages: Message[]) => {
      if (!isCurrentIdentity()) return;
      updateConversation(settledConvId, (c: Conversation) => ({
        ...c,
        title: c.messageCount === 0 ? trimmed.slice(0, 40) : c.title,
        messages: nextMessages,
        messageCount: nextMessages.length,
        hasArtifacts: Boolean(assistantMsg.artifact) || c.hasArtifacts,
        preview: assistantMsg.content.slice(0, 80),
      }));
    };

    // The completed stream response is authoritative and already persisted by
    // the API. Paint it immediately; a cross-region history read must never
    // hold the visible final answer or its metadata behind another round trip.
    if (isVisible()) setMessages(finalMessages);
    storeFinalMessages(finalMessages);

    const check = new AbortController();
    cancelReconciliation(settledConvId);
    reconciliationReads.set(settledConvId, check);
    activeRequest.completionRead = getSocratesHistory(projectId, settledConvId, check.signal);
    void activeRequest.completionRead.then((rows) => {
      if (check.signal.aborted || !isCurrentIdentity()) return;
      const verified = historyToConversation(settledConvId, rows);
      // Cancellation is a local status, not a retained answer. Keep it only
      // when the backend has no assistant row or withheld material to display.
      if (assistantMsg.isError && !rows.some(row => row.withheld || row.id === assistantMsg.id)) {
        verified.messages.push(assistantMsg);
      }
      updateConversation(settledConvId, () => verified);
      if (isVisible()) setMessages(verified.messages);
    }).catch(caught => {
      if (check.signal.aborted || !isCurrentIdentity()) return;
      if (handleChatDenial(projectId, caught)) return;
      useChatStore.getState().removeConversation(projectId, settledConvId);
      if (isVisible()) {
        authorized.current = false;
        setMessages([]);
        setHistoryError(caught instanceof Error ? caught.message : "This conversation could not be verified.");
      }
    }).finally(() => {
      if (reconciliationReads.get(settledConvId) === check) reconciliationReads.delete(settledConvId);
    });
  };

  // Settled rows keep a stable callback while its implementation sees current
  // state. Streaming a new answer need not rerender old Markdown/citations.
  const sendRef = useRef(sendMessage);
  useLayoutEffect(() => { sendRef.current = sendMessage; });
  const onSuggestion = useCallback((prompt: string, messageId: string) => {
    void sendRef.current(prompt, {kind: "suggestion", messageId});
  }, []);

  const stopGeneration = () => {
    const convId = activeConvId ?? conversationId;
    if (!projectId) return;
    const request = activeChatRequests.get(convId ?? `pending:${projectId}`);
    if (!request || request.projectId !== projectId || request.cancelRequested) return;
    if (convId) requestServerCancellation(projectId, convId, request);
    else request.cancelRequested = true; // onMessageCreated will supply both server IDs.
    addToast(request.cancelPromise ? "Stopping Socrates…" : "Waiting for Socrates to accept the response, then stopping it…", "info");
  };

  const reviewQuestion = async (question: Message) => {
    if (!projectId || !conversationId || !question.originalQuestion || !authorized.current ||
        questionRead.current || requestInFlightRef.current || isUploading || isNewChatNavigationPending()) return;
    const check = authorizationRead.current;
    const { generation } = useChatStore.getState();
    const controller = new AbortController();
    const current = () => {
      const state = useChatStore.getState();
      return !controller.signal.aborted && check === authorizationRead.current && authorized.current &&
        state.projectId === projectId && state.activeId === conversationId && state.generation === generation &&
        !state.accessError && !requestInFlightRef.current && !isNewChatNavigationPending();
    };
    questionRead.current = controller;
    setReviewingId(question.id);
    try {
      // The visible old turn may have changed since opening this session. The
      // fresh draft must never include the unavailable answer or its sources.
      const rows = await getSocratesHistory(projectId, conversationId, controller.signal);
      if (!current()) return;
      const originals = rows.filter(row => row.id === question.id);
      // A question and reply can share a timestamp. The owner selects a
      // specific question, so no association depends on transcript ordering.
      const prior = originals[0];
      if (!consistentQuestionHistory(conversationId, rows) || originals.length !== 1 ||
          !reusableQuestion(prior) || prior.content.trim() !== question.content ||
          !rows.some(row => row.id === firstUnavailableReply?.id && row.role === "assistant" && row.withheld)) {
        useChatStore.getState().invalidateSources(projectId);
        return;
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(question.content));
      if (!current()) return;
      const questionDigest = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (useChatStore.getState().drafts[chatDraftKey(projectId, null)]) {
        addToast("You already have a draft in a new chat. Send or clear it first.", "info");
        return;
      }
      const error = suggestQuestion(projectId, prior.content.trim(), "All", {
        kind: "prior_question", sessionId: conversationId, messageId: prior.id, questionDigest
      });
      if (error) addToast(error, "info");
      else navigate("/chat");
    } catch (error) {
      if (current() && !handleChatDenial(projectId, error)) useChatStore.getState().invalidateSources(projectId);
    } finally {
      if (questionRead.current === controller) questionRead.current = null;
      if (!controller.signal.aborted) setReviewingId(null);
    }
  };

  const handleAttach = async (file: File, retry = false) => {
    const projectId = activeProject?.id;
    // A file picker can return while the route's first read is settling.
    // Wait for that exact read without starting an upload on a denied route.
    const check = authorizationRead.current;
    const { generation } = useChatStore.getState();
    const sameRoute = () => {
      const state = useChatStore.getState();
      return mountedRef.current && check === authorizationRead.current && authorized.current &&
        state.projectId === projectId && state.generation === generation && !state.accessError;
    };
    if (!authorized.current && check) await check;
    if (!sameRoute() || uploadRef.current?.controller) return;
    if (!projectId) {
      addToast("Open or create a project first.", "info");
      return;
    }
    if (!/\.(pdf|docx)$/i.test(file.name)) {
      addToast("Only PDF or DOCX files can be added to memory.", "error");
      return;
    }
    if (file.size > 25 * 1024 * 1024) { addToast("File must be under 25 MB.", "error"); return; }
    const prior = uploadRef.current;
    const attempt = retry && prior?.projectId === projectId ? prior : { projectId, file, operationId: createDocumentUploadOperationId(), controller: null as AbortController | null };
    const controller = new AbortController();
    attempt.controller = controller;
    uploadRef.current = attempt;
    const current = () => sameRoute() && uploadRef.current === attempt && attempt.controller === controller;
    setIsUploading(true);
    setUploadFailed(false);
    setUploadNotice(retry ? "Checking previous upload…" : "0% uploaded");
    try {
      let received = false;
      if (retry) {
        try {
          const result = await reconcileDocumentUpload(projectId, attempt.operationId, controller.signal);
          if (result.status === "failed") throw new Error("The file was received but processing failed. Open Memory to review it; it has not been uploaded again.");
          received = true;
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404 && error.code === "upload_operation_not_found")) throw error;
        }
      }
      if (!current()) return;
      if (controller.signal.aborted) throw new ApiError({ status: 0, code: "cancelled", message: "Upload stopped." });
      if (!received) await uploadDoc(projectId, file, {
        signal: controller.signal, operationId: attempt.operationId,
        onProgress: ({ percent, phase }) => { if (current()) setUploadNotice(phase === "processing" ? "File sent — waiting for server confirmation…" : `${percent ?? 0}% uploaded`); },
      });
      if (current()) { setUploadNotice("File received. Open Memory for processing status."); addToast(`Received "${file.name}" in project memory.`, "success"); uploadRef.current = null; }
    } catch (error) {
      if (current()) {
        if (error instanceof ApiError && error.status === 403 && error.code === "manager_access_required") {
          // Upload privileges can be stricter than chat privileges. Forget the
          // file and all rendered context. The new generation reopens only a
          // freshly authorized history and preserves independent typed drafts.
          uploadRef.current = null;
          useChatStore.setState({ generation: generation + 1, conversations: [], sourceQuestion: null });
          addToast("You don’t have permission to upload files here. Checking chat access again.", "error");
          return;
        }
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          uploadRef.current = null;
          useChatStore.getState().revokeProjectAccess(projectId, error.message);
          return;
        }
        const code = error && typeof error === "object" && "code" in error ? error.code : null;
        setUploadNotice(code === "cancelled" ? "Upload stopped. The server may already have received the file; check before retrying." : error instanceof Error ? error.message : "Upload failed.");
        setUploadFailed(true);
      }
    } finally {
      if (attempt.controller === controller) attempt.controller = null;
      if (sameRoute() && (!uploadRef.current || uploadRef.current === attempt)) setIsUploading(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col [@media(max-height:520px)]:block [@media(max-height:520px)]:overflow-y-auto"
      data-chat-scroll="" tabIndex={shortViewport ? 0 : undefined} onScroll={shortViewport ? trackReadingPosition : undefined}
      onKeyDown={shortViewport ? handleConversationKey : undefined}
      role="region" aria-label="Conversation and question" style={{ background: "var(--bg-page)" }}>
      <p role="status" aria-label="Socrates update" aria-atomic="true" className="sr-only">{announcement}</p>
      {/* Scrollable chat area */}
      {targetRequested && !historyLoading && !historyError && !linkedMessage && (
        <div tabIndex={-1} ref={linkedRef} role="alert" className="p-4 text-sm">The linked message is unavailable in this conversation.</div>
      )}
      <div className="flex-1 overflow-y-auto [@media(max-height:520px)]:overflow-visible" onScroll={shortViewport ? undefined : trackReadingPosition}>
        {/* A removed answer must leave the DOM immediately, including on permission loss. */}
          {historyLoading && conversationId && !hasMessages ? (
            <div className="flex h-full items-center justify-center" role="status">
              <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--text-muted)]">Loading conversation…</p>
            </div>
          ) : historyError && !hasMessages ? (
            <HistoryError message={historyError} retry={() => setHistoryAttempt(value => value + 1)} />
          ) : !hasMessages ? (
            <motion.div
              key="hero"
              initial={prefersReducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2 }}
              className="flex h-full min-h-[300px] items-center justify-center [@media(max-height:520px)]:sr-only"
            >
              <ArtifactsHero />
            </motion.div>
          ) : (
            <motion.div
              key="messages"
              initial={prefersReducedMotion || messages.some(message => message.withheld) ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.15 }}
              className="mx-auto max-w-[820px] px-4 py-6 sm:px-8 sm:py-9"
            >
              <div className="flex flex-col gap-6">
                  {messages.map(msg => {
                    const content = msg.withheld ? (
                      <div key={msg.id} className="border-l-2 border-[var(--desk-rule)] pl-3 text-sm text-[var(--text-default)]">
                        <p>{msg.content}</p>
                        {canRevisitQuestions && msg === firstUnavailableReply && (
                          <p className="mt-1.5 text-[var(--text-muted)]">
                            “Review question in a new chat” opens an unsent draft with just your question.
                          </p>
                        )}
                      </div>
                    ) : msg.isStreaming ? (
                      <AssistantMessage key={msg.id} msg={msg} isTyping={isTyping} />
                    ) : msg.role === "user" ? (
                      canRevisitQuestions && msg.originalQuestion ? (
                        <div key={msg.id} role="group" aria-label="Original question" className="flex flex-col items-end">
                          <div className="w-full"><UserMessage msg={msg} /></div>
                          <button type="button" className="desk-link mt-1 min-h-9" disabled={isTyping || isUploading || !!reviewingId}
                            aria-describedby={`question-${msg.id}`} onClick={() => void reviewQuestion(msg)}>
                            {reviewingId === msg.id ? "Checking question…" : "Review question in a new chat"}
                          </button>
                        </div>
                      ) : <UserMessage key={msg.id} msg={msg} />
                    ) : (
                      <AssistantMessage key={msg.id} msg={msg} projectId={projectId ?? undefined} sessionId={conversationId ?? undefined} onSuggestion={onSuggestion} />
                    );
                    return msg === linkedMessage
                      ? <div key={msg.id} ref={linkedRef} role="group" aria-label="Linked message" tabIndex={-1}
                          className="rounded-lg border border-[var(--terracotta-text)] p-3">{content}</div>
                      : content;
                  })}
                <div ref={bottomRef} />
              </div>
            </motion.div>
          )}
      </div>

      {hasMessages && showJumpToLatest ? <button type="button" className="mx-auto rounded-full border border-[var(--border-soft)] bg-[var(--bg-card)] px-3 py-1.5 text-xs text-[var(--text-default)]" onClick={() => {
        pinnedToBottom.current = true;
        setShowJumpToLatest(false);
        bottomRef.current?.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth" });
      }}>Jump to latest</button> : null}

      {/* Rotating suggestion — shown when no messages yet */}
      {!hasMessages && !historyLoading && !historyError && (
        <RotatingSuggestion
          paused={input.length > 0}
          onSelect={prompt => {
            if (!projectId) return;
            sourceQuestion.current = {projectId, text: prompt};
            updateDraftInput(prompt);
          }}
        />
      )}

      {/* Do not offer sending, research or file actions after permission loss. */}
      {!accessBlocked && <>
        {hasQuestion && <div className="mx-auto flex w-full max-w-[820px] flex-wrap items-center justify-between gap-2 px-6 py-2 text-xs text-[var(--text-muted)]">
          <span>This question and your edits are temporary.</span>
          <button type="button" className="desk-link min-h-8" onClick={() => {
            inputRevision.current++;
            sourceQuestion.current = null;
            setInput(storedDraft);
          }}>{storedDraft ? "Restore my draft" : "Discard question"}</button>
        </div>}
        {uploadNotice && <div className="mx-auto flex w-full max-w-[820px] flex-wrap items-center gap-3 px-6 font-sans text-[12px] text-[var(--text-muted)] [overflow-wrap:anywhere]">
          <p role={uploadFailed ? "alert" : "status"}>{uploadNotice}</p>
          {isUploading && <button type="button" onClick={() => uploadRef.current?.controller?.abort()} className="text-[var(--terracotta-text)]">Cancel upload</button>}
          {uploadFailed && !isUploading && <button type="button" onClick={() => { const attempt = uploadRef.current; if (attempt) void handleAttach(attempt.file, true); }} className="text-[var(--terracotta-text)]">Check upload and retry</button>}
        </div>}
        <DeepResearchMinimizedPill
          visible={(deepResearchOpen || !!savedResearchRun) && deepResearchMinimized}
          elapsedSeconds={deepResearchElapsed}
          phase={researchPhase}
          onView={() => setDeepResearchMinimized(false)}
        />
        <ChatInput
          focusDraft={hasQuestion}
          conversationId={conversationId}
          value={input}
          onChange={updateDraftInput}
          onSend={() => void sendMessage(input)}
          onStop={stopGeneration}
          isGenerating={isTyping}
          onDeepResearch={() => { setDeepResearchOpen(true); setDeepResearchMinimized(false); }}
          scope={scope}
          onScopeChange={setScope}
          onAttach={(file) => void handleAttach(file)}
          attachDisabled={!activeProject?.id || !authorized.current}
          isUploading={isUploading}
        />

        <DeepResearchModal
          projectId={activeProject?.id ?? ""}
          pendingStart={pendingStart}
          existingRunId={savedResearchRun}
          recentRunId={recentRunId}
          onRememberRun={onRememberRun}
          onRunOpened={setResearchRun}
          onConfigureNew={() => { setDeepResearchOpen(true); setResearchRun(null); }}
          open={!!activeProject?.id && (deepResearchOpen || !!savedResearchRun)}
          minimized={deepResearchMinimized}
          onClose={() => { setDeepResearchOpen(false); setDeepResearchMinimized(false); if (savedResearchRun) setResearchRun(null); }}
          onMinimize={() => setDeepResearchMinimized(true)}
          onElapsedChange={setDeepResearchElapsed}
          onPhaseChange={setResearchPhase}
        />
      </>}
    </div>
  );
}
