import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../../lib/clipboard";

const agents = { codex: "Codex", claude: "Claude", cursor: "Cursor", vscode: "VS Code" };
type Props = {
  projectId: string;
  actorUserId: string;
  packId: string | null;
  targetAgent: "codex" | "claude" | "cursor";
};
type Scope = Omit<Props, "targetAgent"> & { client: keyof typeof agents };
type Pairing = {
  id: string;
  projectId: string;
  packId: string;
  client: keyof typeof agents;
  expiresAt: string;
  status: "active" | "stored" | "expired" | "pair_again" | "unverified";
  setup?: string;
};

function canUse(pairing: Pairing, scope: Scope) {
  return pairing.projectId === scope.projectId && pairing.packId === scope.packId &&
    pairing.client === scope.client && pairing.status === "active" &&
    Date.parse(pairing.expiresAt) > Date.now() && !!pairing.setup;
}

async function inspect(scope: Scope) {
  const { projectId, actorUserId, packId, client: selectedClient } = scope;
  const result = await window.orchestra?.mcp?.inspect({
    projectId, actorUserId, ...(packId ? { packId, client: selectedClient } : {})
  });
  if (!result?.ok) throw new Error("Pairings could not be checked. Reopen Orchestra or retry.");
  const data = result.data;
  const scoped = data && typeof data === "object" && "version" in data && data.version === 1 &&
    "projectId" in data && data.projectId === projectId && "actorUserId" in data && data.actorUserId === actorUserId &&
    "pairings" in data && Array.isArray(data.pairings) ? data.pairings : null;
  // A pre-upgrade shell may return the old array with setup text for every
  // workspace. Verify this local owner, then retain only revocation metadata.
  if (!scoped && Array.isArray(data)) {
    const bootstrap = await window.orchestra?.bootstrap();
    const owner = bootstrap?.ok ? bootstrap.data as { user?: { id: string }; workspaces?: Array<{ projectId: string; current: boolean }> } : null;
    if (owner?.user?.id !== actorUserId || !owner.workspaces?.some(row => row.current && row.projectId === projectId))
      throw new Error("The local workspace changed. Reopen Delivery Control.");
  } else if (!scoped) {
    throw new Error("The local workspace changed. Reopen Delivery Control.");
  }
  const rows: Pairing[] = [];
  for (const row of scoped ?? data as unknown[]) {
    if (!row || typeof row !== "object") continue;
    const { id, projectId: project, packId: pack, client, expiresAt, status, setup } = row as Partial<Pairing>;
    if (project !== projectId || !id || typeof id !== "string" || !pack || typeof pack !== "string" ||
        !client || !Object.prototype.hasOwnProperty.call(agents, client) || typeof expiresAt !== "string") continue;
    const current = !!scoped && pack === packId && client === selectedClient;
    const verified = current && status === "active" && Date.parse(expiresAt) > Date.now() &&
      typeof setup === "string" && !!setup.trim() && !/mcp_[a-zA-Z0-9_-]{43}/.test(setup);
    rows.push({
      id, projectId, packId: pack, client, expiresAt,
      status: status === "expired" || Date.parse(expiresAt) <= Date.now() ? "expired"
        : !scoped || status === "pair_again" ? "pair_again" : !current ? "stored" : verified ? "active" : "unverified",
      ...(verified ? { setup } : {})
    });
  }
  return { rows, supported: !!scoped };
}

export function DesktopMcpSetup({ projectId, actorUserId, packId, targetAgent }: Props) {
  // VS Code is a client for this exact pack, not a Preflight target agent.
  // A new pack or workspace always starts with the chosen target agent.
  const preflight = useMemo(() => ({ projectId, actorUserId, packId, targetAgent }), [projectId, actorUserId, packId, targetAgent]);
  const [vsCodeFor, setVsCodeFor] = useState<Props | null>(null);
  const client = vsCodeFor === preflight ? "vscode" : targetAgent;
  const scope = useMemo<Scope>(() => ({ projectId, actorUserId, packId, client }), [projectId, actorUserId, packId, client]);
  const active = useRef<Scope | null>(null);
  const revision = useRef(0);
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof inspect>> & { scope: Scope }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function reload(current: Scope) {
    const request = ++revision.current;
    setError("");
    try {
      const next = await inspect(current);
      if (active.current !== current || revision.current !== request) return;
      setSnapshot({ ...next, scope: current });
      return next;
    } catch {
      if (active.current !== current || revision.current !== request) return;
      setSnapshot(undefined);
      setError("Pairings could not be checked. Reopen your workspace or retry.");
    }
  }

  useLayoutEffect(() => {
    active.current = scope;
    setMessage("");
    void reload(scope);
    return () => { active.current = null; ++revision.current; };
  }, [scope]);

  useEffect(() => {
    if (busy) return;
    const refresh = () => { void reload(scope); };
    window.addEventListener("focus", refresh);
    const expiry = Math.min(...(snapshot?.rows ?? []).filter(row => row.status !== "expired")
      .map(row => Date.parse(row.expiresAt)).filter(Number.isFinite));
    const timer = Number.isFinite(expiry) ? window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(0, expiry - Date.now() + 10))) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearTimeout(timer);
    };
  }, [scope, snapshot, busy]);

  async function action(id?: string) {
    if (busy || active.current !== scope || (!id && (!packId || !snapshot?.supported))) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const api = window.orchestra?.mcp;
      if (!api) throw new Error();
      const result = await (id ? api.revoke(id) : api.pair({ projectId, packId, client }));
      if (!result.ok) throw new Error();
      if (id && active.current) {
        setSnapshot(previous => previous && ({ ...previous, rows: previous.rows.filter(row => row.id !== id) }));
        setMessage("Pairing revoked. Remove its entry from the agent settings.");
      }
      if (active.current) await reload(active.current);
    } catch {
      if (active.current === scope) setError(id
        ? "Revocation could not be confirmed. Keep Orchestra open and try again."
        : "Pairing could not be confirmed. Check this Preflight and remove unused pairings before retrying.");
    } finally {
      setBusy(false);
    }
  }

  async function copy(row: Pairing) {
    if (busy || !canUse(row, scope)) return;
    setBusy(true);
    setMessage("");
    try {
      const fresh = (await reload(scope))?.rows.find(item => item.id === row.id);
      if (active.current !== scope) return;
      if (!fresh?.setup || fresh.setup !== row.setup || !canUse(fresh, scope)) {
        setError("The pairing changed. Check the current Preflight before copying.");
        return;
      }
      await copyText(fresh.setup);
      if (active.current === scope) setMessage("Configuration copied. Add it alongside existing servers in your agent settings.");
    } catch {
      if (active.current === scope) setError("Configuration could not be copied.");
    } finally {
      setBusy(false);
    }
  }

  const current = snapshot?.scope === scope;
  const rows = snapshot?.scope.projectId === projectId && snapshot.scope.actorUserId === actorUserId ? snapshot.rows : [];
  return <section aria-labelledby="desktop-mcp-heading" className="mt-4 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-elevated)] p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="desktop-mcp-heading" className="text-base font-semibold text-[var(--text-default)]">Desktop agent pairings</h2>
      <button type="button" disabled={busy} onClick={() => void reload(scope)}
        className="rounded-lg border border-[var(--border-soft)] px-3 py-2 text-xs text-[var(--text-default)] disabled:opacity-50">
        {error ? "Retry pairing check" : "Refresh pairings"}
      </button>
    </div>
    <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">This Mac supports up to eight pairings across projects. Pairings expire after seven days. Revoke unused pairings in their project, even without reopening the Preflight.</p>
    {packId ? <>
      <label className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[var(--text-default)]">
        Desktop MCP client
        <select value={client} disabled={busy} onChange={event => setVsCodeFor(event.target.value === "vscode" ? preflight : null)}
          className="rounded-lg border border-[var(--border-soft)] bg-[var(--bg-elevated)] px-3 py-2">
          <option value={targetAgent}>{agents[targetAgent]}</option>
          <option value="vscode">VS Code</option>
        </select>
      </label>
      <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{agents[client]} can read this Preflight and record Postflight evidence. It cannot approve changes. Keep Orchestra open while the agent works.</p>
      {client === "vscode" && <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">
        Pair VS Code directly through MCP. No Orchestra extension is required. Merge the copied server entry into your user-level <code>mcp.json</code> in VS Code.
      </p>}
      <button type="button" disabled={busy || !current || !snapshot?.supported} onClick={() => void action()}
        className="mt-2 rounded-lg bg-[var(--terracotta)] px-3 py-2 text-xs text-white disabled:opacity-50">
        Create desktop pairing
      </button>
    </> : null}
    {error && <p role="alert" className="mt-2 text-xs text-[var(--text-default)]">{error}</p>}
    {message && <p role="status" className="mt-2 text-xs text-[var(--text-muted)]">{message}</p>}
    {current && !snapshot.supported && <p className="mt-2 text-xs text-[var(--text-muted)]">Update Orchestra to create or copy a pairing. Existing entries can still be revoked.</p>}
    {!current && !error && <p role="status" className="mt-2 text-xs text-[var(--text-muted)]">Checking pairings…</p>}
    {current && !rows.length && <p className="mt-2 text-xs text-[var(--text-muted)]">No desktop pairings in this project.</p>}
    {rows.map(row => {
      const verified = current && canUse(row, scope);
      const expires = Date.parse(row.expiresAt);
      const expired = row.status === "expired" || expires <= Date.now();
      const label = expired ? "Expired" : verified ? "Current Preflight" : row.status === "pair_again" ? "Pair again"
        : row.status === "unverified" ? "Could not verify" : "Revoke only";
      return <article key={row.id} className="mt-3 rounded-lg bg-[var(--bg-inset)] p-3" aria-label={agents[row.client] + " · " + row.packId}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-medium text-[var(--text-default)]">{agents[row.client]} · {label}</p>
            <p className="break-all text-xs text-[var(--text-muted)]">Preflight <span className="font-mono">{row.packId}</span></p>
            <p className="text-xs text-[var(--text-muted)]">Pairing {row.id.slice(0, 8)} · {Number.isFinite(expires)
              ? <time dateTime={row.expiresAt}>{expired ? "Expired " : "Expires "}{new Date(expires).toLocaleString()}</time>
              : "Expiry unavailable"}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => void action(row.id)}
            className="rounded-lg border border-[var(--border-soft)] px-3 py-2 text-xs text-[var(--text-default)] disabled:opacity-50">Revoke pairing</button>
        </div>
        {verified && <>
          <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all text-[11px] text-[var(--text-muted)]">{row.setup}</pre>
          <button type="button" disabled={busy} onClick={() => void copy(row)}
            className="mt-2 rounded-lg border border-[var(--border-soft)] px-3 py-2 text-xs text-[var(--terracotta-text)] disabled:opacity-50">Copy agent configuration</button>
        </>}
      </article>;
    })}
  </section>;
}
