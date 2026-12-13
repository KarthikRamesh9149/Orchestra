import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  BookOpen,
  Clock3,
  History,
  LayoutGrid,
  MessageCircle,
  MonitorSmartphone,
  Moon,
  Inbox,
  Workflow,
  Plus,
  Settings2,
  Sun,
  Trash2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { create } from "zustand";
import Avatar from "../ui/Avatar";
import orchestraMark from "../../../../desktop/assets/orchestra-logo.png";
import { useAuth } from "../../context/AuthContext";
import { useThemeStore, type ThemeMode } from "../../store/themeStore";
import { getAppearancePreference, updateAppearancePreference } from "../../lib/api/settings";
import { useToastStore } from "../ui/Toaster";
import { useChatStore } from "../../store/chatStore";
import { formatDistanceToNow } from "../../lib/dateUtils";
import { prefetchPrimaryRoute } from "../../lib/performance/prefetch";
import { deleteSocratesSession } from "../../lib/api/socrates";
import { ApiError } from "../../lib/api/client";
import { useAccessibleDialog } from "../../hooks/useAccessibleDialog";

// ─── Rail store ───────────────────────────────────────────────────────────────

type RailState = { isExpanded: boolean; setExpanded: (v: boolean) => void };
export const useRailStore = create<RailState>((set) => ({
  isExpanded: true,
  setExpanded: (isExpanded) => set({ isExpanded }),
}));

// ─── Dimensions ───────────────────────────────────────────────────────────────

export const COLLAPSED_WIDTH = 52;
export const EXPANDED_WIDTH = 222;

// ─── Nav items ────────────────────────────────────────────────────────────────

type NavItem = {
  key: string;
  Icon: LucideIcon;
  route: string;
  label: string;
  checkActive: (pathname: string) => boolean;
};

const NAV_ITEMS: NavItem[] = [
  {
    key: "truth-inbox",
    Icon: Inbox,
    route: "/truth-inbox",
    label: "Truth Inbox",
    checkActive: (p) => p === "/truth-inbox" || p.startsWith("/truth-inbox/"),
  },
  {
    key: "chat",
    Icon: MessageCircle,
    route: "/chat",
    label: "Socrates",
    checkActive: (p) => p === "/chat" || p.startsWith("/chat/"),
  },
  {
    key: "memory",
    Icon: BookOpen,
    route: "/memory",
    label: "Project Memory",
    checkActive: (p) =>
      p === "/memory" || p === "/memory/" || p.startsWith("/memory/"),
  },
  {
    key: "timeline", Icon: Clock3, route: "/timeline", label: "Decision log",
    checkActive: (p) => p === "/timeline" || p === "/timeline/",
  },
  {
    key: "dashboard",
    Icon: LayoutGrid,
    route: "/dashboard",
    label: "Dashboard",
    checkActive: (p) => p === "/dashboard" || p === "/dashboard/",
  },
  {
    key: "delivery",
    Icon: Workflow,
    route: "/delivery",
    label: "Delivery",
    checkActive: (p) => p === "/delivery" || p === "/delivery/",
  },
  {
    key: "settings",
    Icon: Settings2,
    route: "/settings",
    label: "Settings",
    checkActive: (p) => p === "/settings" || p === "/settings/",
  },
];

const SPRING = { type: "spring", stiffness: 300, damping: 30 } as const;
const INDICATOR_SPRING = { type: "spring", stiffness: 400, damping: 30 } as const;

// ─── NavRail ──────────────────────────────────────────────────────────────────

export function NavRail() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user, activeProject } = useAuth();
  const { isExpanded: expandedPreference, setExpanded } = useRailStore();
  const [wideScreen, setWideScreen] = useState(() => window.matchMedia("(min-width: 768px)").matches);
  const isExpanded = wideScreen && expandedPreference;
  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const update = () => setWideScreen(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const { mode: themeMode, setMode } = useThemeStore();
  const [themeBusy, setThemeBusy] = useState(false);
  const { add: showToast } = useToastStore();
  const personalScope = useChatStore(state => !!user && state.identityKey === `${user.id}:${user.orgId}` && state.projectId === activeProject?.id);
  const savedChats = useChatStore(state=>state.conversations);
  const conversations = personalScope ? savedChats : [];
  const activeChatId = useChatStore((state) => state.activeId);
  const setChatProject = useChatStore((state) => state.setProject);
  const setActiveId = useChatStore((state) => state.setActiveId);
  const removeConversation = useChatStore((state) => state.removeConversation);
  const prefersReducedMotion = useReducedMotion();
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const deleteTarget = conversations.find(row => row.id === deleteTargetId);
  const [showHistory, setShowHistory] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const isChat = pathname === "/chat" || pathname.startsWith("/chat/");
  const historyVisible = showHistory && !isExpanded && isChat && personalScope && conversations.length > 0;
  const historyDialogRef = useAccessibleDialog<HTMLDivElement>(() => setShowHistory(false), false, historyVisible);
  useLayoutEffect(() => {
    if (!historyVisible) setShowHistory(false);
    if (!deleteTarget) setDeleteTargetId(null);
  }, [historyVisible, deleteTarget]);

  useEffect(() => {
    if (isChat && window.matchMedia("(min-width: 768px)").matches) setExpanded(true);
  }, [isChat, setExpanded]);

  const ThemeIcon =
    themeMode === "dark" ? Sun : themeMode === "auto" ? MonitorSmartphone : Moon;
  const themeLabel =
    themeMode === "dark" ? "DARK" : themeMode === "auto" ? "AUTO" : "LIGHT";

  const displayName = user?.displayName ?? "Account";
  const chatDestination = personalScope && activeChatId ? `/chat/${activeChatId}` : "/chat";

  useLayoutEffect(() => {
    if (activeProject?.id) setChatProject(activeProject.id, activeProject.projectRole);
  }, [activeProject?.id, activeProject?.projectRole, setChatProject]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    void getAppearancePreference()
      .then((preference) => { if (active) setMode(preference.theme); })
      .catch((caught) => { if (active) showToast(caught instanceof Error ? caught.message : "Could not load appearance preference", "error"); });
    return () => { active = false; };
  }, [setMode, showToast, user]);

  const handleThemeCycle = async () => {
    if (themeBusy) return;
    const next: ThemeMode = themeMode === "light" ? "dark" : themeMode === "dark" ? "auto" : "light";
    setThemeBusy(true);
    try {
      const saved = await updateAppearancePreference(next);
      setMode(saved.theme);
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "Could not update appearance preference", "error");
    } finally {
      setThemeBusy(false);
    }
  };

  const handleNewChat = () => {
    setActiveId(null);
    navigate("/chat");
  };

  const closeDeleteDialog = () => {
    if (deleteBusy) return;
    setDeleteTargetId(null);
    setDeleteError(null);
  };
  const deleteDialogRef = useAccessibleDialog<HTMLDivElement>(closeDeleteDialog, deleteBusy, Boolean(deleteTarget));

  const confirmDeleteChat = async () => {
    if (!activeProject?.id || !deleteTarget || deleteBusy) return;
    const targetId = deleteTarget.id;
    const generation = useChatStore.getState().generation;
    const current = () => useChatStore.getState().projectId === activeProject.id &&
      useChatStore.getState().generation === generation;
    const wasCurrent = pathname === `/chat/${targetId}` || activeChatId === targetId;
    const finishLocalDelete = () => {
      removeConversation(activeProject.id, targetId);
      setDeleteTargetId(null);
      if (wasCurrent) navigate("/chat");
    };
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const result = await deleteSocratesSession(activeProject.id, targetId);
      if (!current()) return;
      if (!result.deleted || result.sessionId !== targetId) throw new Error("Socrates did not confirm that the chat was deleted.");
      finishLocalDelete();
      showToast("Chat deleted.", "success");
    } catch (caught) {
      // A prior request may have completed on the server even if its browser
      // response was interrupted. Treat an already-absent session as an
      // idempotent success so stale render-cache entries cannot become zombies.
      if (!current()) return;
      if (caught instanceof ApiError && caught.status === 404 && caught.code === "session_not_found") {
        finishLocalDelete();
        showToast("Chat deleted.", "success");
        return;
      }
      if (caught instanceof ApiError && [401,403,404].includes(caught.status)) {
        setDeleteTargetId(null);
        useChatStore.getState().revokeProjectAccess(activeProject.id);
        return;
      }
      setDeleteError(caught instanceof Error ? caught.message : "This chat could not be deleted.");
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <motion.nav
      aria-label="Primary navigation"
      className="orchestra-rail relative flex h-full flex-shrink-0 flex-col"
      animate={{ width: isExpanded ? EXPANDED_WIDTH : COLLAPSED_WIDTH }}
      transition={prefersReducedMotion ? { duration: 0 } : SPRING}
      style={{
        background: "var(--desk-rail)",
        borderRight: "1px solid var(--border-soft)",
      }}
    >
      {/* Keep the expand toggle outside the scroll area so its edge stays
          visible. At high zoom the whole rail can scroll to every control. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="desk-brand">
        <img src={orchestraMark} alt={isExpanded ? "" : "Orchestra"} width="36" height="36" />
        {isExpanded && <strong>Orchestra</strong>}
      </div>
      {isExpanded && activeProject && <div className="desk-project">
        <BookOpen size={17} aria-hidden="true" /><div><small>{activeProject.organizationName || user?.organization?.name || "Project"}</small>
        <b title={activeProject.name}>{activeProject.name}</b></div>
      </div>}

      {/* ── Nav items ── */}
      <div className="flex flex-col gap-px px-1.5 pt-2">
        {NAV_ITEMS.map((item, index) => {
          const active = item.checkActive(pathname);
          return (
            <div key={item.key} className="relative">
              {active && (
                <motion.span
                  layoutId="rail-active-bar"
                  transition={prefersReducedMotion ? { duration: 0 } : INDICATOR_SPRING}
                  className="pointer-events-none absolute left-0 top-1/2 h-6 w-[2px] -translate-y-1/2 rounded-r-full"
                  style={{ background: "var(--terracotta)" }}
                />
              )}
              <button
                type="button"
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                title={isExpanded ? undefined : item.label}
                onClick={() => navigate(item.key === "chat" ? chatDestination : item.route)}
                onPointerEnter={() => {
                  if (activeProject?.id) void prefetchPrimaryRoute(item.route, activeProject.id, activeProject.projectRole === "manager");
                }}
                onFocus={() => {
                  if (activeProject?.id) void prefetchPrimaryRoute(item.route, activeProject.id, activeProject.projectRole === "manager");
                }}
                className={[
                  "flex h-9 w-full items-center gap-3 rounded-lg transition-colors duration-150",
                  isExpanded ? "px-2.5" : "justify-center",
                  active
                    ? "bg-[var(--bg-hover)]"
                    : "hover:bg-[var(--bg-hover)]",
                ].join(" ")}
              >
                <item.Icon
                  size={18}
                  strokeWidth={1.6}
                  style={{
                    color: active ? "var(--text-default)" : "var(--text-muted)",
                    flexShrink: 0,
                  }}
                />
                <AnimatePresence initial={false}>
                  {isExpanded && <motion.span
                    initial={prefersReducedMotion ? false : { opacity: 0, x: -6 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -6 }}
                    transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.14, delay: 0.08 + index * 0.025 }}
                    className="min-w-0 overflow-hidden"
                  >
                  <span
                    className="whitespace-nowrap font-sans text-[13px]"
                    style={{
                      color: active ? "var(--text-default)" : "var(--text-muted)",
                      fontWeight: active ? 500 : 400,
                    }}
                  >
                    {item.label}
                  </span>
                  </motion.span>}
                </AnimatePresence>
              </button>
            </div>
          );
        })}
      </div>

      {/* Render cached titles only for the authenticated person and selected project. */}
      <AnimatePresence initial={false}>
        {(isChat || isExpanded) && (
          <motion.div
            initial={prefersReducedMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.15 }}
            className="flex flex-col overflow-hidden px-1.5 pt-1"
            style={{
              maxHeight: "max(140px, calc(100dvh - 280px))",
              minHeight: isExpanded && conversations.length ? 140 : undefined,
              flexShrink: isExpanded && conversations.length ? 1 : 0,
            }}
          >
            {isExpanded && <p className="desk-rail-sub">Your conversations</p>}
            {/* New chat button */}
            <button
              type="button"
              aria-label="New chat"
              onClick={handleNewChat}
              className={[
                "mb-1 flex h-7 w-full shrink-0 items-center rounded-md transition-colors hover:bg-[var(--bg-hover)]",
                isExpanded ? "gap-2 px-2" : "justify-center",
              ].join(" ")}
            >
              <Plus
                size={13}
                strokeWidth={1.8}
                style={{ color: "var(--text-muted)", flexShrink: 0 }}
              />
              <AnimatePresence initial={false}>
                {isExpanded && (
                  <motion.span
                    initial={prefersReducedMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="whitespace-nowrap font-sans text-[11px] text-[var(--text-muted)]"
                  >
                    New chat
                  </motion.span>
                )}
              </AnimatePresence>
            </button>

            {/* Conversation list */}
            {!isExpanded && conversations.length > 0 && <button type="button" title="Conversation history"
              aria-label="Conversation history" aria-haspopup="dialog" aria-expanded={historyVisible}
              className="grid min-h-9 w-full place-items-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              onClick={() => setShowHistory(true)}><History size={16} aria-hidden="true"/></button>}
            {isExpanded && <div className="flex-1 overflow-y-auto">
              {conversations.map((conv) => (
                <div key={conv.id} className="group relative">
                  <NavLink
                    to={`/chat/${conv.id}`}
                    aria-label={conv.title || "Untitled chat"}
                    onClick={() => setActiveId(conv.id)}
                    className={({ isActive }) =>
                      [
                        "block rounded-md transition-colors",
                        "px-2 py-1.5 pr-8",
                        isActive
                          ? "bg-[var(--bg-inset)]"
                          : "hover:bg-[var(--bg-hover)]",
                      ].join(" ")
                    }
                  >
                        <span className="block truncate font-sans text-[11px] text-[var(--text-default)]">
                          {conv.title}
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {formatDistanceToNow(conv.timestamp)}
                        </span>
                  </NavLink>
                    <button
                      type="button"
                      aria-label={`Delete chat ${conv.title}`}
                      title="Delete chat"
                      onClick={() => { setDeleteError(null); setDeleteTargetId(conv.id); }}
                      className="absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-hover)] hover:text-[#C84A4A] focus:opacity-100 group-hover:opacity-100"
                    >
                      <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                </div>
              ))}
            </div>}
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Spacer ── */}
      <div className="flex-1" />

      {/* ── Bottom controls ── */}
      <div
        className="flex flex-col gap-px px-1.5 pb-3 pt-2"
        style={{ borderTop: "1px solid var(--border-soft)" }}
      >
        {/* Theme toggle */}
        <button
          type="button"
          aria-label={`Theme: ${themeLabel}`}
          title={isExpanded ? undefined : `Theme: ${themeLabel}`}
          onClick={() => void handleThemeCycle()}
          disabled={themeBusy}
          className={[
            "flex h-9 w-full items-center gap-3 rounded-lg transition-colors hover:bg-[var(--bg-hover)]",
            isExpanded ? "px-2.5" : "justify-center",
          ].join(" ")}
        >
          <ThemeIcon
            size={18}
            strokeWidth={1.6}
            style={{ color: "var(--text-muted)", flexShrink: 0 }}
          />
          <AnimatePresence initial={false}>
            {isExpanded && (
              <motion.span
                initial={prefersReducedMotion ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="whitespace-nowrap font-sans text-[13px] text-[var(--text-default)]"
              >
                Theme{" "}
                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                  · {themeLabel}
                </span>
              </motion.span>
            )}
          </AnimatePresence>
        </button>

        {/* Avatar / profile */}
        <button
          type="button"
          aria-label="Profile"
          title={isExpanded ? undefined : displayName}
          onClick={() => navigate("/settings")}
          className={[
            "flex h-9 w-full items-center gap-3 rounded-lg transition-colors hover:bg-[var(--bg-hover)]",
            isExpanded ? "px-2.5" : "justify-center",
          ].join(" ")}
        >
          <div
            className="overflow-hidden rounded-full flex-shrink-0"
            style={{
              outline:
                pathname === "/settings"
                  ? "2px solid var(--terracotta)"
                  : "2px solid transparent",
              outlineOffset: 2,
            }}
          >
            <Avatar seed={displayName} size={22} name={displayName} />
          </div>
          <AnimatePresence initial={false}>
            {isExpanded && (
              <motion.p
                initial={prefersReducedMotion ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="min-w-0 truncate whitespace-nowrap font-sans text-[12px] font-medium text-[var(--text-default)]"
              >
                {displayName}
              </motion.p>
            )}
          </AnimatePresence>
        </button>
      </div>

      </div>

      {/* ── Expand/collapse toggle ── */}
      <button
        type="button"
        aria-label={isExpanded ? "Collapse navigation" : "Expand navigation"}
        hidden={!wideScreen}
        aria-expanded={isExpanded}
        onClick={() => setExpanded(!isExpanded)}
        className="absolute right-[-12px] top-[14px] z-[70] flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border-soft)] bg-[var(--bg-elevated)] text-[var(--text-muted)] shadow-[var(--shadow-elevated)] transition-colors hover:text-[var(--text-default)]"
        style={{ fontSize: 10, display: wideScreen ? undefined : "none" }}
      >
        {isExpanded ? "‹" : "›"}
      </button>

      {historyVisible && createPortal(
        <div className="fixed inset-0 z-[500] flex items-center justify-center bg-[#1A1714]/40 px-4" onClick={() => setShowHistory(false)}>
          <div ref={historyDialogRef} role="dialog" aria-modal="true" aria-labelledby="history-heading" tabIndex={-1}
            onClick={event => event.stopPropagation()}
            className="max-h-[80dvh] w-full max-w-md overflow-y-auto rounded-xl bg-[var(--bg-card)] p-5 text-[var(--text-default)] shadow-lg">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 id="history-heading" className="text-lg font-medium">Conversation history</h2>
              <button type="button" className="desk-secondary" data-dialog-initial-focus onClick={() => setShowHistory(false)}>Close</button>
            </div>
            {conversations.map(conv => <div key={conv.id} className="flex items-center gap-2 border-t border-[var(--desk-rule)]">
              <NavLink to={`/chat/${conv.id}`} className="min-w-0 flex-1 py-3 text-sm [overflow-wrap:anywhere] aria-[current=page]:font-semibold"
                onClick={() => {setActiveId(conv.id); setShowHistory(false);}}>
                {conv.title || "Untitled chat"}
              </NavLink>
              <button type="button" className="grid h-10 w-10 place-items-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                aria-label={`Delete chat ${conv.title || "Untitled chat"}`}
                onClick={() => {setShowHistory(false); setDeleteError(null); setDeleteTargetId(conv.id);}}>
                <Trash2 size={16} aria-hidden="true"/>
              </button>
            </div>)}
          </div>
        </div>, document.body)}

        {deleteTarget && createPortal(
          <div className="fixed inset-0 z-[500] flex items-center justify-center px-4">
            <div className="absolute inset-0 bg-[#1A1714]/40" onClick={closeDeleteDialog} />
            <motion.div
              ref={deleteDialogRef}
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="delete-chat-title"
              aria-describedby="delete-chat-description"
              tabIndex={-1}
              initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.97 }}
              className="relative z-10 max-h-[90dvh] w-full max-w-[400px] overflow-y-auto [overflow-wrap:anywhere] rounded-2xl bg-[var(--bg-card)] p-8 shadow-[0_24px_64px_rgba(0,0,0,0.12)]"
            >
              <h2 id="delete-chat-title" className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--terracotta-text)]">Delete chat</h2>
              <p id="delete-chat-description" className="mt-3 font-sans text-[14px] leading-relaxed text-[var(--text-default)]">
                Permanently delete <strong>{deleteTarget.title}</strong> and its messages? This cannot be undone.
              </p>
              {deleteError ? <p role="alert" className="mt-3 font-sans text-[12px] text-[#C84A4A]">{deleteError}</p> : null}
              <div className="mt-6 flex items-center justify-end gap-3">
                <button data-dialog-initial-focus type="button" disabled={deleteBusy} onClick={closeDeleteDialog} className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--text-muted)] hover:text-[var(--text-default)] disabled:opacity-50">Cancel</button>
                <button type="button" disabled={deleteBusy} onClick={() => void confirmDeleteChat()} className="rounded-full bg-[#C84A4A] px-5 py-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-white hover:opacity-90 disabled:opacity-60">
                  {deleteBusy ? "Deleting…" : "Delete"}
                </button>
              </div>
            </motion.div>
          </div>
        , document.body)}
    </motion.nav>
  );
}
