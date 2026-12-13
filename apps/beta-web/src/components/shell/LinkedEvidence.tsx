import {useEffect, useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {Link, useLocation} from "react-router-dom";
import {useAuth} from "../../context/AuthContext";
import {linkTarget, readLinkedEvidence, sourceLabels, type Evidence, type LinkedTarget} from "../../lib/api/linkedEvidence";

export function LinkedEvidence({children}: {children: ReactNode}) {
  const {activeProject, user} = useAuth();
  const {pathname,search} = useLocation();
  const path = pathname.replace(/\/$/,"");
  const target = linkTarget(path, new URLSearchParams(search));
  if (!target || !activeProject) return children;
  return <SourceView key={JSON.stringify([activeProject.id,activeProject.projectRole,user?.id,path,search])}
    projectId={activeProject.id} target={target} path={path} />;
}

function SourceView({projectId, target, path}: {projectId: string; target: LinkedTarget; path: string}) {
  const {kind,id,parentId} = target;
  const [result,setResult] = useState<Evidence | "failed" | null>();
  const [attempt,setAttempt] = useState(0);
  const focus = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    queueMicrotask(() => {
      if (signal.aborted) return;
      void readLinkedEvidence(projectId, {kind,id,parentId}, signal)
        .then(row => { if (!signal.aborted) setResult(row); })
        .catch(() => { if (!signal.aborted) setResult("failed"); });
    });
    return () => controller.abort();
  },[projectId,kind,id,parentId,attempt]);
  useLayoutEffect(() => { if (result !== undefined) focus.current?.focus(); }, [result]);
  const label = sourceLabels[kind];
  const destination = path === "/settings" ? "Settings" : path === "/dashboard" ? "Dashboard" : "Project Memory";
  return <section className="desk-scroll">
    <div className="desk-page max-w-[820px] [overflow-wrap:anywhere]">
      <Link to={path} className="desk-link">Back to {destination}</Link>
      <p className="mt-6 font-mono text-xs uppercase tracking-widest text-[var(--text-muted)]">{label}</p>
      {result === undefined ? <p role="status" className="mt-3">Checking access…</p>
        : result === null || result === "failed" ? <div role="alert" className="mt-3">
          <h1 ref={focus} tabIndex={-1} className="text-2xl">This linked source is unavailable.</h1>
          <p className="my-3 text-sm">We couldn’t verify this exact item in the current workspace. Check the workspace and your access.</p>
          {result === "failed" && <button type="button" className="desk-secondary"
            onClick={() => {setResult(undefined);setAttempt(n => n+1);}}>Try again</button>}
        </div> : <article className="mt-3">
          <h1 ref={focus} tabIndex={-1} className="text-2xl">{result.heading}</h1>
          {result.passages.map((body,i) => <p key={i} className="mt-4 whitespace-pre-wrap border-t border-[var(--desk-rule)] pt-4 leading-relaxed">{body}</p>)}
          {result.documentPath && <Link to={result.documentPath} className="desk-link mt-5">Open cited document version</Link>}
        </article>}
    </div>
  </section>;
}
