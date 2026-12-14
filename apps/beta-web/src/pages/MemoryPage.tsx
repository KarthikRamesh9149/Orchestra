import { AnimatePresence, motion } from "framer-motion";
import { useMotionPreference } from "../hooks/useMotionPreference";
import { suggestQuestion } from "../store/chatStore";
import {copyText} from '../lib/clipboard';
import {useToastStore} from '../components/ui/Toaster';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Hash,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  UploadCloud,
  X,
} from "lucide-react";
import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SiSlack } from "react-icons/si";
import { GitBranch, List, Plus } from "lucide-react";
import { LiveDocSection } from "../components/memory/LiveDocSection";
import { MemoryBranches, type MemorySourceState } from "../components/memory/MemoryBranches";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import Avatar from "../components/ui/Avatar";
import { OperationalStateNotice } from "../components/ui/OperationalStateNotice";
import { SavedResearchSection } from "../components/memory/SavedResearchSection";
import { useAuth } from "../context/AuthContext";
import { useAccessibleDialog } from "../hooks/useAccessibleDialog";
import { operationalError } from "../lib/api/operationalState";
import { ApiError, clearApiReadCache } from "../lib/api/client";
import { createDocumentUploadOperationId, reconcileDocumentUpload } from "../lib/api";
import { DesktopDocumentUnavailableError, isDesktop, isSharedDesktop, saveDesktopDocument } from '../lib/desktop';
import {
  archiveDocument,
  connectSlack,
  getCommunicationReadiness,
  getCommunicationThreads,
  getDocumentPage,
  getDocumentStatus,
  retryDocumentProcessing,
  getDocFileBlob,
  loadOperationalState,
  listCommunicationConnectors,
  uploadDoc,
  type CommunicationConnector,
  type CommunicationConnectorReadiness,
  type CommunicationThreadSummary,
  type OperationalState,
} from "../lib/api/memory";
import type { Doc } from "../lib/types";
import { safeExternalUrl } from "../lib/socratesPresentation";

// ─── Types ────────────────────────────────────────────────────────────────────

type MemoryTab = "all" | "source-docs" | "communications";

const isEvidenceConnector = (connector: CommunicationConnector) => !(
  connector.provider === "gmail" && connector.readiness?.deferredFeatures?.includes("gmail_mailbox_sync_disabled_for_invitation_sender")
);

// ─── Toast ────────────────────────────────────────────────────────────────────

function Toast({ message, visible, type = "teal", onClose }: { message: string; visible: boolean; type?: "teal" | "terracotta"; onClose: () => void }) {
  const reduceMotion = useMotionPreference();
  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          role={type === "terracotta" ? "alert" : "status"}
          aria-live={type === "terracotta" ? "assertive" : "polite"}
          initial={reduceMotion ? false : { opacity: 0, y: -12 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduceMotion ? undefined : { opacity: 0, y: -12 }}
          className="fixed right-6 top-6 z-[600] flex items-center gap-2 rounded-xl px-4 py-3 shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
          style={{ background: type === "teal" ? "var(--tint-teal)" : "var(--tint-red)", color: type === "teal" ? "var(--teal-text)" : "var(--red-text)" }}
        >
          {type === "teal" ? <Check size={13} strokeWidth={2} /> : <X size={13} strokeWidth={2} />}
          <span className="font-sans text-[13px] font-medium">{message}</span>
          <button type="button" aria-label="Dismiss notification" onClick={onClose}><X size={14} /></button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function useToast() {
  const [state, setState] = useState({ visible: false, message: "", type: "teal" as "teal" | "terracotta" });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const show = (message: string, type: "teal" | "terracotta" = "teal") => {
    if (timer.current) clearTimeout(timer.current);
    setState({ visible: true, message, type });
    if (type !== "terracotta") timer.current = setTimeout(() => setState((s) => ({ ...s, visible: false })), 6000);
  };
  return { toastState: state, showToast: show, dismissToast: () => setState((s) => ({ ...s, visible: false })) };
}

// ─── Drop Zone ────────────────────────────────────────────────────────────────

type UploadState = "idle" | "selected" | "uploading" | "success";

function deniedRead(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const { status, code } = error as { status?: number; code?: string };
  return [401, 403, 404, 410].includes(status ?? 0) || code === "source_access_changed";
}

function projectDenied(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const { status, code } = error as { status?: number; code?: string };
  return status === 401 || (deniedRead(error) && /^(project_|workspace_|membership_|session_)/.test(code ?? ""));
}

function DropZone({
  onUploaded,
  onReadDenied,
  focusPicker,
  retryAdvice,
  showToast,
}: {
  onUploaded: (doc: Doc, follow: boolean) => void;
  retryAdvice: string;
  onReadDenied: (error: unknown, id?: string) => void;
  focusPicker: boolean;
  showToast: (msg: string, type?: "teal" | "terracotta") => void;
}) {
  const { activeProject } = useAuth();
  const reduceMotion = useMotionPreference();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadState, setUploadState] = useState<UploadState>("idle");
  const [uploadProgress, setUploadProgress] = useState<{ percent: number | null; phase: "uploading" | "processing" } | null>(null);
  const [needsReconciliation, setNeedsReconciliation] = useState(false);
  const stopUploadRef = useRef<HTMLButtonElement>(null);
  const startUploadRef = useRef<HTMLButtonElement>(null);
  const returnToUpload = useRef(false);
  const ownsFocus = () => document.activeElement === stopUploadRef.current ||
    document.activeElement === startUploadRef.current;
  const uploadControllerRef = useRef<AbortController | null>(null);
  const uploadOperationRef = useRef<{ projectId: string; operationId: string } | null>(null);
  const activeProjectIdRef = useRef(activeProject?.id ?? null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  // Upload disappears when the transfer starts. Keep its replacement in reach
  // without stealing focus on every progress event.
  useLayoutEffect(() => {
    const target = uploadState === "uploading" ? stopUploadRef.current :
      uploadState === "selected" && returnToUpload.current ? startUploadRef.current : null;
    returnToUpload.current = false;
    if (!target || document.activeElement !== document.body) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [uploadState]);

  const setOperation = (value: { projectId: string; operationId: string } | null) => {
    uploadOperationRef.current = value;
  };

  useEffect(() => {
    // Strict Mode intentionally performs setup → cleanup → setup in development.
    // Reset this flag on each setup so the surviving mount can accept results.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadControllerRef.current?.abort();
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const currentProjectId = activeProject?.id ?? null;
    if (activeProjectIdRef.current === currentProjectId) return;
    activeProjectIdRef.current = currentProjectId;
    uploadControllerRef.current?.abort();
    const operation = uploadOperationRef.current;
    if (operation && operation.projectId !== currentProjectId) {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      setSelectedFile(null);
      setOperation(null);
      setNeedsReconciliation(false);
      setUploadProgress(null);
      setUploadState("idle");
    }
  }, [activeProject?.id]);

  const handleFile = (file: File) => {
    if (uploadState === "uploading") {
      showToast("Wait for the current upload to finish or stop it before choosing another file.", "terracotta");
      return;
    }
    const ok = file.name.toLowerCase().endsWith(".pdf") || file.name.toLowerCase().endsWith(".docx");
    if (!ok) { showToast("Only PDF or DOCX files are supported.", "terracotta"); return; }
    if (file.size > 25 * 1024 * 1024) { showToast("File must be under 25 MB.", "terracotta"); return; }
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    setSelectedFile(file);
    if (activeProject?.id) setOperation({ projectId: activeProject.id, operationId: createDocumentUploadOperationId() });
    else setOperation(null);
    setNeedsReconciliation(false);
    setUploadState("selected");
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  };

  const resetSoon = () => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = setTimeout(() => {
      setUploadState("idle");
      setSelectedFile(null);
      setOperation(null);
      setNeedsReconciliation(false);
    }, 900);
  };

  const handleUpload = async () => {
    if (!selectedFile || uploadState === "uploading") return;
    const projectId = activeProject?.id;
    if (!projectId) {
      showToast("Select a workspace before uploading.", "terracotta");
      return;
    }
    let operation = uploadOperationRef.current;
    if (!operation || operation.projectId !== projectId) {
      operation = { projectId, operationId: createDocumentUploadOperationId() };
      setOperation(operation);
    }
    setUploadState("uploading");
    setUploadProgress({ percent: 0, phase: "uploading" });
    const controller = new AbortController();
    uploadControllerRef.current = controller;

    try {
      if (needsReconciliation) {
        const stillHere = () => mountedRef.current && activeProjectIdRef.current === projectId && uploadControllerRef.current === controller;
        let receipt;
        try {
          receipt = await reconcileDocumentUpload(projectId, operation.operationId, controller.signal);
          if (!receipt || typeof receipt.documentId !== "string" || !receipt.documentId.trim()) {
            throw new Error("The upload receipt could not be verified. Check the upload again.");
          }
        } catch (error) {
          if (!stillHere()) return;
          if (controller.signal.aborted) throw controller.signal.reason;
          // Only a missing operation can authorize a second POST. A missing
          // document on the subsequent exact lookup is a different outcome.
          if (!(error instanceof ApiError && error.status === 404 && error.code === "upload_operation_not_found")) {
            if (deniedRead(error)) { onReadDenied(error); return; }
            throw error;
          }
          setNeedsReconciliation(false);
        }
        if (!stillHere()) return;
        if (controller.signal.aborted) throw controller.signal.reason;
        if (receipt) {
          clearApiReadCache();
          const id = receipt.documentId;
          let completed: Doc;
          try {
            completed = await getDocumentStatus(projectId, id, controller.signal);
          } catch (error) {
            if (!stillHere()) return;
            if (controller.signal.aborted) throw controller.signal.reason;
            if (!deniedRead(error)) throw error;
            onReadDenied(error, id);
            setOperation(null);
            setSelectedFile(null);
            setUploadState("idle");
            return;
          }
          if (!stillHere()) return;
          if (controller.signal.aborted) throw controller.signal.reason;
          if (completed.id !== id) throw new Error("The document could not be verified. Check the upload again.");
          setUploadState("success");
          onUploaded(completed, ownsFocus());
          if (completed.status === "failed") showToast(`The file was received but processing failed. ${retryAdvice}`, "terracotta");
          else showToast(completed.status === "processing" ? "Document uploaded — processing…" : "Document upload confirmed.");
          resetSoon();
          return;
        }
      }
      const newDoc = await uploadDoc(projectId, selectedFile, {
        signal: controller.signal,
        operationId: operation.operationId,
        onProgress: ({ percent, phase }) => setUploadProgress({ percent, phase })
      });
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      if (controller.signal.aborted) throw controller.signal.reason;
      setUploadState("success");
      onUploaded(newDoc, ownsFocus());
      if (newDoc.status === "failed") showToast(`Processing failed. ${retryAdvice}`, "terracotta");
      else if (newDoc.status === "processing") showToast("Document uploaded — processing…");
      resetSoon();
    } catch (err) {
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      if (projectDenied(err)) { onReadDenied(err); return; }
      returnToUpload.current = ownsFocus();
      setUploadState("selected");
      const code = err && typeof err === "object" && "code" in err ? (err as { code?: string }).code : undefined;
      setNeedsReconciliation(true);
      showToast(code === "cancelled" || controller.signal.aborted ? "Upload stopped. We will check its status before another upload." : err instanceof Error ? err.message : "Upload failed.", "terracotta");
    } finally {
      if (uploadControllerRef.current === controller) uploadControllerRef.current = null;
    }
  };

  const formatBytes = (b: number) => b < 1024 * 1024 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;

  return (
    <div>
      {/* Drop zone */}
      <div
        onDragOver={(e) => { e.preventDefault(); if (uploadState !== "uploading") setIsDragging(true); }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className="relative flex min-h-[148px] flex-col items-center justify-center overflow-hidden rounded-xl border-2 border-dashed transition-colors duration-150"
        style={{
          borderColor: isDragging ? "#C84A1F" : uploadState === "success" ? "#2A9D8F" : "var(--border-stronger)",
          background: isDragging ? "var(--tint-terracotta)" : uploadState === "success" ? "rgba(42,157,143,0.04)" : "var(--bg-inset)",
        }}
      >
        {uploadState === "uploading" ? (
          <div className="flex w-full min-w-0 flex-col items-center gap-3 px-3 py-3 sm:px-8">
            <RefreshCw size={24} strokeWidth={1.7} className="motion-safe:animate-spin text-[var(--terracotta-text)]" />
            <p className="max-w-full font-sans text-[13px] font-medium text-[var(--text-default)] [overflow-wrap:anywhere]">Uploading {selectedFile?.name}</p>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-soft)]">
              <motion.div
                className="h-full rounded-full bg-[#C84A1F]"
                animate={{ width: uploadProgress?.percent === null || uploadProgress?.percent === undefined ? "100%" : `${uploadProgress.percent}%` }}
                transition={{ ease: "linear", duration: reduceMotion ? 0 : 0.1 }}
              />
            </div>
            <div className="flex w-full flex-wrap items-center justify-center gap-x-3 gap-y-1">
              <p role="status" className="font-mono text-[10px] text-[var(--text-muted)]">
                {uploadProgress?.phase === "processing" ? "Upload complete — waiting for processing confirmation…" : `${uploadProgress?.percent ?? 0}% uploaded`}
              </p>
              <button ref={stopUploadRef} type="button" onClick={() => uploadControllerRef.current?.abort()} className="min-h-7 shrink-0 font-mono text-[11px] uppercase tracking-[0.1em] text-[var(--terracotta-text)] hover:underline">
                Stop upload
              </button>
            </div>
            <p className="font-mono text-[9px] text-[var(--text-faint)]">Stopping this browser request may not undo an upload already received by the server.</p>
          </div>
        ) : uploadState === "selected" && selectedFile ? (
          <div className="flex w-full items-center gap-4 px-6">
            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg bg-[rgba(200,74,31,0.08)]">
              <FileText size={20} strokeWidth={1.7} className="text-[var(--terracotta-text)]" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate font-sans text-[14px] font-medium text-[var(--text-default)]">{selectedFile.name}</p>
              <p className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                {formatBytes(selectedFile.size)} · {selectedFile.name.toLowerCase().endsWith(".pdf") ? "PDF" : "DOCX"}
              </p>
            </div>
            <button type="button" onClick={() => { setSelectedFile(null); setOperation(null); setNeedsReconciliation(false); setUploadState("idle"); }} className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)] hover:text-[var(--red-text)]">
              Remove ✕
            </button>
          </div>
        ) : uploadState === "success" ? (
          <div className="flex flex-col items-center gap-2">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[rgba(42,157,143,0.12)]">
              <Check size={20} strokeWidth={2} className="text-[var(--teal-text)]" />
            </div>
            <p className="font-sans text-[13px] font-medium text-[var(--teal-text)]">Upload complete</p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2">
            <UploadCloud size={28} strokeWidth={1.4} style={{ color: isDragging ? "var(--terracotta-text)" : "var(--text-muted)" }} />
            <p className="font-sans text-[13px] font-medium" style={{ color: isDragging ? "var(--terracotta-text)" : "var(--text-default)" }}>
              Drag and drop your PDF or DOCX here
            </p>
            <p className="font-sans text-[11px] text-[var(--text-muted)]">or</p>
            <button
              type="button"
              autoFocus={focusPicker}
              onClick={() => fileInputRef.current?.click()}
              className="desk-primary min-h-10"
            >
              Choose File
            </button>
          </div>
        )}
        <input ref={fileInputRef} type="file" accept=".pdf,.docx" disabled={uploadState === "uploading"} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = ""; }} />
      </div>
      <p className="mt-2 text-center font-mono text-[10px] text-[var(--text-faint)]">Max 25 MB · PDF or DOCX only</p>

      {/* Upload button row */}
      {uploadState === "selected" && (
        <motion.div
          initial={reduceMotion ? false : { opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          className="mt-4 flex items-center justify-between overflow-hidden"
        >
          <p className="mr-4 text-xs text-[var(--text-muted)]">This file becomes evidence in this project. Approval is a separate step.</p>
          <button
            ref={startUploadRef}
            type="button"
            onClick={() => { void handleUpload(); }}
            className="rounded-full bg-[#A83D1C] px-6 py-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-white transition-opacity hover:opacity-90"
          >
            Upload
          </button>
        </motion.div>
      )}
    </div>
  );
}

// ─── Doc Context Menu ─────────────────────────────────────────────────────────

// A processing hint only requests a fresh status check. The server still
// decides whether the document is readable in the selected workspace.
function useOpenDocument(doc: Doc) {
  const navigate = useNavigate();
  return () => navigate(`/memory/docs/${doc.id}/view`, {
    state: { checkProcessing: doc.status === "processing" || doc.status === "failed" },
  });
}

function DocMenu({ doc, onRemove, onDownload, onRetry }: { doc: Doc; onRemove: () => void; onDownload: () => void; onRetry?: () => void }) {
  const [open, setOpen] = useState(false);
  const openDocument = useOpenDocument(doc);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);

  const closeActions = (group = actionsRef.current) => {
    // A delayed clipboard result must not close a reopened menu or undo Tab.
    if (!group || group !== actionsRef.current) return;
    if (group.contains(document.activeElement)) triggerRef.current?.focus();
    setOpen(false);
  };
  const copyId = async () => {
    const group = actionsRef.current;
    try {
      await copyText(doc.id);
      closeActions(group);
    } catch {
      useToastStore.getState().add("Document ID could not be copied.", "error");
    }
  };

  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);

  return (
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()} onKeyDown={(event) => { if (event.key === "Escape") { setOpen(false); triggerRef.current?.focus(); } }}>
      <button ref={triggerRef} data-document-trigger={doc.id} type="button" aria-label={`Open actions for ${doc.name}`} aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-inset)] hover:text-[var(--text-default)]">
        <MoreHorizontal size={16} strokeWidth={1.8} />
      </button>
      {open && (
        <div ref={actionsRef} role="group" aria-label={`Actions for ${doc.name}`}
          className="absolute right-0 top-full z-50 mt-1 min-w-[160px] overflow-hidden rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] shadow-[0_8px_24px_rgba(0,0,0,0.08)]">
          {[
            { label: "Open", icon: FileText, action: () => { openDocument(); setOpen(false); } },
            { label: "Download original", icon: Download, action: () => { closeActions(); onDownload(); } },
            ...(onRetry && doc.status === "failed" ? [
              { label: "Retry processing", icon: RefreshCw, action: () => { closeActions(); onRetry(); } }
            ] : []),
            { label: "Copy doc ID", icon: Copy, action: () => void copyId() },
          ].map(({ label, icon: Icon, action }) => (
            <button key={label} type="button" onClick={action} className="flex w-full items-center gap-3 px-4 py-2.5 font-sans text-[13px] text-[var(--text-default)] hover:bg-[var(--bg-inset)]">
              <Icon size={14} strokeWidth={1.7} className="text-[var(--text-muted)]" /> {label}
            </button>
          ))}
          <div className="h-px bg-[var(--border-soft)]" />
          <button type="button" onClick={() => { triggerRef.current?.focus(); setOpen(false); onRemove(); }} className="flex w-full items-center gap-3 px-4 py-2.5 font-sans text-[13px] text-[var(--red-text)] hover:bg-[rgba(200,74,74,0.04)]">
            <X size={14} strokeWidth={1.7} /> Remove from memory
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Doc Card ─────────────────────────────────────────────────────────────────

function DocCard({ doc, onRemove, onDownload, onRetry }: { doc: Doc; onRemove: (id: string) => Promise<void>; onDownload: (doc: Doc) => Promise<void>; onRetry?: (id: string) => Promise<void> }) {
  const openDocument = useOpenDocument(doc);
  const reduceMotion = useMotionPreference();
  const [showConfirm, setShowConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const closeRemoveDialog = () => { if (!removing) setShowConfirm(false); };
  const removeDialogRef = useAccessibleDialog<HTMLDivElement>(closeRemoveDialog, removing, showConfirm);

  return (
    <>
      <motion.div
        layout={!reduceMotion}
        initial={reduceMotion ? false : { opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduceMotion ? undefined : { opacity: 0, scale: 0.97 }}
        transition={{ duration: reduceMotion ? 0 : 0.18 }}
        className="group cursor-pointer rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-5 motion-safe:transition-all motion-safe:duration-150 motion-safe:hover:-translate-y-px hover:border-[#D4CABA] hover:shadow-[0_4px_16px_rgba(0,0,0,0.04)]"
        onClick={openDocument}
      >
        <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-4">
          {/* Icon */}
          <div className="hidden h-10 w-10 items-center justify-center rounded-lg bg-[rgba(200,74,31,0.08)] sm:flex">
            <FileText size={20} strokeWidth={1.7} className="text-[var(--terracotta-text)]" />
          </div>

          {/* Content */}
          <div className="row-start-2 min-w-0 [overflow-wrap:anywhere] sm:col-start-2 sm:row-start-1">
            <p className="font-sans text-[15px] font-medium text-[var(--text-default)]">{doc.name}</p>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {doc.fileName && doc.fileName !== doc.name && <span className="min-w-0">{doc.fileName}</span>}
              <span>{doc.uploadedAt}</span>
            </div>
            <p className="mt-2 line-clamp-3 font-sans text-[12px] leading-relaxed text-[var(--text-default)] sm:line-clamp-2">{doc.excerpt}</p>
            <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] text-[var(--text-muted)]">
              <span>{doc.size}</span>
              {doc.pages !== undefined && doc.pages > 0 && <><span>·</span><span>{doc.pages} {doc.pages === 1 ? "page" : "pages"}</span></>}
              <span>·</span>
              <span className="flex items-center gap-1">
                <Avatar seed={doc.uploadedBy} size={14} name={doc.uploadedBy} />
                by {doc.uploadedBy}
              </span>
            </div>
          </div>

          {/* Keep the status and menu above the title on narrow screens. */}
          <div className="row-start-1 flex items-center justify-between gap-2 sm:col-start-3 sm:flex-col sm:items-end" onClick={(e) => e.stopPropagation()}>
            {/* Status */}
            {doc.status === "processing" ? (
              <div className="flex items-center gap-1.5 rounded-full bg-[rgba(229,166,99,0.1)] px-2.5 py-1">
                <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-[#E5A663] motion-safe:animate-pulse" />
                <span className="font-mono text-[9px] uppercase tracking-[0.12em] text-[var(--amber-text)]">Processing</span>
              </div>
            ) : doc.status === "partial" ? (
              <span title="Text extraction or semantic indexing may be incomplete." className="rounded-full bg-[rgba(200,74,31,0.08)] px-2.5 py-1 font-mono text-[9px] uppercase tracking-[0.12em] text-[var(--terracotta-text)]">Partially processed</span>
            ) : doc.status === "failed" ? (
              <span className="rounded-full bg-[rgba(200,74,31,0.08)] px-2.5 py-1 font-mono text-[9px] uppercase tracking-[0.12em] text-[var(--terracotta-text)]">Failed</span>
            ) : (
              <span className="rounded-full bg-[rgba(42,157,143,0.08)] px-2.5 py-1 font-mono text-[9px] uppercase tracking-[0.12em] text-[var(--teal-text)]">Ready</span>
            )}
            {/* Menu */}
            <DocMenu doc={doc} onRemove={() => { setRemoveError(null); setShowConfirm(true); }} onDownload={() => { void onDownload(doc); }} onRetry={onRetry && (() => void onRetry(doc.id))} />
          </div>
        </div>
      </motion.div>

      {/* Remove confirmation */}
      {showConfirm && createPortal(
        <div className="fixed inset-0 z-[800] flex items-center justify-center p-3">
          <div className="absolute inset-0 bg-[#1A1714]/40" onClick={closeRemoveDialog} />
          <motion.div ref={removeDialogRef} role="alertdialog" aria-modal="true" aria-labelledby={`remove-document-${doc.id}-title`} aria-describedby={`remove-document-${doc.id}-description`} tabIndex={-1} initial={reduceMotion ? false : { opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }} exit={reduceMotion ? undefined : { opacity: 0 }}
            transition={reduceMotion ? { duration: 0 } : undefined} className="relative z-10 max-h-full w-full max-w-[400px] overflow-y-auto overscroll-contain rounded-2xl bg-[var(--bg-card)] p-5 [overflow-wrap:anywhere] sm:p-8 shadow-[0_24px_64px_rgba(0,0,0,0.12)]">
            <h2 id={`remove-document-${doc.id}-title`} className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--terracotta-text)]">Remove Document</h2>
            <p id={`remove-document-${doc.id}-description`} className="mt-3 font-sans text-[14px] leading-relaxed text-[var(--text-default)]">
              Remove <strong>{doc.name}</strong> from project memory? Socrates will no longer be able to reference it.
            </p>
            {removeError ? <p role="alert" className="mt-3 font-sans text-[12px] text-[var(--terracotta-text)]">{removeError}</p> : null}
            <div className="sticky -bottom-5 mt-6 flex flex-wrap items-center justify-end gap-3 bg-[var(--bg-card)] py-2 sm:-bottom-8">
              <button data-dialog-initial-focus type="button" disabled={removing} onClick={() => setShowConfirm(false)} className="min-h-9 font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--text-muted)] hover:text-[var(--text-default)] disabled:opacity-50">Cancel</button>
              <button type="button" disabled={removing} onClick={() => {
                setRemoving(true);
                setRemoveError(null);
                void onRemove(doc.id)
                  .then(() => setShowConfirm(false))
                  .catch((error) => setRemoveError(error instanceof Error ? error.message : "Could not remove this document."))
                  .finally(() => setRemoving(false));
              }} className="rounded-full bg-[#9F3333] px-5 py-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-white hover:opacity-90 disabled:opacity-60">
                {removing ? "Removing…" : "Remove"}
              </button>
            </div>
          </motion.div>
        </div>,
        document.body,
      )}
    </>
  );
}

// ─── Communications Panel ─────────────────────────────────────────────────────

function CommunicationsPanel({
  loading,
  connectors,
  threads,
  onConnect,
  connecting,
  slackReadiness,
}: {
  loading: boolean;
  connectors: CommunicationConnector[];
  threads: CommunicationThreadSummary[];
  onConnect: () => void;
  connecting: boolean;
  slackReadiness: CommunicationConnectorReadiness | null;
}) {
  const navigate = useNavigate();

  const providerLabel = (provider: string) => provider
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  const safeProviderUrl = (value?: string | null) => {
    if (!value) return null;
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" ? parsed.toString() : null;
    } catch {
      return null;
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center gap-3 py-10">
        <RefreshCw size={22} strokeWidth={1.6} className="motion-safe:animate-spin text-[var(--terracotta-text)]" />
        <p className="font-sans text-[13px] text-[var(--text-muted)]">Loading communications…</p>
      </div>
    );
  }

  // No connectors → connect Slack empty state.
  if (connectors.length === 0) {
    return (
      <div className="flex flex-col items-center">
        <div className="mb-8 flex flex-col items-center gap-3">
              <SiSlack aria-hidden="true" focusable="false" size={32} color="#4A154B" />
          <p className="font-sans text-[20px] font-medium text-[var(--text-default)]">Connect Slack channels</p>
          <p className="max-w-prose text-center font-sans text-[13px] leading-relaxed text-[var(--text-muted)]">
            Connect a Slack workspace to search selected discussions. Orchestra stores synchronized message content and retrieval indexes; the originals remain in Slack.
          </p>
        </div>
        <div className="w-full rounded-xl border border-[rgba(200,74,31,0.2)] bg-[var(--tint-terracotta)] px-5 py-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="font-sans text-[13px] font-medium text-[var(--text-default)]">No Slack workspace connected yet</p>
              <p className="mt-0.5 font-sans text-[12px] text-[var(--text-muted)]">Authorize Slack to start indexing channel discussions.</p>
            </div>
            {slackReadiness?.readiness.canConnect ? (
              <button
                type="button"
                onClick={onConnect}
                disabled={connecting}
                className="flex flex-shrink-0 items-center gap-2 rounded-full bg-[#C84A1F] px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-white hover:opacity-90 disabled:opacity-60"
              >
                {connecting ? <RefreshCw size={11} className="motion-safe:animate-spin" /> : null}
                {connecting ? "Connecting…" : "Connect Slack →"}
              </button>
            ) : (
              <button
                type="button"
                aria-label="Slack unavailable"
                disabled
                className="flex-shrink-0 rounded-full bg-[var(--border-soft)] px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]"
              >
                Unavailable
              </button>
            )}
          </div>
          {!slackReadiness?.readiness.canConnect && (
            <p className="mt-2 text-right font-sans text-[11px] text-[var(--text-muted)]">Slack is not configured by an administrator.</p>
          )}
        </div>
      </div>
    );
  }

  // Has connectors → show connector state + recent threads (read-only).
  return (
    <div className="flex flex-col">
      <div className="mb-6 flex flex-col items-center gap-3">
        <MessageSquare size={32} className="text-[var(--terracotta-text)]" />
        <p className="font-sans text-[20px] font-medium text-[var(--text-default)]">Connected workspaces</p>
        <p className="max-w-prose text-center font-sans text-[13px] leading-relaxed text-[var(--text-muted)]">
          Orchestra stores synchronized content and retrieval indexes from selected sources. Original messages remain in their source workspace.
        </p>
      </div>

      <p className="mb-3 font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Connectors</p>
      <div className="mb-6 flex flex-col gap-2">
        {connectors.map((connector) => {
          const connected = connector.status === "connected";
          return (
            <div
              key={connector.id}
              className="flex items-center gap-3 rounded-lg border-l-[3px] bg-[var(--bg-card)] px-4 py-3"
              style={{
                borderLeftColor: connected ? "#2A9D8F" : "#E5A663",
                borderTopLeftRadius: 0,
                borderBottomLeftRadius: 0,
                borderRight: "1px solid #E8E0D3",
                borderTop: "1px solid #E8E0D3",
                borderBottom: "1px solid #E8E0D3",
              }}
            >
              {connector.provider === "slack"
                ? <SiSlack size={14} color={connected ? "#2A9D8F" : "#8A8378"} />
                : <MessageSquare size={14} color={connected ? "#2A9D8F" : "#8A8378"} />}
              <div className="flex-1">
                <span className="font-mono text-[13px] text-[var(--text-default)]">{connector.accountLabel || providerLabel(connector.provider)}</span>
                <span className="ml-2 font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--text-muted)]">{providerLabel(connector.provider)}</span>
                {connector.counts ? (
                  <span className="ml-2 font-mono text-[10px] text-[var(--text-muted)]">
                    {connector.counts.threads} threads · {connector.counts.messages} messages
                  </span>
                ) : null}
              </div>
              <span
                className="flex items-center gap-1 font-mono text-[10px]"
                style={{ color: connected ? "var(--teal-text)" : "var(--amber-text)" }}
              >
                {connected ? <Check size={11} strokeWidth={2.5} /> : null}
                {connector.status}
              </span>
            </div>
          );
        })}
      </div>

      {/* Recent threads */}
      {threads.length > 0 && (
        <div className="w-full">
          <p className="mb-3 font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Recent Threads</p>
          <div className="flex flex-col gap-2">
            {threads.map((thread) => {
              const providerUrl = thread.providerOpenTarget?.unavailable ? null : safeProviderUrl(thread.providerOpenTarget?.url);
              const openThread = () => {
                if (providerUrl) {
                  window.open(providerUrl, "_blank", "noopener,noreferrer");
                  return;
                }
                navigate(`/timeline?threadId=${encodeURIComponent(thread.threadId)}&provider=${encodeURIComponent(thread.provider)}`);
              };
              return <button type="button" key={thread.threadId} onClick={openThread} aria-label={`Open ${thread.subject ?? "untitled thread"} from ${providerLabel(thread.provider)}`} className="flex w-full items-start gap-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-card)] px-4 py-3 text-left hover:border-[#C84A1F]/40">
                <Hash size={14} strokeWidth={1.8} className="mt-0.5 text-[var(--text-muted)]" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-[12px] text-[var(--text-default)]">{thread.subject ?? "Untitled thread"}</p>
                  <p className="mt-0.5 font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--text-muted)]">{providerLabel(thread.provider)} · {thread.accountLabel}</p>
                  {thread.latestMessage ? (
                    <p className="mt-0.5 line-clamp-1 font-sans text-[11px] text-[var(--text-muted)]">
                      {thread.latestMessage.senderLabel}: {thread.latestMessage.excerpt ?? ""}
                    </p>
                  ) : null}
                </div>
                <ExternalLink size={13} className="mt-0.5 flex-shrink-0 text-[var(--text-muted)]" />
              </button>;
            })}
          </div>
        </div>
      )}

      <div className="mt-8 w-full rounded-xl border border-[rgba(200,74,31,0.2)] bg-[var(--tint-terracotta)] px-5 py-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-sans text-[13px] font-medium text-[var(--text-default)]">Manage connectors</p>
            <p className="mt-0.5 font-sans text-[12px] text-[var(--text-muted)]">Configure channels and sync settings in Integrations.</p>
          </div>
          <button type="button" onClick={() => navigate("/settings#integrations")} className="flex-shrink-0 rounded-full bg-[#C84A1F] px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-white hover:opacity-90">
            Open Integrations →
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function MemoryPage() {
  const { activeProject, user } = useAuth();
  return <MemoryWorkspace key={JSON.stringify([user?.id, activeProject?.id, activeProject?.projectRole])}/>;
}

function memorySourceState<T>(value: OperationalState<T>, loading: boolean, partial = false): MemorySourceState {
  if (loading) return "loading";
  if (value.state === "forbidden") return "denied";
  if (!("data" in value)) return "unavailable";
  return partial ? "partial" : "ready";
}

function documentState(rows: Doc[]): OperationalState<Doc[]> {
  return { state: rows.length ? "ready" : "empty", data: rows, receivedAt: new Date().toISOString() };
}

function appendDocuments(current: Doc[], incoming: Doc[]) {
  const ids = new Set(current.map(row => row.id));
  return [...current, ...incoming.filter(row => !ids.has(row.id))];
}

function MemoryWorkspace() {
  const reduceMotion = useMotionPreference();
  const navigate = useNavigate();
  const { activeProject, projects, selectProject, workspaceBusy } = useAuth();
  const projectId = activeProject?.id;
  // Only the manager role guarantees shared access to the reprocess route.
  // The server rechecks the current grant when the action is submitted.
  const canRetry = activeProject?.projectRole === "manager" || (isDesktop() && activeProject?.projectRole !== "client");
  const retryAdvice = canRetry
    ? "Open the document menu and choose Retry processing."
    : "Ask a project manager to retry processing.";
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchingProject, setSwitchingProject] = useState(false);
  const chooseProject = async (nextId: string) => {
    if (switchingProject || workspaceBusy || nextId === projectId) return;
    setSwitchError(null);
    setSwitchingProject(true);
    try {
      const selected = await selectProject(nextId);
      if (!selected || selected.id !== nextId) throw new Error("The selected workspace is unavailable.");
      // Drop any previous project's cited identifiers when changing scope.
      navigate(selected.projectRole === "client" ? "/client-workspace" : "/memory", {replace:true});
    } catch (caught) {
      setSwitchError(caught instanceof Error ? caught.message : "The workspace could not be opened. Try again.");
    } finally { setSwitchingProject(false); }
  };
  const searchRef = useRef<HTMLInputElement>(null);
  const sourceListButton = useRef<HTMLButtonElement>(null);
  const [docsLoading, setDocsLoading] = useState(true);
  const [docsState, setDocsState] = useState<OperationalState<Doc[]>>({ state: "loading" });
  const docs = "data" in docsState ? docsState.data : [];
  const [connectors, setConnectors] = useState<CommunicationConnector[]>([]);
  const [slackReadiness, setSlackReadiness] = useState<CommunicationConnectorReadiness | null>(null);
  const [threads, setThreads] = useState<CommunicationThreadSummary[]>([]);
  const [commsLoading, setCommsLoading] = useState(true);
  const [commsState, setCommsState] = useState<OperationalState<{ connectors: CommunicationConnector[]; threads: CommunicationThreadSummary[]; readiness: CommunicationConnectorReadiness[] }>>({ state: "loading" });
  const [connecting, setConnecting] = useState(false);
  const [activeTab, setActiveTab] = useState<MemoryTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [params, setParams] = useSearchParams();
  const sectionKey = params.get("section");
  const revisionId = params.get("revision");
  const addingEvidence = useLocation().state?.addEvidenceTo === projectId && Boolean(projectId);
  const [latestUpload, setLatestUpload] = useState<string | null>(null);
  const uploaded = docs.find(doc => doc.id === latestUpload);
  const followUpload = useRef<string | null>(null);
  const openUpload = useRef<HTMLAnchorElement>(null);
  const uploadStatus = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (!followUpload.current) return;
    const id = followUpload.current;
    followUpload.current = null;
    if (uploaded?.id !== id || document.activeElement !== document.body) return;
    const target = openUpload.current ?? uploadStatus.current;
    target?.focus({preventScroll:true});
    target?.scrollIntoView?.({block:"nearest", inline:"nearest"});
  }, [uploaded]);
  const sourceView = addingEvidence || params.get("view") === "sources" || params.has("thread") || params.has("message") || params.has("file") || params.has("section");
  const selectView = (sources: boolean) => {
    const next = new URLSearchParams(params);
    next.delete("section");
    next.delete("revision");
    if (sources) next.set("view","sources"); else { next.delete("view"); next.delete("thread"); next.delete("message"); next.delete("file"); }
    setParams(next, {replace:true});
  };
  const { toastState, showToast, dismissToast } = useToast();
  const [nextDocumentPage, setNextDocumentPage] = useState(2);
  const [hasMoreDocuments, setHasMoreDocuments] = useState(false);
  const [loadingMoreDocuments, setLoadingMoreDocuments] = useState(false);
  const retryingDocuments = useRef(new Set<string>());
  const documentEpoch = useRef(0);
  const withdrawn = useRef(new Set<string>());
  const pageRequest = useRef<AbortController | null>(null);
  const [reload, setReload] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const [staleStatus, setStaleStatus] = useState<string[]>([]);
  const [statusAttempt, setStatusAttempt] = useState(0);
  const [listWarning, setListWarning] = useState(false);
  const sourceCards = useRef<HTMLDivElement>(null);
  const moveFocus = useRef<string | null>(null);
  const blocked = docsState.state === "forbidden";
  const retryList = () => setReload(n => n + 1);
  const updateRows = (update: (rows: Doc[]) => Doc[]) => {
    setDocsState(state => "data" in state ? documentState(update(state.data)) : state);
  };
  const onReadDenied = (error: unknown, id?: string) => {
    clearApiReadCache();
    if (id && !projectDenied(error)) {
      // A list or a status refresh that began earlier cannot restore a withdrawn record.
      withdrawn.current.add(id);
      setUnavailable(true);
      setLatestUpload(previous => previous === id ? null : previous);
      updateRows(rows => rows.filter(row => row.id !== id));
      setStaleStatus(ids => ids.filter(key => key !== id));
      return;
    }
    documentEpoch.current++;
    pageRequest.current?.abort();
    dismissToast();
    setLatestUpload(null);
    setStaleStatus([]);
    setSearchQuery("");
    setHasMoreDocuments(false);
    setLoadingMoreDocuments(false);
    setListWarning(false);
    setUnavailable(false);
    setDocsLoading(false);
    setDocsState({ state: "forbidden", error: {
      status: null, code: "document_access_changed", message: "Document access changed. Retry to check this workspace.",
    } });
  };

  // A document may disappear while others in the same batch are still processing.
  // Check each result separately and keep polling the other pending records.
  const pending = useRef<string[]>([]);
  pending.current = docs.filter(doc => doc.status === "processing" && !staleStatus.includes(doc.id)).map(doc => doc.id);
  const hasPending = pending.current.length > 0;
  useEffect(() => {
    if (!projectId || !hasPending) return;
    const controller = new AbortController();
    const epoch = documentEpoch.current;
    const current = () => !controller.signal.aborted && epoch === documentEpoch.current;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0, cursor = 0;
    const poll = async () => {
      if (!current()) return;
      const ids = pending.current;
      if (!ids.length) return;
      if (cursor >= ids.length) cursor = 0;
      const batch = ids.slice(cursor, cursor + 4);
      cursor = (cursor + batch.length) % ids.length;
      await Promise.all(batch.map(async id => {
        try {
          const row = await getDocumentStatus(projectId, id, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
          if (!current() || withdrawn.current.has(id)) return;
          if (row.id !== id) throw new Error("Document mismatch");
          updateRows(rows => rows.map(doc => doc.id === id && doc.status === "processing" ? row : doc));
        } catch (error) {
          if (!current() || withdrawn.current.has(id)) return;
          if (deniedRead(error)) onReadDenied(error, id);
          else setStaleStatus(previous => [...new Set([...previous, id])]);
        }
      }));
      if (!current()) return;
      if (++attempts < 60) timer = setTimeout(() => void poll(), 2000);
      else setStaleStatus(previous => [...new Set([...previous, ...pending.current])]);
    };
    timer = setTimeout(() => void poll(), statusAttempt ? 0 : 2000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [projectId, hasPending, statusAttempt, reload]);

  const loadMoreDocuments = async () => {
    if (!projectId || loadingMoreDocuments || pageRequest.current || blocked) return;
    const controller = new AbortController();
    pageRequest.current = controller;
    setLoadingMoreDocuments(true);
    try {
      const { rows, hasMore } = await getDocumentPage(projectId, nextDocumentPage, controller.signal);
      if (controller.signal.aborted) return;
      const allowed = rows.filter(row => !withdrawn.current.has(row.id));
      updateRows(current => appendDocuments(current, allowed));
      setNextDocumentPage(page => page + 1);
      setHasMoreDocuments(hasMore);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (deniedRead(error)) onReadDenied(error);
      else showToast("Could not load more documents. Try again.", "terracotta");
    } finally {
      if (pageRequest.current === controller) {
        pageRequest.current = null;
        setLoadingMoreDocuments(false);
      }
    }
  };

  // Identity and membership changes remount this workspace. Explicit retries
  // start a fresh page and invalidate every read from the previous list.
  useEffect(() => {
    if (!projectId) { setDocsLoading(false); return; }
    const controller = new AbortController();
    pageRequest.current = controller;
    withdrawn.current.clear();
    setUnavailable(false);
    setStaleStatus([]);
    setListWarning(false);
    setNextDocumentPage(2);
    setHasMoreDocuments(false);
    setLoadingMoreDocuments(false);
    setDocsState({ state: "loading" });
    setDocsLoading(true);
    void getDocumentPage(projectId, 1, controller.signal).then(({ rows, hasMore }) => {
      if (controller.signal.aborted) return;
      const allowed = rows.filter(row => !withdrawn.current.has(row.id));
      // Upload acknowledgements and newer processing statuses take precedence
      // over the snapshot from an earlier first-page request.
      setDocsState(state => documentState(appendDocuments("data" in state ? state.data : [], allowed)));
      setHasMoreDocuments(hasMore);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (deniedRead(error)) { onReadDenied(error); return; }
      setListWarning(true);
      setDocsState(state => "data" in state ? state : operationalError(error));
    }).finally(() => {
      if (pageRequest.current === controller) {
        pageRequest.current = null;
        setDocsLoading(false);
      }
    });
    return () => {
      documentEpoch.current++;
      pageRequest.current?.abort();
      pageRequest.current = null;
    };
  }, [projectId, reload]);

  // Load communications (connectors + recent threads)
  useEffect(() => {
    if (!projectId) {
      setConnectors([]);
      setSlackReadiness(null);
      setThreads([]);
      setCommsLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setConnectors([]);
    setSlackReadiness(null);
    setThreads([]);
    setCommsState({ state: "loading" });
    setCommsLoading(true);
    loadOperationalState(
      async () => {
        const [connectorRows, threadRows, readiness] = await Promise.all([
          listCommunicationConnectors(projectId, signal),
          getCommunicationThreads(projectId, undefined, signal),
          getCommunicationReadiness(projectId, signal),
        ]);
        return { connectors: connectorRows.filter(isEvidenceConnector), threads: threadRows, readiness };
      },
      (result) => result.connectors.length === 0 && result.threads.length === 0
    )
      .then((state) => {
        if (signal.aborted) return;
        setCommsState(state);
        if (state.state === "ready" || state.state === "empty") {
          setConnectors(state.data.connectors.filter((connector, index, rows) => rows.findIndex((candidate) => candidate.id === connector.id) === index));
          setThreads(state.data.threads);
          setSlackReadiness(state.data.readiness.find((item) => item.provider === "slack") ?? null);
        }
      })
      .finally(() => { if (!signal.aborted) setCommsLoading(false); });
    return () => controller.abort();
  }, [projectId]);

  // CMD+K focus
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      (searchRef.current ?? document.querySelector<HTMLInputElement>(".branch-search input"))?.focus();
    };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, []);

  const handleSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && searchQuery.trim()) {
      e.preventDefault();
      const error = suggestQuestion(projectId, searchQuery.trim(), "All");
      if (error) showToast(error, "terracotta");
      else navigate("/chat");
    }
  };

  const handleUploaded = (newDoc: Doc, follow: boolean) => {
    if (withdrawn.current.has(newDoc.id) || blocked) return;
    followUpload.current = follow ? newDoc.id : null;
    setLatestUpload(newDoc.id);
    setDocsState(state => state.state === "forbidden" ? state :
      documentState([newDoc, ...("data" in state ? state.data.filter(doc => doc.id !== newDoc.id) : [])]));
  };

  const handleRetryDoc = async (id: string) => {
    if (!canRetry || !projectId || retryingDocuments.current.has(id)) return;
    const epoch = documentEpoch.current;
    retryingDocuments.current.add(id);
    dismissToast();
    try {
      await retryDocumentProcessing(projectId, id);
      if (epoch !== documentEpoch.current) return;
      const row = await getDocumentStatus(projectId, id);
      if (epoch !== documentEpoch.current || withdrawn.current.has(id)) return;
      if (row.id !== id) throw new Error("Document mismatch");
      updateRows(rows => rows.map(doc => doc.id === id ? row : doc));
      if (row.status === "failed") showToast(`Processing failed again. ${retryAdvice}`, "terracotta");
      else showToast("Document processing retry confirmed.");
    } catch (error) {
      if (epoch !== documentEpoch.current) return;
      if (deniedRead(error)) onReadDenied(error, id);
      else showToast("Retry could not be confirmed. Reload before trying again.", "terracotta");
    } finally { retryingDocuments.current.delete(id); }
  };

  const handleRemoveDoc = async (docId: string) => {
    if (!projectId) throw new Error("Select a workspace first.");
    const epoch = documentEpoch.current;
    try {
      await archiveDocument(projectId, docId);
    } catch (error) {
      if (epoch !== documentEpoch.current) return;
      if (projectDenied(error)) onReadDenied(error);
      else if (deniedRead(error)) onReadDenied(error, docId);
      else throw error;
      return;
    }
    if (epoch !== documentEpoch.current) return;
    const index = docsInAll.findIndex(doc => doc.id === docId);
    moveFocus.current = docsInAll[index + 1]?.id ?? docsInAll[index - 1]?.id ?? "";
    withdrawn.current.add(docId);
    setLatestUpload(previous => previous === docId ? null : previous);
    updateRows(rows => rows.filter(row => row.id !== docId));
    setStaleStatus(ids => ids.filter(id => id !== docId));
    pageRequest.current?.abort();
    const controller = new AbortController();
    pageRequest.current = controller;
    setLoadingMoreDocuments(false);
    setHasMoreDocuments(false);
    setDocsLoading(false);
    showToast("Document removed from project memory.");
    const previousIds = new Set(docs.map(row => row.id));
    try {
      const { rows, hasMore } = await getDocumentPage(projectId, 1, controller.signal);
      if (controller.signal.aborted) return;
      const allowed = rows.filter(row => !withdrawn.current.has(row.id));
      updateRows(current => appendDocuments(current.filter(doc => !previousIds.has(doc.id)), allowed));
      setNextDocumentPage(2);
      setHasMoreDocuments(hasMore);
      setListWarning(false);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (deniedRead(error)) onReadDenied(error);
      else setListWarning(true);
    } finally {
      if (pageRequest.current === controller) pageRequest.current = null;
    }
  };

  useEffect(() => {
    if (moveFocus.current === null) return;
    const next = Array.from(sourceCards.current?.querySelectorAll<HTMLButtonElement>("[data-document-trigger]") ?? []);
    (next.find(button => button.dataset.documentTrigger === moveFocus.current) ?? next[0] ?? sourceListButton.current)?.focus();
    moveFocus.current = null;
  }, [docs]);

  const handleDownloadDoc = async (doc: Doc) => {
    if (!projectId) { showToast("Select a workspace first.", "terracotta"); return; }
    const epoch = documentEpoch.current;
    const current = () => epoch === documentEpoch.current && !withdrawn.current.has(doc.id);
    try {
      if (!doc.currentVersionId) throw new DesktopDocumentUnavailableError();
      if (isDesktop()) {
        const result = await saveDesktopDocument(projectId, doc.id, doc.currentVersionId);
        if (current() && !result.cancelled) showToast("Original document saved.");
        return;
      }
      const blob = await getDocFileBlob(projectId, doc.id, doc.currentVersionId);
      if (!current()) return;
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = doc.fileName ?? doc.name;
      anchor.click();
      URL.revokeObjectURL(href);
      showToast("Download requested. Complete the save dialog to keep the file.");
    } catch (error) {
      if (!current()) return;
      if (deniedRead(error)) onReadDenied(error, doc.id);
      else showToast(error instanceof Error ? error.message : "Could not download the original document.", "terracotta");
    }
  };

  const handleConnectSlack = async () => {
    if (!projectId) { showToast("Select a workspace first.", "terracotta"); return; }
    if (!slackReadiness?.readiness.canConnect) {
      showToast("Slack is not configured by an administrator.", "terracotta");
      return;
    }
    setConnecting(true);
    try {
      const result = await connectSlack(projectId);
      if (result.redirectUrl) {
        const redirectUrl = safeExternalUrl(result.redirectUrl);
        if (!redirectUrl) throw new Error("Slack returned an unsafe redirect URL.");
        window.location.href = redirectUrl;
        return;
      }
      const refreshed = await listCommunicationConnectors(projectId);
      setConnectors(refreshed.filter(isEvidenceConnector));
      showToast("Slack connected.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not start Slack connection.", "terracotta");
    } finally {
      setConnecting(false);
    }
  };

  const filteredDocs = useMemo(() => docs.filter((d) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return [d.name, d.fileName ?? "", d.excerpt, d.uploadedBy].some((s) => s.toLowerCase().includes(q));
  }), [docs, searchQuery]);

  const showAll = activeTab === "all";
  const showDocs = activeTab === "source-docs" || showAll;
  const showComms = activeTab === "communications" || showAll;
  const searching = Boolean(searchQuery.trim());
  const preview = showAll && !searching;
  const docsInAll = preview ? filteredDocs.slice(0, 3) : filteredDocs;
  const partial = hasMoreDocuments || docsLoading || listWarning || unavailable;
  const documentNotice = (
    <>
      {unavailable && <p role="status" className="mb-4 text-sm text-[var(--text-default)]">
        Some documents are no longer available.{" "}
        <button className="desk-link min-h-9" onClick={retryList}>Check access again</button>
      </p>}
      {listWarning && "data" in docsState && <p role="alert" className="mb-4 text-sm">
        The full list could not be refreshed.{" "}
        <button className="desk-link min-h-9" onClick={retryList}>Reload documents</button>
      </p>}
      {staleStatus.length > 0 && <p role="alert" className="mb-4 text-sm">
        Document status could not be refreshed. The last known status is shown.{" "}
        <button className="desk-link min-h-9" onClick={() => { setStaleStatus([]); setStatusAttempt(n => n + 1); }}>Retry document status</button>
      </p>}
    </>
  );
  // A cleared list after denial or a failed read cannot establish an empty list.
  const documentCoverage = memorySourceState(docsState, docsLoading, partial);
  const conversationCoverage = memorySourceState(commsState, commsLoading);
  const docCount = docsLoading ? "loading" :
    documentCoverage === "ready" || (documentCoverage === "partial" && docs.length > 0) ? docs.length : "unavailable";
  const commsCount = commsLoading ? "loading" : conversationCoverage === "ready" ? connectors.length : "unavailable";
  const counts = {
    all: docsLoading || commsLoading ? "loading" :
      typeof docCount === "number" && typeof commsCount === "number" ? docCount + commsCount : "unavailable",
    "source-docs": docCount,
    communications: commsCount,
  };
  const docSummary = typeof docCount === "number"
    ? `${docCount} ${docCount === 1 ? "doc" : "docs"}${partial ? " loaded" : ""}` : "Documents unavailable";
  const commsSummary = typeof commsCount === "number"
    ? `${commsCount} ${commsCount === 1 ? "connector" : "connectors"}` : "Connectors unavailable";

  return (
    <section className="desk-scroll" aria-labelledby="memory-title">
      <div className="desk-page desk-memory">
        <header className="desk-head desk-memory-head"><div><h1 id="memory-title">Project Memory</h1><p>Trace each change to the records behind it.</p></div>
          <div className="desk-switch" role="group" aria-label="Memory view">
            <button aria-pressed={!sourceView} onClick={()=>selectView(false)}><GitBranch size={14}/>Branches</button>
            <button ref={sourceListButton} aria-pressed={sourceView} onClick={()=>selectView(true)}><List size={14}/>Source list</button>
          </div>
        </header>
        {projects.length > 1 && <label className="desk-project-picker">Project
          <select aria-label="Choose project" disabled={switchingProject || workspaceBusy} value={projectId || ""}
            onChange={event => void chooseProject(event.target.value)}>
            {projects.map(p => <option key={p.id} value={p.id}>
              {p.organizationName && (!isDesktop() || isSharedDesktop()) ? p.name + " · " + p.organizationName : p.name}
            </option>)}
          </select>
        </label>}
        {(switchingProject || workspaceBusy) && <p role="status">Opening workspace…</p>}
        {switchError && <p role="alert" className="my-2 text-sm text-[var(--red-text)]">{switchError}</p>}
        {!sourceView && projectId && <>
          {(docsState.state !== "ready" && docsState.state !== "empty" && docsState.state !== "loading") && <OperationalStateNotice value={docsState} onRetry={retryList}/>}
          {(commsState.state !== "ready" && commsState.state !== "empty" && commsState.state !== "loading") && <OperationalStateNotice value={commsState}/>}
          {documentNotice}
          <MemoryBranches key={JSON.stringify([projectId, withdrawn.current.size, reload, blocked])}
            projectId={projectId} projectName={activeProject?.name || "Project"} documents={docs} threads={threads}
            documentState={documentCoverage} conversationState={conversationCoverage} canRetry={canRetry}
            onSources={() => selectView(true)} />
          {!blocked && <button className="desk-secondary" type="button" onClick={()=>selectView(true)}><Plus size={14}/>Add documents</button>}
        </>}
        {sourceView && <div className="desk-sources">
            {projectId && sectionKey !== null && <LiveDocSection
              key={JSON.stringify([projectId, sectionKey, revisionId])}
              projectId={projectId} sectionKey={sectionKey} revisionId={revisionId}
              onClose={() => { selectView(true); sourceListButton.current?.focus(); }}
            />}
            <p className="desk-source-count">{docsLoading || commsLoading ? "Loading memory…" : `${docSummary} · ${commsSummary}`}</p>
            {documentNotice}
            {uploaded && <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-y border-[var(--desk-rule)] py-4">
              <p ref={uploadStatus} tabIndex={-1} role="status" className="min-w-0 text-sm [overflow-wrap:anywhere]">
                {uploaded.name} {uploaded.status === "ready" ? "is ready to read." : uploaded.status === "partial"
                  ? "is partially processed. Text extraction or semantic indexing may be incomplete." : uploaded.status === "failed"
                    ? `could not be processed. ${retryAdvice}` : "is processing. Open it now to wait for the text."}
              </p>
              {uploaded.status !== "failed" && <Link ref={openUpload} to={`/memory/docs/${encodeURIComponent(uploaded.id)}/view`}
                state={{ checkProcessing: uploaded.status === "processing" }} className="desk-primary">Open document</Link>}
            </div>}
            {/* Upload card */}
            {!blocked && <div className="mb-8 desk-upload">
              <div className="mb-5 flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
                <div>
                  <h2 className="mt-1.5 font-sans text-[18px] font-medium text-[var(--text-default)]">{addingEvidence && !docs.length ? "Add your first document" : "Add project documents"}</h2>
                  <p className="mt-1.5 font-sans text-[13px] leading-relaxed text-[var(--text-muted)]">
                    {addingEvidence && !docs.length
                      ? "Start with a brief or specification. Open the extracted text, then ask Socrates what the project requires and check its citations."
                      : "Socrates uses evidence from your selected, available project sources."}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {["PDF", "DOCX"].map((f) => (
                    <span key={f} className="rounded-full bg-[rgba(200,74,31,0.06)] px-3 py-1 font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--terracotta-text)]">{f}</span>
                  ))}
                </div>
              </div>
              <DropZone retryAdvice={retryAdvice} onReadDenied={onReadDenied} onUploaded={handleUploaded} showToast={showToast} focusPicker={addingEvidence && !docs.length} />
            </div>}

            {/* Search bar */}
            <div className="mb-7 flex h-14 items-center gap-3 rounded-xl border px-5 transition-all duration-150"
              style={{ background: "var(--bg-card)", borderColor: searchFocused ? "#C84A1F" : "var(--border-soft)", boxShadow: searchFocused ? "0 0 0 2px rgba(200,74,31,0.15)" : "0 2px 8px rgba(0,0,0,0.04)" }}>
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" style={{ color: searchFocused ? "var(--terracotta-text)" : "var(--text-muted)", flexShrink: 0, transition: "color 150ms" }}>
                <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.6" />
                <path d="M12.5 12.5L15.5 15.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              <input
                ref={searchRef}
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  if (activeTab === "communications" && e.target.value.trim()) setActiveTab("source-docs");
                }}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setSearchFocused(false)}
                onKeyDown={handleSearchKey}
                aria-label="Search sources or ask Socrates"
                placeholder="Find a document…"
                aria-describedby="source-search-hint"
                className="min-w-0 flex-1 bg-transparent font-sans text-[14px] text-[var(--text-default)] outline-none placeholder:text-[var(--text-faint)] placeholder:transition-all"
              />
              <kbd className="flex-shrink-0 rounded-md border border-[var(--border-soft)] bg-[var(--bg-inset)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-muted)]">⌘K</kbd>
            </div>
            <p id="source-search-hint" className="mb-4 text-xs text-[var(--text-muted)]">
              Search loaded document names, filenames, excerpts and uploaders. Press Enter to open your question in Socrates.
            </p>

            <SavedResearchSection key={projectId ?? "no-project"} projectId={projectId} />

            {/* Tabs */}
            <div role="tablist" aria-label="Memory sources" className="mb-7 grid grid-cols-[.6fr_1fr_1.4fr] min-[480px]:grid-cols-3 border-b border-[var(--border-soft)]">
              {(["all", "source-docs", "communications"] as MemoryTab[]).map((tab) => {
                const labels = { all: "All", "source-docs": "Source Docs", communications: "Communications" };
                const count = counts[tab];
                const active = tab === activeTab;
                return (
                  <div key={tab} className="relative min-w-0">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setActiveTab(tab)}
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                        event.preventDefault();
                        const tabs: MemoryTab[] = ["all", "source-docs", "communications"];
                        const direction = event.key === "ArrowRight" ? 1 : -1;
                        const next = tabs[(tabs.indexOf(tab) + direction + tabs.length) % tabs.length];
                        setActiveTab(next);
                        const buttons = event.currentTarget.closest("[role='tablist']")?.querySelectorAll<HTMLElement>("[role='tab']");
                        buttons?.[tabs.indexOf(next)]?.focus();
                      }}
                      className={`w-full px-1 py-3 font-mono text-[10px] leading-4 uppercase tracking-[0.03em] [overflow-wrap:anywhere] min-[480px]:tracking-[0.08em] transition-colors sm:px-5 sm:text-[11px] sm:tracking-[0.14em] ${active ? "text-[var(--text-default)]" : "text-[var(--text-muted)] hover:text-[var(--text-default)]"}`}
                    >
                      {labels[tab]}
                      <span className="block text-[var(--text-muted)] min-[480px]:ml-1.5 min-[480px]:inline">
                        {typeof count === "number" ? `(${count}${tab !== "communications" && partial ? "+" : ""})` : (
                          <><span aria-hidden="true">{count === "loading" ? "…" : "—"}</span><span className="sr-only">{count}</span></>
                        )}
                      </span>
                    </button>
                    {active && (
                      <span aria-hidden="true" className="absolute bottom-[-1px] left-0 right-0 h-[2px] rounded-full bg-[var(--terracotta-text)]" />
                    )}
                  </div>
                );
              })}
            </div>

            {/* Content area */}
            <AnimatePresence>
              {/* Source docs section */}
              {(showDocs) && (
                <motion.div key="docs-section" initial={reduceMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={reduceMotion ? undefined : { opacity: 0 }} className="mb-8">
                  {showAll && <p className="mb-3 font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Source Documents</p>}
                  <div ref={sourceCards} className="flex flex-col gap-3">
                    {searching && docs.length > 0 && <p role="status" className="text-sm text-[var(--text-muted)]">
                      {filteredDocs.length ? `${filteredDocs.length} ${filteredDocs.length === 1 ? "match" : "matches"} in ${docs.length} loaded ${docs.length === 1 ? "document" : "documents"}.`
                        : partial ? `No matches in ${docs.length} loaded ${docs.length === 1 ? "document" : "documents"}.`
                        : "No matching documents."}
                      {hasMoreDocuments && " Load more documents to search the next page."}
                    </p>}
                    {!docsLoading && !["ready", "empty"].includes(docsState.state) ? (
                      <OperationalStateNotice value={docsState} onRetry={retryList} />
                    ) : null}
                    {docsLoading && docs.length === 0 ? (
                      <div className="flex flex-col items-center gap-3 rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] px-6 py-10">
                        <RefreshCw size={22} strokeWidth={1.6} className="motion-safe:animate-spin text-[var(--terracotta-text)]" />
                        <p className="font-sans text-[13px] text-[var(--text-muted)]">Loading documents…</p>
                      </div>
                    ) : (
                      <>
                        {docsInAll.map((doc) => (
                          <DocCard key={doc.id} doc={doc} onRemove={handleRemoveDoc} onDownload={handleDownloadDoc} onRetry={canRetry ? handleRetryDoc : undefined} />
                        ))}
                      </>
                    )}
                    {!partial && !unavailable && docsState.state === "empty" && (
                      <div className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] px-6 py-8 text-center">
                        <p className="font-sans text-[14px] text-[var(--text-muted)]">No documents uploaded yet. Drag a PDF or DOCX above to get started.</p>
                      </div>
                    )}
                  </div>
                  {preview && filteredDocs.length > 3 && (
                    <button type="button" onClick={() => setActiveTab("source-docs")} className="mt-4 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--terracotta-text)] hover:underline">
                      Show {filteredDocs.length} loaded docs →
                    </button>
                  )}
                  {hasMoreDocuments && <button type="button" disabled={loadingMoreDocuments} onClick={() => { if (preview) setActiveTab("source-docs"); void loadMoreDocuments(); }} className="mt-4 block min-h-9 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--terracotta-text)] hover:underline">{loadingMoreDocuments ? "Loading…" : "Load more documents"}</button>}
                </motion.div>
              )}

              {/* Communications section */}
              {showComms && (
                <motion.div key="comms-section" initial={reduceMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={reduceMotion ? undefined : { opacity: 0 }}>
                  {showAll && <p className="mb-3 font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--text-muted)]">Communications</p>}
                  <div className="rounded-xl border border-[var(--border-soft)] bg-[var(--bg-card)] p-4 sm:p-7">
                    {!commsLoading && !["ready", "empty"].includes(commsState.state) ? (
                      <OperationalStateNotice value={commsState} />
                    ) : (
                      <CommunicationsPanel
                        loading={commsLoading}
                        connectors={connectors}
                        threads={threads}
                        onConnect={() => { void handleConnectSlack(); }}
                        connecting={connecting}
                        slackReadiness={slackReadiness}
                      />
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

        </div>}
      </div>
      <Toast message={toastState.message} visible={toastState.visible} type={toastState.type} onClose={dismissToast} />
    </section>
  );
}
