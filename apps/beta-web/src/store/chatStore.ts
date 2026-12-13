import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";
import {isDesktop} from '../lib/desktop';
import type { SocratesQuestionSource } from "../lib/api/socrates";

export type ArtifactType = "diagram" | "summary" | "api_map" | "ownership" | "timeline_view";
export type DiagramId = "auth-flow" | "system-arch";

export interface Artifact {
  id: string;
  type: ArtifactType;
  title: string;
  diagramId?: DiagramId;
  summaryContent?: { heading: string; body?: string; items?: string[] }[];
  apiContent?: string;
  payload?: Record<string, unknown>;
  contentMd?: string;
  sourceRefs?: Array<{ sourceType: string; refId: string; label: string }>;
  generatedAt?: string;
}

export interface Citation {
  id?: string;
  evidenceNumber?: number;
  label: string;
  excerpt: string;
  refId: string;
  sourceType: string;
  confidence?: number;
  openTargetId?: string | null;
}

export interface OpenTarget {
  id?: string;
  sourceType?: string;
  targetType: string;
  targetRef: Record<string, unknown>;
}

export interface SourceState {
  state: "ready" | "empty" | "not_connected" | "unavailable";
  count: number;
  message?: string;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  artifact?: Artifact;
  citations?: Citation[];
  openTargets?: OpenTarget[];
  confidence?: "high" | "medium" | "low";
  limitations?: string[];
  sourceStates?: Record<string, SourceState>;
  modelMetadata?: { provider?: string; model?: string | null; degraded?: boolean };
  suggestions?: string[];
  feedback?: {
    id?: string;
    reason: "helpful" | "incorrect" | "outdated" | "missing_evidence" | "wrong_source" | "wrong_current_truth";
    correctionText?: string | null;
    needsHumanReview: boolean;
    updatedAt?: string;
  };
  isError?: boolean;
  isStreaming?: boolean;
  withheld?: boolean;
  originalQuestion?: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  preview: string;
  timestamp: string;
  messageCount: number;
  hasArtifacts: boolean;
  messages: Message[];
}

// This store is a render cache for server-owned Socrates sessions. It is
// deliberately reset when the active project changes.
export const INITIAL_CONVERSATIONS: Conversation[] = [];
export const CHAT_MESSAGE_LIMIT = 8_000;

// A handoff is a suggestion for the new-chat composer. Never append to an
// existing thread or save the suggestion as if the user had typed it.
export function suggestQuestion(projectId: string | undefined, text: string, sourceScope: "All" | "Docs", questionSource?: SocratesQuestionSource) {
  const state = useChatStore.getState();
  if (!projectId || state.projectId !== projectId) return "Reopen this workspace before asking a question.";
  if (state.accessError) return "Open Socrates and retry history before asking a question.";
  const draft = state.drafts[chatDraftKey(projectId, null)];
  if ((draft ? draft.length + 2 : 0) + text.length > CHAT_MESSAGE_LIMIT) {
    return "There isn’t room for this question. Shorten it or edit your draft in Socrates first.";
  }
  useChatStore.setState({
    activeId: null, lastActiveByProject: {...state.lastActiveByProject, [projectId]: null},
    sourceScope, sourceQuestion: {projectId, text, questionSource},
  });
  return null;
}

interface ChatState {
  // Source-derived questions stay ephemeral through edits and failed sends.
  sourceQuestion: {projectId: string; text: string; questionSource?: SocratesQuestionSource} | null;
  accessError: string | null;
  sourceScope: "All" | "Slack" | "GitHub" | "Docs";
  setSourceScope: (scope: ChatState["sourceScope"]) => void;
  identityKey: string | null;
  generation: number;
  bindIdentity: (identityKey: string) => void;
  projectId: string | null;
  conversations: Conversation[];
  activeId: string | null;
  drafts: Record<string, string>;
  lastActiveByProject: Record<string, string | null>;
  projectRole: string | null;
  setProject: (projectId: string, projectRole?: string) => void;
  revokeProjectAccess: (projectId: string, message?: string) => void;
  invalidateSources: (projectId: string) => void;
  setActiveId: (id: string | null) => void;
  setDraft: (projectId: string, conversationId: string | null, value: string) => void;
  clearDraft: (projectId: string, conversationId: string | null) => void;
  resetContinuity: () => void;
  upsertConversation: (conv: Conversation) => void;
  setConversations: (conversations: Conversation[]) => void;
  updateConversation: (id: string, updater: (c: Conversation) => Conversation) => void;
  removeConversation: (projectId: string, id: string) => void;
}

export function chatDraftKey(projectId: string, conversationId: string | null | undefined) {
  return `${projectId}:${conversationId || "new"}`;
}

type PersistedChat = Pick<ChatState, "identityKey" | "projectId" | "activeId" | "drafts" | "lastActiveByProject">;
const DRAFT_STORAGE_KEY = "orchestra_chat_drafts_v1";
// Only navigation IDs and user-authored drafts survive a restart. A prior
// successful read grants no permission to redisplay a transcript or its title.
const continuityMedium=()=>isDesktop()?localStorage:sessionStorage;
let previousPersisted: PersistedChat | null = null;
let pendingDrafts: { identityKey: string | null; drafts: Record<string, string> } | null = null;
let draftTimer: ReturnType<typeof setTimeout> | undefined;

function flushDrafts() {
  clearTimeout(draftTimer);
  draftTimer = undefined;
  if (!pendingDrafts) return;
  try { continuityMedium().setItem(DRAFT_STORAGE_KEY, JSON.stringify(pendingDrafts)); } catch { /* Memory remains usable when storage is denied/full. */ }
  pendingDrafts = null;
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushDrafts);
  window.addEventListener("blur", flushDrafts);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushDrafts(); });
}

// Keep navigation and draft checkpoints independent of message rendering.
const continuityStorage: PersistStorage<PersistedChat> = {
  getItem(name) {
    try {
      const raw = continuityMedium().getItem(name);
      if (!raw) return null;
      const saved = JSON.parse(raw) as StorageValue<PersistedChat>;
      // Immediately strip the previous release's message/attachment cache,
      // including on an offline restart. Never merge arbitrary saved fields.
      const { identityKey, projectId, activeId, lastActiveByProject } = saved.state;
      const state = { identityKey, projectId, activeId, lastActiveByProject: lastActiveByProject ?? {}, drafts: {} };
      if ("conversations" in saved.state) {
        continuityMedium().removeItem(name);
        try { continuityMedium().setItem(name, JSON.stringify({ version: saved.version, state })); } catch { /* storage unavailable */ }
      }
      const draftRaw = continuityMedium().getItem(DRAFT_STORAGE_KEY);
      const draft = draftRaw ? JSON.parse(draftRaw) : null;
      if (draft && draft.identityKey === identityKey) state.drafts = draft.drafts ?? {};
      previousPersisted = null;
      return { version: saved.version, state };
    } catch { return null; }
  },
  setItem(name, value) {
    const state = value.state;
    const prior = previousPersisted;
    const identityChanged = prior?.identityKey !== state.identityKey;
    if (identityChanged) {
      clearTimeout(draftTimer);
      pendingDrafts = null;
      try { continuityMedium().removeItem(name); continuityMedium().removeItem(DRAFT_STORAGE_KEY); } catch { /* denied storage */ }
    }
    if (!prior || identityChanged || prior.projectId !== state.projectId || prior.activeId !== state.activeId || prior.lastActiveByProject !== state.lastActiveByProject) {
      const lastActiveByProject = Object.fromEntries(Object.entries(state.lastActiveByProject).slice(-100));
      try { continuityMedium().setItem(name, JSON.stringify({ ...value, state: { ...state, drafts: {}, lastActiveByProject } })); }
      catch { /* The server can recover the authorized history. */ }
    }
    if (!prior || identityChanged || prior.drafts !== state.drafts) {
      const drafts: Record<string, string> = {};
      let bytes = 0;
      for (const [key, text] of Object.entries(state.drafts).reverse()) {
        if (bytes + key.length + text.length > 64_000) continue;
        const size = new TextEncoder().encode(key + text).byteLength;
        if (bytes + size > 64_000) continue;
        drafts[key] = text;
        bytes += size;
      }
      pendingDrafts = { identityKey: state.identityKey, drafts };
      clearTimeout(draftTimer);
      // Deletions and identity resets flush immediately so a reload never
      // resurrects a submitted draft or a previous user's text.
      if (identityChanged || Object.keys(state.drafts).length < Object.keys(prior?.drafts ?? {}).length) {
        // A failed replacement write must not leave withdrawn text on disk.
        try { continuityMedium().removeItem(DRAFT_STORAGE_KEY); } catch { /* storage denied */ }
        flushDrafts();
      } else draftTimer = setTimeout(flushDrafts, 250);
    }
    previousPersisted = state;
  },
  removeItem(name) {
    clearTimeout(draftTimer);
    pendingDrafts = null;
    previousPersisted = null;
    try { continuityMedium().removeItem(name); continuityMedium().removeItem(DRAFT_STORAGE_KEY); } catch { /* denied storage */ }
  }
};

export const useChatStore = create<ChatState>()(
  persist(
    (set) => ({
      sourceQuestion: null,
      accessError: null,
      sourceScope: "All",
      setSourceScope: (sourceScope) => set({ sourceScope }),
      identityKey: null,
      generation: 0,
      bindIdentity: (identityKey) => set((state) => state.identityKey === identityKey ? state : ({
        identityKey, generation: state.generation + 1, projectId: null, projectRole: null, sourceScope: "All", sourceQuestion: null, accessError: null, conversations: [], activeId: null, drafts: {}, lastActiveByProject: {},
      })),
      projectId: null,
      projectRole: null,
      conversations: INITIAL_CONVERSATIONS,
      activeId: null,
      drafts: {},
      lastActiveByProject: {},

      setProject: (projectId, projectRole) => set((state) => {
        if (state.projectId !== projectId) {
          return {
            projectId, projectRole: projectRole ?? null, sourceScope: "All", accessError: null,
            sourceQuestion: null, conversations: [], activeId: state.lastActiveByProject[projectId] ?? null,
          };
        }
        if (state.projectRole === projectRole || !projectRole) return state;
        if (!state.projectRole) return { projectRole };
        // A role change invalidates in-flight reads and answers even when
        // the user stays on the same project, including outside chat.
        return { projectRole, generation: state.generation + 1, conversations: [], sourceQuestion: null };
      }),

      revokeProjectAccess: (projectId, message) => set((state) => state.projectId !== projectId ? state : ({
        accessError: message || "Chat access has changed. Retry history to check your access.",
        generation: state.generation + 1, sourceScope: "All", sourceQuestion: null,
        conversations: [], activeId: null,
        drafts: Object.fromEntries(Object.entries(state.drafts).filter(([key]) => !key.startsWith(projectId + ":"))),
        lastActiveByProject: { ...state.lastActiveByProject, [projectId]: null },
      })),

      // Withdrawing one source invalidates rendered answers and active streams.
      // The project is still available and independent personal drafts survive.
      invalidateSources: (projectId) => set((state) => state.projectId !== projectId ? state : ({
        accessError: "A source changed or is no longer available. Retry history to check the conversation.",
        generation: state.generation + 1, sourceQuestion: null, conversations: [],
      })),

      setActiveId: (id) => set((state) => ({
        activeId: id,
        lastActiveByProject: state.projectId
          ? { ...state.lastActiveByProject, [state.projectId]: id }
          : state.lastActiveByProject,
      })),

      setDraft: (projectId, conversationId, value) => set((state) => {
        const key = chatDraftKey(projectId, conversationId);
        // The limit applies to sending. Keep pasted text intact so it can be edited.
        if (state.drafts[key] === value || (state.projectId === projectId && state.accessError)) return state;
        const drafts = { ...state.drafts };
        delete drafts[key];
        drafts[key] = value;
        return { drafts };
      }),

      clearDraft: (projectId, conversationId) => set((state) => {
        const key = chatDraftKey(projectId, conversationId);
        if (!(key in state.drafts)) return state;
        const drafts = { ...state.drafts };
        delete drafts[key];
        return { drafts };
      }),

      resetContinuity: () => set((state) => ({
        identityKey: null,
        accessError: null,
        sourceQuestion: null,
        sourceScope: "All",
        generation: state.generation + 1,
        projectId: null,
        projectRole: null,
        conversations: [],
        activeId: null,
        drafts: {},
        lastActiveByProject: {},
      })),

      upsertConversation: (conv) => set((state) => ({
        conversations: [conv, ...state.conversations.filter((item) => item.id !== conv.id)]
      })),

      setConversations: (conversations) => set((state) => ({
        conversations: [
          ...state.conversations.filter((existing) =>
            !conversations.some((conversation) => conversation.id === existing.id) &&
            existing.messages.length > 0 &&
            (existing.id === state.activeId || existing.messages.some((message) => message.isStreaming) || Date.now() - Date.parse(existing.timestamp) < 120_000)
          ),
          ...conversations.map((conversation) => {
            const existing = state.conversations.find((item) => item.id === conversation.id);
            // The detail response can be newer and more restrictive than a
            // concurrently loaded list. Never reintroduce its withdrawn preview.
            if (existing?.messages.some(message => message.withheld)) return existing;
            return existing?.messages.length ? { ...conversation, messages: existing.messages } : conversation;
          }),
        ]
      })),

      updateConversation: (id, updater) =>
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === id ? updater(c) : c)),
        })),

      removeConversation: (projectId, id) => set((state) => {
        const drafts = { ...state.drafts };
        delete drafts[chatDraftKey(projectId, id)];
        const lastActiveByProject = state.lastActiveByProject[projectId] === id
          ? { ...state.lastActiveByProject, [projectId]: null }
          : state.lastActiveByProject;
        return {
          conversations: state.conversations.filter((conversation) => conversation.id !== id),
          activeId: state.activeId === id ? null : state.activeId,
          drafts,
          lastActiveByProject,
        };
      }),
    }),
    {
      name: "orchestra_chat_continuity_v1",
      merge: (persisted, current) => ({ ...current, ...(persisted as PersistedChat), conversations: [] }),
      storage: continuityStorage,
      partialize: (state) => ({
        identityKey: state.identityKey,
        projectId: state.projectId,
        activeId: state.activeId,
        drafts: state.drafts,
        lastActiveByProject: state.lastActiveByProject,
      }),
    }
  )
);

let _msgCounter = 0;
export function makeMessageId() {
  _msgCounter += 1;
  return `msg-${_msgCounter}-${Date.now()}`;
}
