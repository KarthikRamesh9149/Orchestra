import { motion } from "framer-motion";
import { useMotionPreference } from "../hooks/useMotionPreference";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowRightIcon } from "../components/ui/AppIcons";
import { SocratesLogo } from "../components/ui/SocratesLogo";
import { useAuth } from "../context/AuthContext";
import type { ProjectSummary } from "../lib/api/auth";
import { prefetchPrimaryRoute } from "../lib/performance/prefetch";
import {isDesktop, isSharedDesktop} from '../lib/desktop';

function projectRole(project: ProjectSummary, userId?: string) {
  const role = project.projectRole ?? project.members?.find(member => member.userId === userId && member.isActive)?.projectRole;
  return role === "dev" || role === "manager" || role === "client" ? role : undefined;
}

function roleLabel(role: NonNullable<ProjectSummary["projectRole"]>) {
  if (role === "manager") return "Manager";
  if (role === "client") return "Client";
  return "Dev";
}

export function WorkspacesPage() {
  const { user } = useAuth();
  // A failed request or partially typed name belongs to one actor and org.
  return <WorkspaceChooser key={JSON.stringify([user?.id, user?.orgId])} />;
}

function WorkspaceChooser() {
  const navigate = useNavigate();
  const reduceMotion = useMotionPreference();
  const location = useLocation();
  const { user, projects, selectProject, createWorkspace, pendingCreation, recoverCreation, signOut, workspaceBusy } = useAuth();
  const local = isDesktop() && !isSharedDesktop();
  const [signingOut, setSigningOut] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(() => {
    const state = location.state as { workspaceError?: unknown } | null;
    return typeof state?.workspaceError === "string" ? state.workspaceError : null;
  });

  const sortedProjects = useMemo(() => [...projects], [projects]);
  const canCreateWorkspace = user?.workspaceRoleDefault === "manager";
  const busy = Boolean(workspaceBusy || busyProjectId || creating || signingOut);
  const resumeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The submitting input disappears when the server outcome is uncertain.
    if (pendingCreation && !busy) resumeButton.current?.focus();
  }, [pendingCreation, busy]);

  const leaveWorkspace = async () => {
    if (busy) return;
    if (local) { navigate("/onboarding"); return; }
    setError(null);
    setSigningOut(true);
    try {
      await signOut();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Sign-out was not confirmed. Please retry.");
    } finally { setSigningOut(false); }
  };

  const openWorkspace = async (projectId: string) => {
    if (busy) return;
    setBusyProjectId(projectId);
    setError(null);
    const target = projects.find((project) => project.id === projectId);
    if (!target?.organizationId || !projectRole(target, user?.id) || !user) {
      setBusyProjectId(null);
      setError("We couldn’t confirm your workspace access. Reload and try again.");
      return;
    }
    const optimistic = target.organizationId === user.orgId;
    try {
      const selection = selectProject(projectId, { optimistic });
      if (optimistic) {
        navigate(projectRole(target, user?.id) === "client" ? "/client-workspace" : "/memory", { replace: true });
      }
      const selected = await selection;
      if (!selected) throw new Error("Workspace access is no longer available.");
      if (!optimistic) {
        navigate(selected.projectRole === "client" ? "/client-workspace" : "/memory", { replace: true });
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Could not open workspace.";
      if (optimistic) navigate("/workspaces", { replace: true, state: { workspaceError: message } });
      setError(message);
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleCreateWorkspace = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = newWorkspaceName.trim();
    if (name.length < 2 || busy || pendingCreation || !canCreateWorkspace) return;
    setCreating(true);
    setError(null);
    setRecoveryError(null);
    try {
      const created = await createWorkspace({ name });
      setNewWorkspaceName("");
      if (!created) return;
      // Creation already switches and refreshes membership in AuthContext.
      navigate("/memory", { replace: true, state: { addEvidenceTo: created.id } });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create workspace.");
    } finally {
      setCreating(false);
    }
  };

  const recover = async (action: "open" | "refresh") => {
    if (!pendingCreation || busy) return;
    setCreating(true);
    setError(null);
    setRecoveryError(null);
    try {
      const selected = await recoverCreation(action);
      setNewWorkspaceName("");
      if (selected) navigate("/memory", { replace: true, state: { addEvidenceTo: selected.id } });
    } catch {
      setRecoveryError(action === "open"
        ? "We still couldn’t verify access. Refresh the list or contact your workspace manager."
        : "The workspace list is unavailable. Reconnect and try again.");
    } finally { setCreating(false); }
  };

  return (
    <main className="min-h-screen bg-bg px-4 py-5 sm:px-6 sm:py-10">
      <section className="mx-auto flex w-full max-w-[980px] flex-col gap-5 sm:gap-8">
        <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-4 rounded-[24px] border border-[var(--border-soft)] bg-[var(--bg-card)] p-5 shadow-[0_18px_60px_rgba(26,22,18,0.06)] sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-x-5 sm:gap-y-2 sm:p-8">
          <div className="hidden h-16 w-16 items-center justify-center rounded-2xl bg-[var(--bg-inset)] sm:row-span-2 sm:flex">
            <SocratesLogo size={25} className="text-[var(--text-default)]" />
          </div>
          <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--terracotta-text)]">
            <div className="hidden min-[360px]:block sm:hidden" aria-hidden><SocratesLogo size={18} /></div>
            {local ? "On this Mac" : "Workspace access"}
          </div>
          <button
            type="button"
            disabled={busy} onClick={() => void leaveWorkspace()}
            className="min-h-[44px] rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] px-3 py-2.5 font-sans text-[13px] text-[var(--text-default)] transition-colors hover:border-[#B8543D]/40 hover:bg-[var(--bg-inset)] sm:col-start-3 sm:row-span-2 sm:row-start-1 sm:px-4"
          >
            {local ? "Privacy and setup" : signingOut ? "Logging out…" : "Log out"}
          </button>
          <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
            <h1 className="font-sans text-[28px] leading-tight text-[var(--text-default)] [overflow-wrap:anywhere] sm:text-[36px]">Choose a workspace</h1>
            <p className="mt-2 font-sans text-[14px] text-[var(--text-muted)] [overflow-wrap:anywhere]">
              {local ? "Local workspaces stay on this Mac. No hosted account is required." : <>Signed in as <bdi>{user?.email}</bdi>. Documents belong to the selected workspace.</>}
            </p>
          </div>
        </header>

        {error ? (
          <div className="rounded-xl border border-[#9E3B2E]/20 bg-[#9E3B2E]/5 px-4 py-3">
            <p role="alert" className="font-sans text-[13px] leading-5 text-[var(--red-text)]">{error}</p>
          </div>
        ) : null}

        {sortedProjects.length > 0 && <div className="grid gap-4 md:grid-cols-2">
          {sortedProjects.map((project, index) => {
            const role = projectRole(project, user?.id);
            const unavailable = !user || !role || !project.organizationId;
            const prefetch = () => {
              if (unavailable || busy || role === "client" || project.organizationId !== user.orgId) return;
              void prefetchPrimaryRoute("/memory", project.id, role === "manager");
            };
            return (
              <motion.button
                key={project.id}
                aria-current={project.current ? "true" : undefined}
                type="button"
                disabled={busy || unavailable}
                initial={reduceMotion ? false : { y: 5 }}
                animate={{ y: 0 }}
                transition={reduceMotion ? { duration: 0 } : { duration: 0.16, delay: Math.min(index, 4) * 0.02 }}
                onClick={() => void openWorkspace(project.id)}
                onPointerEnter={prefetch}
                onFocus={prefetch}
                className="group rounded-[18px] border border-[rgba(26,22,18,0.08)] bg-[var(--bg-card)] p-5 text-left shadow-[0_10px_36px_rgba(26,22,18,0.04)] transition-colors hover:border-[#B8543D]/50 hover:bg-[var(--bg-hover)]"
              >
                <div className="flex items-start justify-between gap-3 sm:gap-4">
                  <div className="min-w-0">
                    <p className="[overflow-wrap:anywhere] font-sans text-[20px] font-medium text-[var(--text-default)]"><bdi>{project.name}</bdi></p>
                    <p className="mt-2 font-sans text-[13px] leading-6 text-[var(--text-muted)] [overflow-wrap:anywhere]">
                      {!local && project.organizationName ? <bdi>{project.organizationName}</bdi> : "Project workspace"} · {unavailable ? "Access unavailable" : roleLabel(role) + " access"}
                      {project.current && !unavailable && <span className="font-medium text-[var(--teal-text)]"> · Current</span>}
                    </p>
                  </div>
                  <span className="mt-1 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-[var(--bg-inset)] text-[var(--terracotta-text)] motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5">
                    <ArrowRightIcon className="h-4 w-4" />
                  </span>
                </div>
                {busyProjectId === project.id ? (
                  <p className="mt-4 font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--terracotta-text)]">Opening...</p>
                ) : null}
              </motion.button>
            );
          })}
        </div>}

        {projects.length === 0 && !canCreateWorkspace && !pendingCreation && (
          <p role="status" className="rounded-2xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-5 text-sm leading-6 text-[var(--text-default)]">
            No workspaces are available for this account. Ask a workspace manager for an invitation or sign in with another account.
          </p>
        )}

        {pendingCreation ? (
          <section className="rounded-[20px] border border-[var(--border-soft)] bg-[var(--bg-card)] p-6" aria-label="Workspace recovery">
            <div role="alert" className="text-sm leading-6 text-[var(--text-default)] [overflow-wrap:anywhere]">
              <p>{pendingCreation.projectId
                ? <>“{pendingCreation.name}” was created. We couldn’t confirm it was open.</>
                : <>We could not confirm whether “{pendingCreation.name}” was created. Refresh the list and check for it before creating another workspace.</>}</p>
              {recoveryError && <p>{recoveryError}</p>}
            </div>
            <div className="mt-4 flex flex-wrap gap-3">
              {pendingCreation.projectId && (
                <button type="button" ref={resumeButton} disabled={busy} onClick={() => void recover("open")}
                  className="min-h-[44px] rounded-xl bg-[var(--desk-action)] px-5 text-sm font-medium text-[var(--desk-on-action)]">
                  Retry opening
                </button>
              )}
              <button type="button" ref={pendingCreation.projectId ? null : resumeButton} disabled={busy} onClick={() => void recover("refresh")}
                className="min-h-[44px] rounded-xl border border-[var(--border-soft)] px-5 text-sm text-[var(--text-default)]">
                Refresh list
              </button>
            </div>
            {creating && <p className="mt-2 text-sm text-[var(--text-muted)]" role="status">Checking access…</p>}
          </section>
        ) : canCreateWorkspace ? <form onSubmit={(event) => void handleCreateWorkspace(event)} className="rounded-[20px] border border-[rgba(26,22,18,0.08)] bg-[var(--bg-card)] p-6">
          <label htmlFor="workspace-name" className="block font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--terracotta-text)]">New workspace name</label>
          <div className="mt-4 flex flex-col gap-3 md:flex-row">
            <input
              id="workspace-name"
              aria-describedby="workspace-name-hint"
              disabled={busy}
              value={newWorkspaceName}
              onChange={(event) => setNewWorkspaceName(event.target.value)}
              placeholder="Enter a product or team name"
              className="min-h-[48px] min-w-0 flex-1 rounded-xl border border-[var(--text-faint)] bg-[var(--bg-card)] px-4 font-sans text-[14px] text-[var(--text-default)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--terracotta-text)]"
            />
            <button
              type="submit"
              disabled={newWorkspaceName.trim().length < 2 || busy}
              className="inline-flex min-h-[48px] items-center justify-center rounded-xl bg-[var(--desk-action)] px-5 font-sans text-[13px] font-medium text-[var(--desk-on-action)] transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {creating ? "Creating..." : "Create workspace"}
            </button>
          </div>
          <p id="workspace-name-hint" className="mt-2 text-sm text-[var(--text-muted)]">Use at least two characters. Next, add a project brief and ask Socrates to find the supporting passages.</p>
        </form> : null}
      </section>
    </main>
  );
}
