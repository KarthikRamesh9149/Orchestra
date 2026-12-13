import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { DesktopDocumentUnavailableError, isDesktop, saveDesktopDocument } from '../lib/desktop';
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useAddSelectionToChat, type PassageSelection } from "../hooks/useAddSelectionToChat";
import { getDocFileBlob, getDocViewer } from "../lib/api/documents";
import { getDocumentStatus } from "../lib/api/memory";
import { ApiError, clearApiReadCache } from "../lib/api/client";
import type { DocSection, DocViewerPayload } from "../lib/types";
import { chatDraftKey, suggestQuestion, useChatStore } from "../store/chatStore";
import { useWorkspaceStore } from "../store/workspaceStore";

// The same response for an unknown, removed or restricted target keeps
// server diagnostics and source metadata out of the visible error.
const unavailableSource = "Cannot view this link. Check that you’re in the right workspace or choose a source from the list.";
function sourceUnavailable(error: unknown) {
  if (error instanceof DesktopDocumentUnavailableError) return true;
  return error instanceof ApiError &&
    ([401, 403, 404, 409, 410].includes(error.status) || error.code === "source_access_changed");
}

export function safeAnchor(hash: string): string | null {
  if (!hash) return null;
  try { return decodeURIComponent(hash.slice(1)); } catch { return null; }
}

function sectionId(section: DocSection) {
  return section.sectionId ?? section.id ?? section.anchorId;
}

function sectionText(section: DocSection) {
  if (section.withheld || section.available === false) return "";
  return (section.text ?? section.content ?? "").trim();
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9_][a-z0-9_.:-]*$/i.test(id);
}

type ReaderPage = { versionId: string; parseRevision: number; page: number; pageSize: number; initialPage: number; returnToAnchor?: boolean };

function verifiedSource(data: DocViewerPayload, projectId: string, docId: string, versionId: string | null,
  anchor: string | null, page: ReaderPage | null) {
  const { document, version, selected, sections, meta } = data;
  if (data.withheld || data.available === false || document?.id !== docId || document.projectId !== projectId ||
      document.withheld || document.available === false ||
      !version || typeof version !== "object" || version.withheld || version.available === false || !validId(version.id) ||
      !["ready", "partial"].includes(version.status) || !Array.isArray(sections) ||
      (versionId && version.id !== versionId)) return false;
  if (page && (page.versionId !== version.id || page.parseRevision !== version.parseRevision ||
      page.page !== meta?.page || page.pageSize !== meta.pageSize)) return false;
  if (!anchor) return true;
  const matching = sections.filter(item => item.anchorId === anchor);
  if (matching.length !== 1 || !sectionText(matching[0])) return false;
  return !selected || (selected.anchorId === anchor && validId(selected.sectionId) &&
    selected.sectionId === (matching[0].sectionId ?? matching[0].id) &&
    (selected.documentId === undefined || selected.documentId === docId) &&
    (selected.documentVersionId === undefined || selected.documentVersionId === version.id));
}

function sectionTitle(section: DocSection) {
  if (section.headingPath?.length) {
    return section.headingPath.join(" / ");
  }
  if (section.type === "heading") {
    return sectionText(section);
  }
  return section.citationLabel ?? "Document section";
}

function historicalSource(payload: DocViewerPayload | null) {
  const version = payload?.version;
  const current = payload?.document?.currentVersionId;
  return typeof version === "object" && version !== null &&
    (version.isCurrent === false || (current !== undefined && current !== version.id));
}

type QuoteAction = { checking: boolean; onQuote?: (selection: PassageSelection) => void };

function PassageQuote({section, checking, onQuote}: QuoteAction & {section: DocSection}) {
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const instructions = useId();
  const text = sectionText(section);
  const open = selected !== null;
  useLayoutEffect(() => {
    const control = field.current;
    if (!open || !control) return;
    // Chromium on macOS ignores arrow selection in native readonly fields.
    // Keep native caret navigation, but reject every input transaction and
    // construct the outgoing quote only from the verified source text.
    const preventEdit = (event: Event) => event.preventDefault();
    control.addEventListener("beforeinput", preventEdit);
    control.focus();
    control.setSelectionRange(0, Math.min(2000, text.length));
    return () => control.removeEventListener("beforeinput", preventEdit);
  }, [open, text]);
  const close = () => {
    setSelected(null);
    trigger.current?.focus();
  };
  if (!onQuote || !validId(section.anchorId)) return null;
  return <div className="mt-2 text-sm">
    <button ref={trigger} type="button" className="desk-link min-h-8" aria-expanded={open}
      disabled={checking} onClick={() => open ? close() : setSelected(text.slice(0, 2000).trim())}>
      Quote passage<span className="sr-only"> · {sectionTitle(section)}</span>
    </button>
    {open && <div onKeyDown={event => {
      if (event.key === "Escape" && !checking) { event.preventDefault(); close(); }
    }}>
      <p className="my-2" id={instructions}>Use Shift and the arrow keys to select up to 2,000 characters. Only the selection goes to chat.</p>
      <textarea ref={field} aria-readonly="true" spellCheck={false} autoComplete="off" autoCorrect="off" rows={4}
        value={text} onChange={event => {event.currentTarget.value = text;}} aria-label="Text to quote" aria-describedby={instructions}
        className="w-full rounded-md border border-[var(--border-soft)] bg-[var(--bg-page)] p-2 text-base"
        onSelect={event => {
          const {selectionStart, selectionEnd} = event.currentTarget;
          setSelected(text.slice(selectionStart, selectionEnd).trim());
        }}/>
      <p className="my-2">{selected.length.toLocaleString()} of 2,000 characters selected</p>
      <div className="flex flex-wrap gap-3">
        <button type="button" className="desk-primary" disabled={checking || !selected || selected.length > 2000}
          onClick={() => onQuote({anchorId: section.anchorId, text: selected})}>{checking ? "Checking access…" : "Add to chat"}</button>
        <button type="button" className="desk-secondary" disabled={checking} onClick={close}>Cancel</button>
      </div>
    </div>}
  </div>;
}

function versionStatus(payload: DocViewerPayload | null): string | null {
  const version = payload?.version;
  if (!version) {
    return null;
  }
  if (typeof version === "string") {
    return version;
  }
  return version.status;
}

export function LiveDocViewerPage() {
  const { docId = "" } = useParams();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const versions = params.getAll("versionId");
  const anchors = [...params.getAll("anchor"), ...params.getAll("anchorId")];
  if (location.hash) anchors.push(safeAnchor(location.hash) ?? "");
  const versionId = versions[0] ?? null;
  const citedAnchor = anchors[0] ?? null;
  const projectId = useWorkspaceStore((state) => state.activeProjectId);
  const generation = useChatStore(state => state.generation);
  // Drop old passages synchronously, before effects run for a new identity.
  if (!projectId) return <p role="status">Select a workspace to open this document.</p>;
  if (!validId(docId) || versions.length > 1 || anchors.length > 1 ||
      !versions.every(validId) || !anchors.every(validId) || params.has("sectionId") || params.has("chunkId")) {
    return <div className="p-6"><p role="alert">This source link has an invalid revision or passage.</p>
      <Link className="desk-link mt-4" to="/memory?view=sources">Open source list</Link></div>;
  }
  return <DocumentReader
    key={JSON.stringify([generation, projectId, docId, versionId, citedAnchor])}
    projectId={projectId} docId={docId} versionId={versionId} citedAnchor={citedAnchor}
    checkProcessing={!versionId && location.state?.checkProcessing === true}
  />;
}

type ViewerProps = {
  projectId: string;
  docId: string;
  versionId: string | null;
  citedAnchor: string | null;
  checkProcessing: boolean;
};

function DocumentReader(props: ViewerProps) {
  const [page, setPage] = useState<ReaderPage | null>(null);
  const [viewMode, setViewMode] = useState<"text" | "pdf">("text");
  // A new page gets a clean reader and aborts all earlier selection and file requests.
  return <DocumentViewer key={page ? page.page + ":" + Boolean(page.returnToAnchor) : "initial"} {...props} page={page} setPage={setPage}
    viewMode={viewMode} setViewMode={setViewMode} />;
}

function DocumentViewer({ projectId, docId, versionId, citedAnchor, checkProcessing, page, setPage, viewMode, setViewMode }:
  ViewerProps & { page: ReaderPage | null; setPage: (page: ReaderPage | null) => void;
    viewMode: "text" | "pdf"; setViewMode: (mode: "text" | "pdf") => void }) {
  const navigate = useNavigate();
  const [checking, setChecking] = useState(false);
  const questionRequest = useRef<AbortController | null>(null);
  const draft = useChatStore(state => state.drafts[chatDraftKey(projectId, null)] ?? "");
  const selectionChat = useAddSelectionToChat(selection => void prepareQuestion(selection));
  const [attempt, setAttempt] = useState(0);
  const [processing, setProcessing] = useState(false);
  const [payload, setPayload] = useState<DocViewerPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const passageRef = useRef<HTMLElement>(null);
  const pageRef = useRef<HTMLParagraphElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const [downloading, setDownloading] = useState(false);
  const downloadRequest = useRef<AbortController | null>(null);
  const activeAnchor = page && !page.returnToAnchor ? null : citedAnchor;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checks = 0;
    const requestedVersion = page?.versionId ?? versionId;
    // The service chooses the page containing an explicit anchor. For other
    // windows send just the window and version, never the original anchor.
    const target = requestedVersion || activeAnchor ? {
      ...(requestedVersion ? {versionId: requestedVersion} : {}),
      ...(activeAnchor ? {anchorId: activeAnchor} : page ? {page: page.page, pageSize: page.pageSize} : {}),
    } : undefined;
    setError(null);
    setProcessing(false);

    async function read(checkStatus: boolean) {
      try {
        if (checkStatus) {
          const doc = await getDocumentStatus(projectId, docId, signal);
          if (signal.aborted) return;
          if (doc.status === "failed") {
            setError("Document processing failed. Open the source list to review this file.");
            return;
          }
          if (doc.status === "processing") {
            if (++checks >= 60) {
              setError("Processing is taking longer than expected. Try again to check the latest status.");
              return;
            }
            setProcessing(true);
            timer = setTimeout(() => void read(true), 2000);
            return;
          }
        }
        const document = await getDocViewer(projectId, docId, target, signal);
        if (signal.aborted) return;
        if (!verifiedSource(document, projectId, docId, versionId, activeAnchor, page)) {
          setError("The requested source or revision could not be verified.");
          return;
        }
        setPayload(document);
      } catch (caught) {
        if (signal.aborted) return;
        // A direct link may arrive before parsing. Never use the current
        // version's status as a substitute for a pinned historical revision.
        if (!checkStatus && !versionId && !page && isDesktop() && caught instanceof ApiError &&
            caught.status === 409 && caught.code === "document_version_not_viewable") {
          void read(true);
          return;
        }
        setError(sourceUnavailable(caught) ? unavailableSource :
          caught instanceof Error && caught.message ? caught.message : "Could not open document.");
      }
    }
    // Wait for React to finish the passive effects, including cleanup of any
    // discarded mount, before dispatching a read that logs a source-open event.
    queueMicrotask(() => { if (!signal.aborted) void read(!page && checkProcessing); });
    return () => {
      controller.abort();
      clearTimeout(timer);
      downloadRequest.current?.abort();
      questionRequest.current?.abort();
    };
  }, [docId, projectId, versionId, activeAnchor, attempt, checkProcessing, page]);

  useLayoutEffect(() => {
    if (!payload) { if (error) retryRef.current?.focus(); return; }
    const target = passageRef.current ?? (page ? pageRef.current : null);
    target?.focus({preventScroll: true});
    target?.scrollIntoView?.({block: "start", behavior: "auto"});
  }, [payload, page, viewMode, error]);

  const showRecovery = !payload && !!error;
  const title = showRecovery ? "Source unavailable" : payload?.document?.title ?? payload?.title ?? "Uploaded document";
  const status = versionStatus(payload);
  const sections = payload?.sections ?? [];
  const hasExtractedText = sections.some((section) => sectionText(section).length > 0);
  const meta = payload?.meta;
  const version = typeof payload?.version === "object" ? payload.version : null;
  const historical = historicalSource(payload);
  const goToPage = (nextPage: number, returnToAnchor = false) => {
    if (!meta || !version || !Number.isSafeInteger(version.parseRevision)) return;
    setPage({page: nextPage, initialPage: page?.initialPage ?? meta.page, pageSize: meta.pageSize,
      versionId: version.id, parseRevision: version.parseRevision, returnToAnchor});
  };
  const isPdf = useMemo(() => {
    const version = payload?.version;
    return typeof version !== "string" && version?.mimeType === "application/pdf";
  }, [payload]);

  async function prepareQuestion(selection?: PassageSelection) {
    if (!payload || historical || checking || questionRequest.current) return;
    const controller = new AbortController();
    questionRequest.current = controller;
    setChecking(true);
    setError(null);
    const generation = useChatStore.getState().generation;
    try {
      // A document left open in another window may since have been replaced
      // or revoked. Never quote from the old view after a failed fresh read.
      const anchor = selection?.anchorId ?? activeAnchor;
      const pinned = page?.versionId ?? versionId;
      const current = await getDocViewer(projectId, docId, {
        ...(pinned ? {versionId: pinned} : {}), ...(anchor ? {anchorId: anchor} : {}),
      }, controller.signal);
      const chat = useChatStore.getState();
      if (controller.signal.aborted || generation !== chat.generation || chat.projectId !== projectId ||
          useWorkspaceStore.getState().activeProjectId !== projectId) return;
      const quote = selection?.text;
      if (!version || !verifiedSource(current, projectId, docId, version.id, anchor, null) || historicalSource(current) ||
          typeof current.version !== "object" || current.version.parseRevision !== version.parseRevision ||
          !current.sections.some(item => quote ? item.anchorId === anchor && sectionText(item).includes(quote) : Boolean(sectionText(item)))) {
        throw new Error("Document changed");
      }
      if (!Number.isSafeInteger(version.parseRevision)) throw new Error("Unknown parse revision");
      const sourceTitle = (current.document?.title ?? current.title ?? title).slice(0, 240);
      const name = JSON.stringify(sourceTitle);
      const question = quote
        ? `What does this passage from ${name} mean for the project? Cite the supporting evidence.\n\nQuoted passage: ${JSON.stringify(quote)}`
        : `What requirements does ${name} describe? Cite the relevant passages and flag open questions.`;
      const error = suggestQuestion(projectId, question, "Docs", {
        kind: "document", documentId: docId, versionId: version.id, parseRevision: version.parseRevision, title: sourceTitle,
        ...(selection ? {anchorId: selection.anchorId, quote: selection.text} : {}),
      });
      if (error) setError(error);
      else navigate("/chat");
    } catch {
      if (!controller.signal.aborted) {
        downloadRequest.current?.abort();
        setDownloading(false);
        selectionChat.clearSelectionBubble();
        setPayload(null);
        setError("This document or your access has changed. Reopen the source before asking a question.");
      }
    } finally {
      if (!controller.signal.aborted) setChecking(false);
      if (questionRequest.current === controller) questionRequest.current = null;
    }
  }

  const downloadOriginal = async () => {
    if (!projectId || downloading) return;
    const controller = new AbortController();
    downloadRequest.current = controller;
    setDownloading(true);
    setError(null);
    try {
      if (!version?.id) throw new DesktopDocumentUnavailableError();
      if (isDesktop()) {
        await saveDesktopDocument(projectId, docId, version.id);
        return;
      }
      const blob = await getDocFileBlob(projectId, docId, version.id, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      const extension = isPdf ? ".pdf" : blob.type.includes("wordprocessingml") ? ".docx" : blob.type.includes("spreadsheetml") ? ".xlsx" : blob.type.includes("csv") ? ".csv" : "";
      link.download = `${title.replace(/[\\/:*?"<>|]/g, "_")}${extension}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (sourceUnavailable(caught)) {
        clearApiReadCache();
        // A concurrent quote check must not carry previously visible text
        // to chat after a download has established that access is unavailable.
        questionRequest.current?.abort();
        questionRequest.current = null;
        setChecking(false);
        selectionChat.clearSelectionBubble();
        setPayload(null);
        setError(unavailableSource);
      } else {
        setError(caught instanceof Error ? caught.message : "The original file could not be downloaded.");
      }
    } finally { if (!controller.signal.aborted) setDownloading(false); }
  };

  return (
    <section
      className="h-full overflow-y-auto bg-bg px-5 py-8 sm:px-8 sm:py-10"
      onMouseUp={historical ? undefined : selectionChat.captureSelection}
      onKeyUp={historical ? undefined : selectionChat.captureSelection}
      onBlur={event => {if (!event.currentTarget.contains(event.relatedTarget)) selectionChat.clearSelectionBubble();}}
    >
      {payload && selectionChat.bubbleElement}
      <div className="mx-auto max-w-[980px] [overflow-wrap:anywhere]">
        <p className="font-mono text-[11px] tracking-[0.18em] text-[var(--terracotta-text)]">PROJECT MEMORY</p>
        <h1 className="mt-3 font-sans text-[38px] font-light leading-tight text-[var(--text-default)]">
          {title}
        </h1>
        {!showRecovery && <div className="mt-2 flex flex-wrap items-center gap-3 font-sans text-[13px] text-[var(--text-muted)]">
          <Link className="desk-link" to="/memory?view=sources">Back to source list</Link>
          {versionId && payload ? <span>Viewing the cited revision.</span> : null}
          {status ? (
            <span className="rounded-full border border-[rgba(26,22,18,0.08)] bg-[var(--bg-card)] px-3 py-1 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
              {status}
            </span>
          ) : null}
        </div>}
        {historical && <div className="mt-4 text-sm text-[var(--text-muted)]">
          <p>Only the current document can be quoted in Socrates. This earlier revision is for reference.</p>
          {payload?.document?.currentVersionId === null
            ? <p>The current document is unavailable.</p>
            : <Link className="desk-link mt-2" to={`/memory/docs/${encodeURIComponent(docId)}/view`}>Open current document</Link>}
        </div>}
        {payload && hasExtractedText && !historical && !versionId && !page && <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
          <button type="button" className="desk-primary" disabled={checking} onClick={() => void prepareQuestion()}>
            {checking ? "Checking access…" : draft ? "Add question to draft" : "Ask Socrates"}
          </button>
          <p className="max-w-[55ch] text-xs leading-relaxed text-[var(--text-muted)]">
            {draft ? "Keeps your unsent draft and adds a question. " : "Opens an editable question. "}
            Search covers project documents and Live Doc. Review before sending.
          </p>
        </div>}
        {isPdf ? (
          <div className="mt-6 mr-3 inline-flex flex-wrap rounded-xl border border-[rgba(26,22,18,0.08)] bg-[var(--bg-card)] p-1">
            {([
              { id: "text" as const, label: "Extracted text" },
              { id: "pdf" as const, label: "Paged extracted text" }
            ] as const).map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={viewMode === option.id}
                onClick={() => { selectionChat.clearSelectionBubble(); setViewMode(option.id); }}
                className={[
                  "rounded-full px-4 py-2 font-sans text-[12px] transition-colors",
                  viewMode === option.id ? "bg-[var(--desk-action)] text-[var(--desk-on-action)]" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                ].join(" ")}
              >
                {option.label}
              </button>
            ))}
          </div>
        ) : null}
        {payload && !versionId && !page ? <button type="button" disabled={downloading} onClick={() => void downloadOriginal()} className="mt-4 rounded-full border border-[var(--border-soft)] px-4 py-2 font-sans text-[12px] text-[var(--text-default)] disabled:opacity-50">{downloading ? "Downloading original…" : "Download original"}</button> : null}
        {meta && meta.totalPages > 1 && version && Number.isSafeInteger(version.parseRevision) ? (
          <nav aria-label="Document sections" className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
            <p ref={pageRef} tabIndex={-1} className="text-sm text-[var(--text-muted)]">
              Sections {(meta.page - 1) * meta.pageSize + 1}–{(meta.page - 1) * meta.pageSize + sections.length} of {meta.totalCount}
            </p>
            <button type="button" className="desk-secondary" disabled={meta.page === 1 || checking} onClick={() => goToPage(meta.page - 1)}>Previous sections</button>
            <button type="button" className="desk-secondary" disabled={!meta.hasMore || checking} onClick={() => goToPage(meta.page + 1)}>Next sections</button>
            {page && citedAnchor && !activeAnchor && <button type="button" className="desk-link" disabled={checking}
              onClick={() => goToPage(page.initialPage, true)}>Return to cited passage</button>}
            {page && !versionId && <button type="button" className="desk-link" onClick={() => setPage(null)}>Reopen current document</button>}
          </nav>
        ) : ((meta?.totalPages ?? 0) > 1 || (!meta && sections.length >= 200)) &&
          <p role="status" className="mt-4 text-sm">Only part of this document is shown. Further sections could not be verified.</p>}
        {error ? (
          <p role="alert" className="mt-4 rounded-xl border border-[#9E3B2E]/20 bg-[var(--bg-card)] px-4 py-3 font-sans text-[13px] text-[var(--red-text)]">
            {error}
          </p>
        ) : null}

        {showRecovery ? (
          <div className="mt-4 flex flex-wrap items-center gap-4">
            <button ref={retryRef} type="button" className="desk-secondary" onClick={() => setAttempt(value => value + 1)}>Try again</button>
            <Link className="text-sm text-[var(--terracotta-text)] underline" to="/memory?view=sources">Open source list</Link>
          </div>
        ) : (
        <div className="mt-8 rounded-[16px] border border-[rgba(26,22,18,0.08)] bg-[var(--bg-card)]">
          {!payload ? (
            <p role="status" className="p-8 text-sm text-[var(--text-muted)]">
              {processing ? "Document processing is in progress. This view will open when the text is ready." : "Loading the parsed document text..."}
            </p>
          ) : !hasExtractedText ? (
            <p role="status" className="p-8 text-sm text-[var(--text-muted)]">No extracted text is available for this revision.</p>
          ) : viewMode === "pdf" && isPdf ? (
            <PdfStylePreview sections={sections} activeAnchor={activeAnchor} passageRef={passageRef} checking={checking} onQuote={historical ? undefined : prepareQuestion} />
          ) : (
            <div className="divide-y divide-[rgba(26,22,18,0.08)]">
              {sections.map((section) => {
                const text = sectionText(section);
                if (!text) return null;
                return (
                <article
                  id={section.anchorId}
                  ref={activeAnchor === section.anchorId ? passageRef : undefined}
                  tabIndex={activeAnchor === section.anchorId ? -1 : undefined}
                  aria-label={activeAnchor === section.anchorId ? "Cited passage" : undefined}
                  key={sectionId(section)}
                  className={[
                    "scroll-mt-10 px-8 py-7 transition-colors target:bg-[var(--tint-terracotta)]",
                    activeAnchor === section.anchorId
                      ? "bg-[var(--tint-terracotta)] outline outline-2 outline-[#B8543D]/40"
                      : ""
                  ].join(" ")}
                >
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    {section.pageNumber ? (
                      <span className="rounded-full bg-[var(--bg-inset)] px-2.5 py-1 font-mono text-[10px] text-[var(--text-muted)]">
                        Page {section.pageNumber}
                      </span>
                    ) : null}
                    <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--terracotta-text)]">
                      {sectionTitle(section)}
                    </span>
                  </div>
                  <p data-passage={section.anchorId} className="whitespace-pre-wrap font-sans text-[15px] leading-8 text-[var(--text-default)]">{text}</p>
                  {!historical && <PassageQuote section={section} checking={checking} onQuote={prepareQuestion} />}
                </article>
                );
              })}
            </div>
          )}
        </div>
        )}
      </div>
    </section>
  );
}

function PdfStylePreview({ sections, activeAnchor, passageRef, checking, onQuote }: QuoteAction & { sections: DocSection[]; activeAnchor: string | null; passageRef: Ref<HTMLElement> }) {
  const pages = new Map<string, DocSection[]>();
  for (const section of sections) {
    if (!sectionText(section)) continue;
    const pageKey = section.pageNumber ? String(section.pageNumber) : "Document";
    pages.set(pageKey, [...(pages.get(pageKey) ?? []), section]);
  }

  return (
    <div className="space-y-4 bg-[var(--bg-inset)] px-2 py-3 sm:space-y-8 sm:px-5 sm:py-8 md:px-10">
      {Array.from(pages.entries()).map(([pageLabel, pageSections], pageIndex) => (
        <article
          key={pageLabel}
          style={{ contentVisibility: "auto", containIntrinsicSize: "auto 320px" }}
          className="mx-auto max-w-[760px] rounded-sm bg-[var(--bg-card)] px-3 py-5 shadow-[0_16px_45px_rgba(26,22,18,0.16)] sm:min-h-[640px] sm:p-10 lg:min-h-[820px] lg:p-12"
        >
          <div className="mb-8 flex items-center justify-between border-b border-[rgba(26,22,18,0.08)] pb-3">
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--terracotta-text)]">
              {pageLabel === "Document" ? `Page ${pageIndex + 1}` : `Page ${pageLabel}`}
            </span>
            <span className="hidden font-mono text-[10px] text-[var(--text-muted)] sm:inline">Project memory preview</span>
          </div>
          <div className="space-y-7">
            {pageSections.map((section) => {
              const text = sectionText(section);
              return (
                <section
                  id={section.anchorId}
                  ref={activeAnchor === section.anchorId ? passageRef : undefined}
                  tabIndex={activeAnchor === section.anchorId ? -1 : undefined}
                  aria-label={activeAnchor === section.anchorId ? "Cited passage" : undefined}
                  key={sectionId(section)}
                  className={[
                    "scroll-mt-10 rounded-md px-2 py-1 transition-colors target:bg-[var(--tint-terracotta)]",
                    activeAnchor === section.anchorId ? "bg-[var(--tint-terracotta)] outline outline-2 outline-[#B8543D]/40" : ""
                  ].join(" ")}
                >
                  <p className="mb-3 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--terracotta-text)]">
                    {sectionTitle(section)}
                  </p>
                  <p data-passage={section.anchorId} className="whitespace-pre-wrap font-serif text-[16px] leading-8 text-[var(--text-default)]">{text}</p>
                  <PassageQuote section={section} checking={checking} onQuote={onQuote} />
                </section>
              );
            })}
          </div>
        </article>
      ))}
    </div>
  );
}
