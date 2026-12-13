import {
  ArrowUpRight,
  BookOpen,
  FileText,
  GitBranch,
  MessageSquare,
  Search,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { getDocViewer } from "../../lib/api/documents";
import {
  getTruthChangePacket,
  getTruthInbox,
  type TruthInboxItem,
} from "../../lib/api/truthInbox";
import {
  resolveOpenTarget,
  safeExternalUrl,
} from "../../lib/socratesPresentation";
import type { CommunicationThreadSummary } from "../../lib/api/memory";
import type { Doc } from "../../lib/types";

type Topic = {
  id: string;
  label: string;
  detail: string;
  state?: string;
} & (
  | { kind: "proposal"; source: TruthInboxItem }
  | { kind: "document"; source: Doc }
  | { kind: "conversation"; source: CommunicationThreadSummary }
);
type RecordRow = {
  id: string;
  label: string;
  meta: string;
  excerpt: string;
  href?: string;
  external?: boolean;
};
type Selection = {
  id: string;
  records: RecordRow[];
  decision?: string;
  acceptedChange?: string;
  error?: string;
  more?: boolean;
};
export type MemorySourceState = "loading" | "ready" | "partial" | "denied" | "unavailable";

type Props = {
  projectId: string;
  projectName: string;
  documents: Doc[];
  threads: CommunicationThreadSummary[];
  documentState: MemorySourceState;
  conversationState: MemorySourceState;
  canRetry: boolean;
  onSources: () => void;
};

function topicFromProposal(item: TruthInboxItem): Topic {
  return {
    id: item.id,
    label: item.title,
    kind: "proposal",
    source: item,
    detail: item.description,
    state: item.comparison?.status ?? item.status,
  };
}

// A node is a persisted proposal, source document or conversation, never a topic inferred from a title.
// Only the selected node loads its evidence; this never fetches a packet or viewer for every row.
export function MemoryBranches({
  projectId,
  projectName,
  documents,
  threads,
  documentState,
  conversationState,
  canRetry,
  onSources,
}: Props) {
  const searchId = useId();
  const board = useRef<HTMLDivElement>(null);
  const wire = useRef<SVGSVGElement>(null);
  const [queue, setQueue] = useState<{
    items: Topic[];
    error?: string;
    partial?: boolean;
  } | null>(null);
  const [selected, setSelected] = useState("");
  const [picked, setPicked] = useState("");
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<{ request: object; data: Selection } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [queueAttempt, setQueueAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = (status: string) =>
      getTruthInbox(
        projectId,
        { source: "proposal", status, limit: 12 },
        controller.signal,
      );
    void Promise.allSettled([load("active"), load("resolved")]).then(
      (results) => {
        if (controller.signal.aborted) return;
        const rows = results.flatMap((result) =>
          result.status === "fulfilled" ? result.value.items : [],
        );
        setQueue({
          items: [
            ...new Map(
              rows.map((item) => [item.id, topicFromProposal(item)]),
            ).values(),
          ],
          partial: results.some(
            (r) => r.status === "fulfilled" && r.value.page.hasMore,
          ),
          error: results.some((r) => r.status === "rejected")
            ? "Some review topics could not be loaded."
            : undefined,
        });
      },
    );
    return () => controller.abort();
  }, [projectId, queueAttempt]);
  const topics = useMemo<Topic[]>(
    () => [
      ...(queue?.items ?? []),
      ...(documentState === "ready" || documentState === "partial" ? documents : []).map((doc) => ({
        id: doc.id,
        source: doc,
        label: doc.name,
        kind: "document" as const,
        detail: doc.excerpt,
        state: doc.status,
      })),
      ...(conversationState === "ready" || conversationState === "partial" ? threads : []).map((t) => ({
        id: t.threadId,
        source: t,
        label: t.subject || t.accountLabel,
        kind: "conversation" as const,
        detail: [
          t.provider,
          t.latestMessage?.senderLabel,
          t.latestMessage?.excerpt,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    ],
    [queue, documents, threads, documentState, conversationState],
  );
  const filtered = useMemo(
    () =>
      topics.filter((t) =>
        (t.label + " " + t.kind + " " + t.detail)
          .toLocaleLowerCase()
          .includes(query.trim().toLocaleLowerCase()),
      ),
    [topics, query],
  );
  const topic = filtered.find((t) => `${t.kind}:${t.id}` === selected) ?? filtered[0];
  const thread = topic?.kind === "conversation" ? topic.source : undefined;
  const topicId = topic?.id,
    kind = topic?.kind,
    state = topic?.state;
  const expectedVersion = topic?.kind === "document" ? topic.source.currentVersionId : undefined;
  // A refreshed row can keep its id and status. Do not let a previous read
  // supply passages while a new source, version or retry is being verified.
  const source = topic?.source;
  const request = useMemo(() => ({ projectId, topicId, source, kind, state, expectedVersion, attempt }),
    [projectId, topicId, source, kind, state, expectedVersion, attempt]);
  useEffect(() => {
    if (!topicId || !kind) return;
    const controller = new AbortController();
    async function read(): Promise<Selection> {
      if (kind === "proposal") {
        const packet = await getTruthChangePacket(
          projectId,
          topicId!,
          controller.signal,
        );
        const records: RecordRow[] = packet.newEvidence.map((e) => {
          const target =
            e.openTarget &&
            resolveOpenTarget({
              id: e.id,
              sourceType: e.source,
              ...e.openTarget,
            });
          return {
            id: e.id,
            label: e.label,
            meta: e.source.replace(/_/g, " "),
            excerpt: e.excerpt ?? "",
            href: target?.href,
            external: target?.external,
          };
        });
        for (const ref of packet.affected.productAreas.filter(
          (r) => r.type === "document_section",
        )) {
          const target =
            ref.openTarget &&
            resolveOpenTarget({
              id: ref.id,
              sourceType: ref.type,
              ...ref.openTarget,
            });
          if (!records.some((row) => row.href && row.href === target?.href))
            records.push({
              id: ref.id,
              label: ref.label,
              meta:
                ref.status === "historical_document_version"
                  ? "Earlier revision"
                  : "Document section",
              excerpt: ref.detail,
              href: target?.href,
            });
        }
        const decision = packet.currentAcceptedTruth.find((r) => r.type === "accepted_decision");
        const acceptedWording = packet.item?.comparison?.acceptedWording;
        return {
          id: topicId!,
          records,
          decision: decision?.detail ?? undefined,
          acceptedChange: acceptedWording && acceptedWording !== decision?.detail ? acceptedWording : undefined,
        };
      }
      if (kind === "conversation" && thread) {
        const msg = thread.latestMessage;
        const remote =
          !thread.providerOpenTarget?.unavailable &&
          safeExternalUrl(thread.providerOpenTarget?.url);
        return {
          id: topicId!,
          records: msg
            ? [
                {
                  id: msg.id,
                  label: msg.senderLabel,
                  meta: thread.provider,
                  excerpt: msg.excerpt || "",
                  href: remote || undefined,
                  external: !!remote,
                },
              ]
            : [],
        };
      }
      if (kind !== "document" || !["ready", "partial"].includes(state ?? ""))
        return { id: topicId!, records: [] };
      const doc = await getDocViewer(
        projectId,
        topicId!,
        expectedVersion ? { versionId: expectedVersion } : undefined,
        controller.signal,
      );
      const version = typeof doc.version === "object" ? doc.version : undefined;
      const versionId = version?.id ?? doc.document?.currentVersionId;
      if (doc.withheld || doc.available === false || doc.document?.withheld || doc.document?.available === false ||
          version?.withheld || version?.available === false || version?.isCurrent === false ||
          (doc.document && (doc.document.id !== topicId || doc.document.projectId !== projectId ||
            doc.document.currentVersionId !== versionId)) ||
          (version?.status && !["ready", "partial"].includes(version.status)) ||
          (expectedVersion && version?.id !== expectedVersion)) {
        throw new Error("This source has changed or is no longer available.");
      }
      return {
        id: topicId!,
        more: doc.meta?.hasMore,
        records: doc.sections.flatMap((section, i) => section.withheld || section.available === false ? [] : [{
          id: section.sectionId || section.id || section.anchorId,
          label:
            section.headingPath?.join(" / ") ||
            section.citationLabel ||
            (section.pageNumber
              ? "Page " + section.pageNumber
              : "Passage " + (i + 1)),
          meta: "Document passage",
          excerpt: section.text || section.content || "",
          href: `/memory/docs/${encodeURIComponent(topicId!)}/view${versionId ? "?versionId=" + encodeURIComponent(versionId) : ""}#${encodeURIComponent(section.anchorId)}`,
        }]),
      };
    }
    void read().then(
      (result) => {
        if (!controller.signal.aborted) setSelection({ request, data: result });
      },
      (err) => {
        if (!controller.signal.aborted)
          setSelection({
            request,
            data: {
              id: topicId,
              records: [],
              error: err instanceof Error ? err.message : "Could not open these records.",
            },
          });
      },
    );
    return () => controller.abort();
  }, [projectId, topicId, kind, state, thread, expectedVersion, request]);
  const data = selection?.request === request ? selection.data : null;
  const record = data?.records.find((r) => r.id === picked) ?? data?.records[0];
  // Endpoints follow visible rows, including keyboard/scroll selection; on narrow
  // windows the same ordered controls form an indented tree without SVG.
  useEffect(() => {
    const base = board.current,
      svg = wire.current;
    if (!base || !svg || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const draw = () => {
      frame = 0;
      if (!svg.getClientRects().length) return;
      const rect = svg.getBoundingClientRect();
      const roots = base
        .querySelector(".branch-root h2")
        ?.getBoundingClientRect();
      if (!roots) return;
      const paths: SVGPathElement[] = [];
      const visible = (el: Element) => {
        const box = el.getBoundingClientRect(),
          list = el.parentElement!.getBoundingClientRect();
        const y = box.top + box.height / 2;
        return y >= list.top && y <= list.bottom;
      };
      const connect = (
        left: DOMRect,
        right: DOMRect,
        active: boolean,
        evidence: boolean,
      ) => {
        const x1 = left.right - rect.left,
          x2 = right.left - rect.left,
          y1 = left.top + left.height / 2 - rect.top,
          y2 = right.top + right.height / 2 - rect.top;
        const mid = (x1 + x2) / 2,
          path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute(
          "d",
          `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`,
        );
        path.dataset.active = String(active);
        path.dataset.evidence = String(evidence);
        paths.push(path);
      };
      for (const node of base.querySelectorAll(".branch-topics > button")) {
        if (!visible(node)) continue;
        const active = node.getAttribute("aria-pressed") === "true",
          bounds = node.getBoundingClientRect();
        connect(roots, bounds, active, false);
        if (active)
          for (const row of base.querySelectorAll(".branch-records > button"))
            if (visible(row))
              connect(bounds, row.getBoundingClientRect(), false, true);
      }
      svg.replaceChildren(...paths);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const observer = new ResizeObserver(schedule);
    for (const el of [
      base,
      ...base.querySelectorAll(".branch-nodes,.branch-root"),
    ])
      observer.observe(el);
    base.addEventListener("scroll", schedule, true);
    schedule();
    return () => {
      observer.disconnect();
      base.removeEventListener("scroll", schedule, true);
      cancelAnimationFrame(frame);
    };
  }, [filtered, topicId, data]);
  const states = [documentState, conversationState];
  const loading = !queue || states.includes("loading");
  const unavailable = Boolean(queue?.error) || states.includes("denied") || states.includes("unavailable");
  const partial = queue?.partial || states.includes("partial");
  // Failed reads already have a specific warning and recovery action.
  const emptyMessage = unavailable && !topics.length ? null
    : loading ? "Loading project memory…"
    : query.trim() ? "No matching branches in this view."
    : partial ? "No branches in the loaded sources."
    : "No sources yet. Add a project document to trace its passages here.";
  return (
    <div className="memory-branches">
      <label className="branch-search-label" htmlFor={searchId}>Find a topic, source or person</label>
      <div className="branch-search">
        <Search size={16} aria-hidden="true" />
        <input
          id={searchId}
          placeholder="Search by name or keyword"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {(filtered.length > 0 || (!loading && !unavailable && !partial)) && (
          <small>{filtered.length} {filtered.length === 1 ? "branch" : "branches"} shown</small>
        )}
      </div>
      {queue?.error && (
        <p className="desk-alert" role="status">
          {queue.error}{" "}
          <button type="button" onClick={() => {
            setQueue(null);
            setQueueAttempt(n => n + 1);
          }}>Retry</button>
        </p>
      )}
      {!filtered.length ? (
        emptyMessage && <p className="desk-empty" role="status">{emptyMessage}</p>
      ) : (
        <div className="branch-board" ref={board}>
          <svg
            ref={wire}
            className="branch-wire"
            aria-hidden="true"
            focusable="false"
          />
          <div className="branch-root">
            <small>Project</small>
            <GitBranch size={31} strokeWidth={1.35} />
            <h2>{projectName}</h2>
          </div>
          <div className="branch-col">
            <small>Topics &amp; sources</small>
            <div
              className="branch-nodes branch-topics"
              aria-label="Memory branches"
            >
              {filtered.map((t) => (
                <button
                  type="button"
                  key={`${t.kind}:${t.id}`}
                  aria-pressed={topic === t}
                  onClick={() => {
                    setSelected(`${t.kind}:${t.id}`);
                    setPicked("");
                  }}
                >
                  <span>{t.label}</span>
                  <small>
                    {t.kind === "proposal"
                      ? "Change packet"
                      : t.kind === "document"
                        ? "Document"
                        : "Conversation"}
                    {t.state && " · " + t.state.replace(/_/g, " ")}
                  </small>
                </button>
              ))}
            </div>
          </div>
          <div className="branch-col">
            <small>Linked evidence</small>
            <div
              className="branch-nodes branch-records"
              aria-label="Linked records"
            >
              {!data ? (
                <p role="status">Loading records…</p>
              ) : data.error ? (
                <p role="alert">
                  {data.error}{" "}
                  <button
                    className="desk-link"
                    onClick={() => setAttempt((v) => v + 1)}
                  >
                    Retry
                  </button>
                </p>
              ) : !data.records.length ? (
                <p>
                  {state === "processing"
                    ? "Processing this document…"
                    : state === "failed"
                      ? canRetry
                        ? "Document processing failed. Open the source list to retry."
                        : "Document processing failed. Ask a project manager to retry processing."
                      : "No linked passages are available."}
                </p>
              ) : (
                data.records.map((r) => (
                  <button
                    key={r.id}
                    aria-pressed={record?.id === r.id}
                    onClick={() => setPicked(r.id)}
                  >
                    {kind === "conversation" ? (
                      <MessageSquare size={15} />
                    ) : (
                      <FileText size={15} />
                    )}
                    <span>
                      <small>{r.meta}</small>
                      {r.label}
                    </span>
                  </button>
                ))
              )}
            </div>
            {data?.more && <small>More passages in the document viewer</small>}
          </div>
        </div>
      )}
      {topic && (
        <div className="branch-reading">
          {data?.acceptedChange && (
            <p className="branch-wording">
              <small>Accepted change</small>
              {data.acceptedChange}
            </p>
          )}
          {data?.decision && (
            <p className="branch-wording">
              <small>Recorded decision</small>
              {data.decision}
            </p>
          )}
          {record && (
            <div>
              <span className="desk-meta">
                <BookOpen size={14} />
                {record.meta}
              </span>
              <h2>{record.label}</h2>
              {record.excerpt && <blockquote>{record.excerpt}</blockquote>}
              {record.href ? (
                record.external ? (
                  <a
                    className="desk-link"
                    href={record.href}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open original <ArrowUpRight size={14} />
                  </a>
                ) : (
                  <Link className="desk-link" to={record.href}>
                    Open passage <ArrowUpRight size={14} />
                  </Link>
                )
              ) : (
                <small>No direct source link available</small>
              )}
            </div>
          )}
          {kind === "proposal" && (
            <Link
              className="desk-link"
              to={`/truth-inbox/${encodeURIComponent(topic.id)}`}
            >
              Open change packet →
            </Link>
          )}
        </div>
      )}
      <footer className="branch-foot">
        {queue?.partial && "Recent review topics are shown. "}
        {documentState === "partial" && "Only loaded documents are shown. "}
        Open the{" "}
        <button type="button" className="desk-link" onClick={onSources}>
          source list
        </button>
        .
      </footer>
    </div>
  );
}
