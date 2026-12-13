import { useEffect, useRef, useState } from "react";
import { ApiError, apiJson } from "../../lib/api/client";

type Source = { projectId: string; sectionKey: string; revisionId: string | null };
type Section = { title: string; text: string; notice?: string; timestamp?: string };
const historyNotice = new Map([
  ["draft_created", "Draft wording."],
  ["draft_updated", "Draft wording."],
  ["proposal_created", "Proposed wording."],
  ["proposal_rejected", "Rejected proposal. Do not implement this wording."],
]);
type History = {
  section: { sectionKey: string; sectionLabel: string };
  revisions: Array<{ revisionId: string; eventType: string; timestamp: string; nextContent: string | null; changeSummary: string | null }>;
};
type Current = {
  sections: Array<{ id: string; sectionLabel: string; content: string; hasPendingDraft?: boolean; hasPendingReview?: boolean }>;
};

async function readSection({ projectId, sectionKey, revisionId }: Source, signal: AbortSignal): Promise<Section | null> {
  if (!/^[a-zA-Z0-9:_.-]{1,200}$/.test(sectionKey) || sectionKey === "." || sectionKey === "..") return null;
  const base = `/v1/projects/${encodeURIComponent(projectId)}/live-doc`;
  const init = { signal, cache: "no-store" } as const;
  if (revisionId !== null) {
    if (!revisionId.trim()) return null;
    const { section, revisions } = await apiJson<History>(`${base}/sections/${encodeURIComponent(sectionKey)}/history`, init);
    const matches = revisions.filter(row => row.revisionId === revisionId);
    if (section.sectionKey !== sectionKey || matches.length !== 1) return null;
    const { eventType, timestamp, nextContent, changeSummary } = matches[0];
    const text = nextContent?.trim() || changeSummary?.trim();
    if (!text) return null;
    // A revision marker alone cannot certify a human approval or current requirements.
    return {
      title: section.sectionLabel,
      text,
      notice: [historyNotice.get(eventType), !nextContent?.trim() && "Only the change summary is available."].filter(Boolean).join(" "),
      timestamp: timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : undefined,
    };
  }
  const { sections } = await apiJson<Current>(`${base}/current`, init);
  const matches = sections.filter(section => section.id === sectionKey);
  if (matches.length !== 1) return null;
  const { sectionLabel, content, hasPendingDraft, hasPendingReview } = matches[0];
  return { title: sectionLabel, text: content, notice: hasPendingDraft || hasPendingReview ? "Pending review." : undefined };
}

export function LiveDocSection({ projectId, sectionKey, revisionId, onClose }: Source & { onClose: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [section, setSection] = useState<Section>();
  const [error, setError] = useState("");
  const historical = revisionId !== null;

  useEffect(() => {
    const controller = new AbortController();
    const unavailable = historical
      ? "This Live Doc revision is unavailable in this project. Check your access or request the original record."
      : "This Live Doc section is unavailable in this project. Check your access or request the original record.";
    setError("");
    heading.current?.focus();
    readSection({ projectId, sectionKey, revisionId }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result) setSection(result);
      else setError(unavailable);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.code === "feature_disabled" && historical) {
        setError("Revision history is disabled for this workspace. Ask a workspace manager for the original record.");
      } else setError(unavailable);
    });
    return () => controller.abort();
  }, [projectId, sectionKey, revisionId, historical, attempt]);

  return (
    <section className="mb-7 border-b border-[var(--desk-rule)] pb-5 [overflow-wrap:anywhere]" aria-labelledby="live-doc-heading">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} id="live-doc-heading" className="text-sm font-medium text-[var(--teal-text)]">
          {historical ? "Cited Live Doc revision" : "Current Live Doc section"}
        </h2>
        <button type="button" className="desk-secondary" onClick={onClose}>Close section</button>
      </div>
      {error ? (
        <div role="alert">
          <p className="mb-3 text-sm">{error}</p>
          <button type="button" className="desk-secondary" onClick={() => setAttempt(value => value + 1)}>Try again</button>
        </div>
      ) : section ? (
        <>
          <h3 className="mb-2 text-lg font-medium">{section.title}</h3>
          <p className="mb-3 text-sm text-[var(--text-muted)]">
            {section.timestamp && <time dateTime={section.timestamp}>{new Date(section.timestamp).toLocaleString()} · </time>}
            {section.notice && <strong className="text-[var(--text-default)]">{section.notice} </strong>}
            Check the recorded decision before implementing.
          </p>
          <p className="max-w-[80ch] whitespace-pre-wrap text-sm leading-relaxed">{section.text || "This section is empty."}</p>
        </>
      ) : <p role="status" className="text-sm">Loading Live Doc…</p>}
    </section>
  );
}
