import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { SocratesMarkdown } from "../components/ui/SocratesMarkdown";
import { useAuth } from "../context/AuthContext";
import { getProjectContextEntry, type ProjectContextEntry } from "../lib/api/research";

function reportPresentation({ body, title, source, tags }: ProjectContextEntry) {
  const heading = body.match(/^(?:\uFEFF)?(?:[ \t]*\r?\n)* {0,3}#[ \t]+([^\r\n]+)(?:\r?\n|$)/);
  if (!heading) return { title, body };
  const fullTitle = heading[1].replace(/[ \t]+#+[ \t]*$/, "").trim();
  // addToMemory caps metadata titles at 200 characters, but keeps the full
  // title in Markdown. Promote that proven match instead of losing its suffix.
  const wasCapped = source === "generated" && tags.includes("deep-research") &&
    fullTitle.startsWith("Deep Research — ") && fullTitle.length > 200 &&
    title.length === 200 && fullTitle.slice(0, 200).trim() === title.trim();
  if (fullTitle !== title.trim() && !wasCapped) return { title, body };
  // Display only: stored/exported Markdown and distinct headings stay intact.
  return {
    title: wasCapped ? fullTitle : title,
    body: body.slice(heading[0].length).replace(/^(?:[ \t]*\r?\n)+/, ""),
  };
}

export function MemoryContextPage() {
  const { contextId = "" } = useParams();
  const { activeProject } = useAuth();
  const [loadedEntry, setEntry] = useState<ProjectContextEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Never paint a previous workspace/route's report before the effect clears it.
  const entry = loadedEntry?.projectId === activeProject?.id && loadedEntry?.id === contextId ? loadedEntry : null;
  const report = entry ? reportPresentation(entry) : null;

  useEffect(() => {
    let cancelled = false;
    setEntry(null);
    setError(null);
    if (!activeProject?.id || !contextId) return;
    void getProjectContextEntry(activeProject.id, contextId)
      .then((value) => { if (!cancelled) setEntry(value); })
      .catch((caught) => { if (!cancelled) setError(caught instanceof Error ? caught.message : "Could not open this Memory artifact."); });
    return () => { cancelled = true; };
  }, [activeProject?.id, contextId]);

  return (
    <div className="h-full overflow-y-auto bg-bg px-8 py-10">
      <div className="mx-auto max-w-[980px]">
        <Link to="/memory" className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--teal-text)] hover:underline">← Project Memory</Link>
        {error ? <p role="alert" className="mt-8 rounded-xl border border-[var(--red)]/20 bg-[var(--tint-red)] p-4 font-sans text-[13px] text-[var(--red-text)]">{error}</p> : null}
        {!entry && !error ? <p className="mt-8 font-sans text-[13px] text-[var(--text-muted)]">{activeProject?.id ? "Loading saved research…" : "Select a workspace to open saved research."}</p> : null}
        {entry && report ? (
          <article className="mt-7 rounded-2xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-7">
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--teal-text)]">Saved Deep Research · {new Date(entry.createdAt).toLocaleString()}</p>
            <h1 className="mt-3 font-sans text-[32px] font-medium text-[var(--text-default)]">{report.title}</h1>
            <div className="mt-6"><SocratesMarkdown content={report.body} /></div>
          </article>
        ) : null}
      </div>
    </div>
  );
}
