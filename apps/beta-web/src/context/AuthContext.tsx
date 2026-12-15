import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {SharedServerBanner} from '../components/shell/SharedServerBanner';
import {
  createProject,
  clearAuth,
  loadBootstrap,
  joinWorkspace as joinWorkspaceApi,
  loadActiveProject,
  login,
  logout,
  openCreatedWorkspace,
  setActiveProject as setActiveProjectApi,
  signup,
  switchWorkspace,
  type AuthUser,
  type JoinWorkspaceInput,
  type ProjectSummary
} from "../lib/api/auth";
import { useWorkspaceStore } from "../store/workspaceStore";
import { useChatStore } from "../store/chatStore";
import { ApiError } from "../lib/api/client";
import { DesktopCredentialError, isDesktop, isSharedDesktop, type CredentialRecovery } from "../lib/desktop";
import { KeychainAccess } from "../components/shell/KeychainAccess";

type WorkspaceCreation = { creatorId: string; orgId: string; name: string; projectId: string | null };

// A boolean blocks the first render on tab reload. Shared windows also
// recover this state from their protected grant after the window closes.
const signOutKey = "orchestra.logoutPending";
function remoteSession() { return isSharedDesktop() || !isDesktop(); }
function signOutPending() {
  try { return remoteSession() && sessionStorage.getItem(signOutKey) === "1"; } catch { return false; }
}
function rememberSignOut(pending: boolean) {
  if (!remoteSession()) return;
  try {
    if (pending) sessionStorage.setItem(signOutKey, "1");
    else sessionStorage.removeItem(signOutKey);
  } catch { /* The current tab remains protected in memory. */ }
}

type AuthStatus = "loading" | "anonymous" | "authenticated" | "unavailable";

type AuthContextValue = {
  status: AuthStatus;
  user: AuthUser | null;
  activeProject: ProjectSummary | null;
  projects: ProjectSummary[];
  workspaceBusy: boolean;
  error: string | null;
  signIn: (input: { email: string; password: string }) => Promise<void>;
  createAccount: (input: { orgName: string; displayName: string; email: string; password: string; projectName: string }) => Promise<void>;
  joinWorkspace: (input: JoinWorkspaceInput) => Promise<void>;
  pendingCreation: WorkspaceCreation | null;
  recoverCreation: (action: "open" | "refresh") => Promise<ProjectSummary | null>;
  createWorkspace: (input: { name: string }) => Promise<ProjectSummary | null>;
  selectProject: (projectId: string, options?: { optimistic?: boolean }) => Promise<ProjectSummary | null>;
  signOut: () => Promise<void>;
  refreshProject: (isCurrent?: () => boolean) => Promise<ProjectSummary | null>;
  refreshProjects: () => Promise<ProjectSummary[]>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [activeProject, setActiveProject] = useState<ProjectSummary | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [logoutPending, setLogoutPending] = useState(signOutPending);
  const signOutLock = useRef(logoutPending);
  const [sessionCheck, setSessionCheck] = useState<"checking" | "active" | "unknown" | null>(null);
  const maskWorkspace = useCallback((locked: boolean) => {
    signOutLock.current = locked;
    rememberSignOut(locked);
    setLogoutPending(locked);
    setSessionCheck(null);
  }, []);
  const [creation, setCreation] = useState<WorkspaceCreation | null>(null);
  const pendingCreation = creation && user?.id === creation.creatorId && user.orgId === creation.orgId ? creation : null;
  const workspaceChange = useRef(false);
  const selectionVersion = useRef(0);
  useEffect(() => () => { selectionVersion.current++; }, []);
  // A same-organization selection can mount Memory before its request
  // resolves. Serialize changes across the chooser and the inline picker.
  const changeWorkspace = useCallback(async <T,>(operation: () => Promise<T>, signingOut = false) => {
    if (signOutLock.current && !signingOut) throw new Error("Finish signing out before changing workspaces.");
    if (workspaceChange.current) throw new Error("Another workspace change is in progress. Please wait.");
    selectionVersion.current++;
    workspaceChange.current = true;
    setWorkspaceBusy(true);
    try {
      return await operation();
    } finally {
      workspaceChange.current = false;
      setWorkspaceBusy(false);
    }
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [credentialRecovery, setCredentialRecovery] = useState<DesktopCredentialError | null>(null);

  useEffect(() => {
    if (status !== "authenticated" || !import.meta.env.PROD) return;
    // Load non-critical measurement only after the authenticated UI is mounted.
    void import("../lib/webVitals").then(({ startWebVitals }) => startWebVitals()).catch(() => {});
  }, [status]);

  const refreshSelection = useCallback(async (options?: { insideChange?: boolean; isCurrent?: () => boolean; scope?: AuthUser }) => {
    if (signOutLock.current || (workspaceChange.current && !options?.insideChange)) return null;
    const version = ++selectionVersion.current;
    const result = await loadActiveProject(options?.scope ?? user ?? undefined);
    // The caller may also have lost authority without a workspace switch.
    // Check before publishing to either React or persisted state.
    if (version !== selectionVersion.current || options?.isCurrent?.() === false) return null;
    if (result.activeProject) setActiveProjectApi(result.activeProject);
    else useWorkspaceStore.getState().clearActiveProject();
    setProjects(result.projects);
    setActiveProject(result.activeProject);
    return result;
  }, [user]);
  const refreshProject = useCallback(async (isCurrent?: () => boolean) =>
    (await refreshSelection({ isCurrent }))?.activeProject ?? null, [refreshSelection]);
  const refreshProjects = useCallback(async () => (await refreshSelection())?.projects ?? [], [refreshSelection]);

  const bootstrap = useCallback(async (checking = false) => {
    if (signOutLock.current && !checking) return;
    if (checking) setSessionCheck("checking");
    try {
      const workspace = await loadBootstrap();
      if (signOutLock.current) {
        if (checking) setSessionCheck("active");
        return;
      }
      const nextProject = workspace.activeProject;
      setProjects(workspace.projects);
      setUser(workspace.user);
      setActiveProject(nextProject);
      setStatus("authenticated");
      setError(null);
    } catch (caught) {
      // An earlier startup belongs to a session that was already replaced.
      // It must not clear or overwrite the newer session's state.
      if (caught instanceof ApiError && caught.code === "session_changed") {
        if (checking && signOutLock.current) setSessionCheck("unknown");
        return;
      }
      if (isSharedDesktop() && caught instanceof ApiError && caught.code === "shared_logout_pending") {
        maskWorkspace(true);
        return;
      }
      if (signOutLock.current) {
        if (!checking) return;
        if (!(caught instanceof ApiError) || caught.status !== 401) {
          setSessionCheck("unknown");
          return;
        }
      }
      setCredentialRecovery(isDesktop() && caught instanceof DesktopCredentialError ? caught : null);
      setError(caught instanceof Error ? caught.message : "Session expired");
      if (!(caught instanceof ApiError) || ![401, 403].includes(caught.status)) {
        setStatus("unavailable");
        return;
      }
      clearAuth();
      maskWorkspace(false);
      setCreation(null);
      setUser(null);
      setActiveProject(null);
      setProjects([]);
      setStatus("anonymous");
    }
  }, [maskWorkspace]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const resumeAfterUnlock = useCallback(() => {
    setCredentialRecovery(null);
    setStatus("loading");
    return bootstrap();
  }, [bootstrap]);

  const signIn = useCallback(
    async (input: { email: string; password: string }) => {
      if (signOutLock.current) throw new Error("Finish signing out first.");
      selectionVersion.current++;
      setError(null);
      const nextUser = await login({ email: input.email, password: input.password });
      useWorkspaceStore.getState().clearActiveProject();
      setActiveProject(null);
      setUser(nextUser);
      await refreshSelection({ scope: nextUser });
      setStatus("authenticated");
    },
    [refreshSelection]
  );

  const createAccount = useCallback(
    async (input: { orgName: string; displayName: string; email: string; password: string; projectName: string }) => {
      if (signOutLock.current) throw new Error("Finish signing out first.");
      selectionVersion.current++;
      setError(null);
      const nextUser = await signup({
        orgName: input.orgName,
        displayName: input.displayName,
        email: input.email,
        password: input.password
      });
      useWorkspaceStore.getState().clearActiveProject();
      setActiveProject(null);
      setUser(nextUser);
      await createProject({
        name: input.projectName,
        description: "Orchestra Beta project memory workspace"
      });
      await refreshSelection({ scope: nextUser });
      setStatus("authenticated");
    },
    [refreshSelection]
  );

  const joinWorkspace = useCallback(
    async (input: JoinWorkspaceInput) => {
      if (signOutLock.current) throw new Error("Finish signing out first.");
      selectionVersion.current++;
      setError(null);
      const nextUser = await joinWorkspaceApi(input);
      useWorkspaceStore.getState().clearActiveProject();
      setActiveProject(null);
      setUser(nextUser);
      await refreshSelection({ scope: nextUser });
      setStatus("authenticated");
    },
    [refreshSelection]
  );

  const finishCreation = useCallback(async (receipt: WorkspaceCreation) => {
    if (!receipt.projectId || user?.id !== receipt.creatorId || user.orgId !== receipt.orgId) {
      throw new Error("Choose the account that created this workspace.");
    }
    const version = selectionVersion.current;
    const selected = await openCreatedWorkspace(receipt.projectId, user, () => version === selectionVersion.current);
    setUser(selected.user);
    setProjects(selected.projects);
    setActiveProject(selected.project);
    setCreation(null);
    return selected.project;
  }, [user]);

  const createWorkspace = useCallback(
    (input: { name: string }) => changeWorkspace(async () => {
      if (user?.workspaceRoleDefault !== "manager") throw new Error("Workspace manager access required.");
      if (pendingCreation) throw new Error("Check the workspace list before creating a project.");
      const version = selectionVersion.current;
      const receipt: WorkspaceCreation = { creatorId: user.id, orgId: user.orgId, name: input.name, projectId: null };
      try {
        const created = await createProject({ name: input.name, description: "Orchestra Beta project memory workspace" });
        if (typeof created?.id !== "string" || !created.id.trim() ||
            (created.organizationId !== undefined && created.organizationId !== user.orgId) ||
            (created.orgId !== undefined && created.orgId !== user.orgId) ||
            (created.createdBy !== undefined && created.createdBy !== user.id)) {
          throw new Error("Workspace identity could not be confirmed.");
        }
        receipt.projectId = created.id;
      } catch (caught) {
        // Only explicit refusals are safe to resubmit. A network error or
        // gateway failure may have occurred after the transaction committed.
        if (caught instanceof ApiError && [400, 401, 403, 409, 422, 429].includes(caught.status)) throw caught;
        if (version !== selectionVersion.current) throw new Error("The session changed.");
        setCreation(receipt);
        return null;
      }
      if (version !== selectionVersion.current) throw new Error("The session changed.");
      try {
        return await finishCreation(receipt);
      } catch (caught) {
        if (version !== selectionVersion.current) throw caught;
        setCreation(receipt);
        return null;
      }
    }),
    [changeWorkspace, finishCreation, pendingCreation, user]
  );

  const recoverCreation = useCallback((action: "open" | "refresh") => changeWorkspace(async () => {
    if (!pendingCreation) throw new Error("The session changed. Check the workspace list.");
    if (action === "open") return finishCreation(pendingCreation);
    // An unknown result cannot be reconciled by name. Let the user inspect
    // the authoritative list before they decide whether to start again.
    if (!await refreshSelection({ insideChange: true })) throw new Error("Refresh the list again.");
    setCreation(null);
    return null;
  }), [changeWorkspace, finishCreation, pendingCreation, refreshSelection]);

  const selectProject = useCallback(
    (projectId: string, options?: { optimistic?: boolean }) => changeWorkspace(async () => {
      const candidate = projects.find((item) => item.id === projectId);
      if (!candidate?.organizationId || !user || !candidate.projectRole) return null;
      const optimistic = options?.optimistic && candidate.organizationId === user.orgId;

      // A project inside the already-authorized organization can render
      // immediately while the durable session preference is persisted. Cross-
      // organization switches still wait for fresh server cookies so requests
      // can never escape the active tenant boundary.
      const previousProject = activeProject;
      if (optimistic) {
        setActiveProjectApi(candidate);
        setActiveProject(candidate);
      }
      try {
        const { project, user: nextUser } = await switchWorkspace(projectId, { id: user.id, orgId: candidate.organizationId });
        setUser(nextUser);
        // A successful switch can return a newer role or project name.
        setProjects(list => list.map(row => row.id === project.id ? project : { ...row, current: false }));
        setActiveProject(project);
        return project;
      } catch (caught) {
        if (optimistic) {
          if (previousProject) setActiveProjectApi(previousProject);
          else useWorkspaceStore.getState().clearActiveProject();
          setActiveProject(previousProject);
        }
        // A successful HTTP response can already have rotated the server
        // session. Keep the UI closed until bootstrap confirms the new scope.
        if (caught instanceof ApiError && caught.code === "workspace_receipt_invalid") {
          setError(caught.message);
          setStatus("unavailable");
        }
        throw caught;
      }
    }),
    [activeProject, changeWorkspace, projects, user]
  );

  const signOut = useCallback(() => changeWorkspace(async () => {
    if (remoteSession()) maskWorkspace(true);
    try {
      await logout();
    } catch (caught) {
      // Only the native transport can report that its protected grant
      // is gone. A rejected or lost logout response still requires retry.
      if (!isSharedDesktop() || !(caught instanceof ApiError) || caught.status !== 401 ||
          !["shared_session_required", "shared_session_expired"].includes(caught.code)) throw caught;
      clearAuth();
    }
    maskWorkspace(false);
    setCreation(null);
    useWorkspaceStore.getState().clearActiveProject();
    useChatStore.getState().resetContinuity();
    setUser(null);
    setActiveProject(null);
    setProjects([]);
    setStatus("anonymous");
  }, true), [changeWorkspace, maskWorkspace]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      activeProject,
      projects,
      workspaceBusy,
      error,
      signIn,
      createAccount,
      joinWorkspace,
      createWorkspace,
      pendingCreation,
      recoverCreation,
      selectProject,
      signOut,
      refreshProject,
      refreshProjects
    }),
    [activeProject, createAccount, createWorkspace, error, joinWorkspace, pendingCreation, projects, recoverCreation, refreshProject, refreshProjects, selectProject, signIn, signOut, status, user, workspaceBusy]
  );

  if (logoutPending) return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--bg-page)] px-5 py-10 text-[var(--text-default)]">
      <section aria-labelledby="sign-out-title" className="w-full max-w-md rounded-3xl border border-[var(--desk-rule)] bg-[var(--bg-card)] p-6 sm:p-8">
        <h1 id="sign-out-title" className="text-2xl font-medium">Sign out of Orchestra</h1>
        {workspaceBusy || sessionCheck === "checking" ? (
          <p role="status" className="mt-4">{workspaceBusy ? "Signing out…" : "Checking your session…"}</p>
        ) : (
          <>
            <p role="alert" className="mt-4 leading-6">
              Sign-out was not confirmed. {sessionCheck === "active" ? "Your session is still active." :
                sessionCheck === "unknown" ? "We couldn’t check your session." : "Your session may still be active."}
              {" "}Retry before leaving this device.
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <button type="button" autoFocus className="min-h-[44px] rounded-xl bg-[var(--desk-action)] px-5 text-[var(--desk-on-action)]"
                onClick={() => void signOut().catch(() => { /* Keep the warning and retry action visible. */ })}>
                Retry sign-out
              </button>
              {isSharedDesktop() ? (
                <button type="button" className="min-h-[44px] px-4 text-sm underline" onClick={() => void window.orchestraShared?.close()}>
                  Return to local
                </button>
              ) : (
                <button type="button" className="min-h-[44px] px-4 text-sm underline" onClick={() => void bootstrap(true)}>
                  Check session
                </button>
              )}
            </div>
            {isSharedDesktop() && <p className="mt-3 text-sm leading-5">Returning to local leaves sign-out pending on this server.</p>}
          </>
        )}
      </section>
    </main>
  );
  // A fresh shared window has no tab storage. Let the encrypted registry
  // resolve any interrupted sign-out before mounting the login form.
  if (status === "loading" && isSharedDesktop()) return (
    <>
      <SharedServerBanner />
      <main className="flex min-h-[calc(100dvh-2.25rem)] items-center justify-center bg-[var(--bg-page)] p-6 text-[var(--text-default)]">
        <p role="status">Checking your shared session…</p>
      </main>
    </>
  );
  if (status === "unavailable" && credentialRecovery) {
    if (credentialRecovery.keychain && window.orchestra?.unlockKeychain) {
      return <KeychainAccess initial={credentialRecovery.keychain} onResume={resumeAfterUnlock} />;
    }
    return <CredentialRecoveryPage recovery={credentialRecovery.recovery} />;
  }
  return <AuthContext.Provider value={value}>{status === "unavailable" ? (
    <><SharedServerBanner/>
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-bg px-6 py-10" style={isSharedDesktop()?{minHeight:'calc(100dvh - 2.25rem)'}:undefined}>
      <p role="alert">{error || "Orchestra is temporarily unavailable. Your session has not been cleared."}</p>
      <button type="button" onClick={() => { setStatus("loading"); void bootstrap(); }}>Retry connection</button>
    </main></>
  ) : children}</AuthContext.Provider>;
}

// Older bridges and non-recoverable failures require a fresh app launch.
function CredentialRecoveryPage({ recovery }: { recovery: CredentialRecovery }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  const mac = recovery === "mac-keychain";
  return (
    <main className="flex min-h-screen items-center justify-center bg-bg px-5 py-10 text-[var(--text-default)]">
      <section aria-labelledby="credential-recovery" className="w-full max-w-xl rounded-3xl border border-[var(--desk-rule)] bg-[var(--bg-card)] p-6 sm:p-10">
        <p className="font-mono text-xs uppercase tracking-[0.14em] text-[var(--terracotta-text)]">Orchestra Desktop</p>
        <h1 id="credential-recovery" ref={title} tabIndex={-1} className="mt-4 text-2xl font-medium leading-tight sm:text-3xl">
          Orchestra needs access to protected credentials
        </h1>
        <p role="alert" className="mt-4 text-base leading-6">
          {mac ? "Orchestra couldn’t unlock its credentials in macOS Keychain." : "Orchestra couldn’t unlock its protected system credentials."}
          {" "}The local workspace hasn’t opened.
        </p>
        <ol className="my-6 list-decimal space-y-3 pl-5 text-sm leading-6">
          <li>Check for {mac ? "a Keychain" : "a system"} prompt. Respond only if you recognize the app and the request.</li>
          <li>Quit Orchestra{mac ? " from the Orchestra menu" : ""} and reopen it under the original {mac ? "Mac" : "Windows"} account.</li>
        </ol>
        <details className="border-t border-[var(--desk-rule)] pt-2">
          <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-[var(--terracotta-text)]">If the workspace stays locked</summary>
          <p className="text-sm leading-6">Keep the local profile and its credentials together. Ask your administrator to check device access. Keep passwords, keys and workspace files private.</p>
        </details>
      </section>
    </main>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
