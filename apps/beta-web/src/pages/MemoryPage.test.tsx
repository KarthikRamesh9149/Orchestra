import { act, render, screen, waitFor } from "@testing-library/react";
import * as desktop from '../lib/desktop';
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../test/server";
import { ApiError } from "../lib/api/client";
import type { Doc } from "../lib/types";
import { MemoryPage } from "./MemoryPage";
import { LiveDocViewerPage } from "./LiveDocViewerPage";
import { serveDocumentView } from "../test/documentView";

const mocks = vi.hoisted(() => ({
  archiveDocument: vi.fn(),
  getDocs: vi.fn(),
  getDocumentStatus: vi.fn(),
  retryDocumentProcessing: vi.fn(),
  getDocFileBlob: vi.fn(),
  getCommunicationThreads: vi.fn(),
  getCommunicationReadiness: vi.fn(),
  listCommunicationConnectors: vi.fn(),
  connectSlack: vi.fn(),
  uploadDoc: vi.fn(),
  reconcileDocumentUpload: vi.fn(),
  createDocumentUploadOperationId: vi.fn(() => "11111111-1111-4111-8111-111111111111"),
  activeProjectId: "project-1" as string | null,
  projectRole: undefined as "dev" | "manager" | "client" | undefined,
}));

vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ activeProject: mocks.activeProjectId ? { id: mocks.activeProjectId, name: "Workspace", projectRole: mocks.projectRole } : null, projects: [], selectProject: vi.fn() }),
}));
vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return { ...actual, reconcileDocumentUpload: mocks.reconcileDocumentUpload, createDocumentUploadOperationId: mocks.createDocumentUploadOperationId };
});
vi.mock("../lib/api/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api/memory")>();
  return {
    ...actual, ...mocks,
    getDocumentPage: async (projectId: string, page = 1) => {
      const rows: Doc[] = await (page === 1 ? mocks.getDocs(projectId) : mocks.getDocs(projectId, page));
      return { rows, hasMore: rows.length === 25 };
    },
  };
});
vi.mock("../components/memory/SavedResearchSection", () => ({
  SavedResearchSection: () => <div data-testid="saved-research-section" />,
}));

const doc: Doc = {
  id: "document-1",
  currentVersionId: "version-1",
  name: "Core PRD",
  fileName: "core-prd.pdf",
  type: "prd",
  size: "1 MB",
  pages: 3,
  status: "ready",
  uploadedBy: "Project member",
  uploadedAt: "Today",
  excerpt: "Authoritative product requirements",
};

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}{location.search}</output>;
}

describe("[FIX-20] Memory document persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeProjectId = "project-1";
    mocks.projectRole = undefined;
    mocks.getDocs.mockResolvedValue([doc]);
    mocks.getDocumentStatus.mockResolvedValue(doc);
    mocks.getCommunicationThreads.mockResolvedValue([]);
    mocks.getCommunicationReadiness.mockResolvedValue([]);
    mocks.listCommunicationConnectors.mockResolvedValue([]);
  });

  const historyUrl = "http://localhost:3000/v1/projects/project-1/live-doc/sections/overview/history";
  const currentUrl = "http://localhost:3000/v1/projects/project-1/live-doc/current";
  function renderSection(path = "/memory?section=overview&revision=r1") {
    return render(<MemoryRouter initialEntries={[path]}><MemoryPage /><LocationProbe /></MemoryRouter>);
  }

  it("cancels every outstanding communications read when leaving the workspace", async () => {
    const pending = new Promise<never>(() => {});
    mocks.getCommunicationThreads.mockReturnValueOnce(pending);
    mocks.listCommunicationConnectors.mockReturnValueOnce(pending);
    mocks.getCommunicationReadiness.mockReturnValueOnce(pending);
    const view = renderSection("/memory?view=sources");
    const signals = [
      mocks.getCommunicationThreads.mock.calls[0]?.[2],
      mocks.listCommunicationConnectors.mock.calls[0]?.[1],
      mocks.getCommunicationReadiness.mock.calls[0]?.[1],
    ];
    view.unmount();
    for (const signal of signals) expect(signal).toMatchObject({ aborted: true });
  });

  describe("branch source coverage", () => {
    const inbox = "http://localhost:3000/v1/projects/project-1/truth-inbox";
    it.each(["documents", "communications"])("does not advertise empty memory when %s are unavailable", async area => {
      const requests = vi.fn();
      server.use(http.get(inbox, () => {
        requests();
        return HttpResponse.json({ data: { items: [], page: { hasMore: false } } });
      }));
      if (area === "documents") {
        mocks.getDocs.mockRejectedValueOnce(new ApiError({
          status: 403, code: "project_access_denied", message: "Access denied",
        }));
      } else {
        mocks.getDocs.mockResolvedValueOnce([]);
        mocks.getCommunicationThreads.mockRejectedValueOnce(new Error("Connector unavailable"));
      }
      renderSection("/memory");
      expect(await screen.findByRole("alert")).toBeVisible();
      await waitFor(() => expect(requests.mock.calls.length).toBeGreaterThanOrEqual(2));
      await waitFor(() => expect(screen.queryByText("Loading project memory…")).toBeNull());
      expect(screen.queryByText(/No sources yet|0 branches shown/)).toBeNull();
      if (area === "documents") expect(screen.queryByRole("button", { name: "Add documents" })).toBeNull();
    });
  });

  describe("source list recovery", () => {
    const sources = "/memory?view=sources";
    const page = Array.from({ length: 25 }, (_, index) => ({ ...doc, name: "Brief " + (index + 1), id: "brief-" + index }));
    const denied = (status: number, code = "document_not_found") => new ApiError({ status, code, message: "Access denied" });
    const pick = async (user: ReturnType<typeof userEvent.setup>, container: HTMLElement) => {
      await user.upload(container.querySelector('input[type="file"]')!, new File(["synthetic"], "example.pdf", { type: "application/pdf" }));
      await user.click(screen.getByRole("button", { name: "Upload" }));
    };

    it("shows a known document count independently of a failed provider list", async () => {
      mocks.listCommunicationConnectors.mockRejectedValueOnce(new Error("Unavailable"));
      renderSection(sources);
      expect(await screen.findByText("1 doc · Connectors unavailable")).toBeVisible();
      expect(screen.getByRole("tab", { name: /All.*unavailable/i })).toBeVisible();
      expect(screen.getByRole("tab", { name: /Communications.*unavailable/i })).toBeVisible();
      expect(screen.getByRole("tab", { name: /Source Docs.*\(1\)/i })).toBeVisible();
    });

    it("distinguishes empty lists from failed reads and partial counts", async () => {
      mocks.getDocs.mockResolvedValueOnce([]);
      renderSection(sources);
      expect(await screen.findByText("0 docs · 0 connectors")).toBeVisible();
      for (const tab of screen.getAllByRole("tab")) expect(tab).toHaveTextContent("(0)");
    });

    it("keeps ready and indexed distinct and only renders known page counts", async () => {
      mocks.getDocs.mockResolvedValueOnce([
        { ...doc, pages: undefined },
        { ...doc, id: "second", name: "Design brief", fileName: "design-brief.pdf", pages: 1, status: "partial" },
        { ...doc, id: "third", name: "Long report" },
      ]);
      renderSection(sources);
      await waitFor(() => {
        expect(screen.getByText("Design brief")).toBeVisible();
        expect(screen.getByText("design-brief.pdf")).toBeVisible();
        expect(screen.getByText("Partially processed")).toBeVisible();
      });
      expect(screen.getAllByText("Ready")).toHaveLength(2);
      expect(screen.queryByTitle("Indexed by Socrates")).toBeNull();
      expect(screen.getAllByText(/^\d+ pages?$/).map(node => node.textContent)).toEqual(["1 page", "3 pages"]);
    });

    it("lets a shared manager retry a failed upload and observes completion without a second upload", async () => {
      mocks.projectRole = "manager";
      mocks.getDocs.mockResolvedValueOnce([]);
      mocks.uploadDoc.mockResolvedValueOnce({ ...doc, status: "failed" });
      mocks.retryDocumentProcessing.mockResolvedValueOnce({ ok: true });
      mocks.getDocumentStatus.mockResolvedValueOnce({ ...doc, status: "processing" }).mockResolvedValueOnce(doc);
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      expect(await screen.findByRole("alert")).toHaveTextContent(/document menu.*Retry processing/);
      expect(screen.getByText(/Core PRD could not be processed/)).toHaveTextContent(/document menu.*Retry processing/);
      const menu = screen.getByRole("button", { name: "Open actions for Core PRD" });
      await user.click(menu);
      await user.click(screen.getByRole("button", { name: "Retry processing" }));
      expect(menu).toHaveFocus();
      expect(mocks.retryDocumentProcessing).toHaveBeenCalledWith("project-1", doc.id);
      expect(await screen.findByText(/Core PRD is processing/)).toBeVisible();
      expect(await screen.findByText("Core PRD is ready to read.", {}, {timeout:3500})).toBeVisible();
      expect(mocks.uploadDoc).toHaveBeenCalledOnce();
      expect(mocks.archiveDocument).not.toHaveBeenCalled();
    });

    it.each(["failed", "withdrawn"])("does not confirm a shared retry if the file is %s", async action => {
      mocks.projectRole = "manager";
      mocks.getDocs.mockResolvedValueOnce([]);
      mocks.uploadDoc.mockResolvedValueOnce({ ...doc, status: "failed" });
      if (action === "withdrawn") mocks.retryDocumentProcessing.mockRejectedValueOnce(denied(403, "document_forbidden"));
      else {
        mocks.retryDocumentProcessing.mockResolvedValueOnce({ ok: true });
        mocks.getDocumentStatus.mockResolvedValueOnce({ ...doc, status: "failed" });
      }
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await user.click(await screen.findByRole("button", { name: "Open actions for Core PRD" }));
      await user.click(screen.getByRole("button", { name: "Retry processing" }));
      if (action === "withdrawn") {
        expect(await screen.findByText("Documents unavailable · 0 connectors")).toBeVisible();
        await waitFor(() => expect(screen.queryByText(/document menu.*Retry processing/)).toBeNull());
        expect(screen.queryByRole("button", { name: "Open actions for Core PRD" })).toBeNull();
        expect(screen.queryByText(/No documents uploaded/)).toBeNull();
        expect(mocks.getDocumentStatus).not.toHaveBeenCalled();
      } else expect(await screen.findByRole("alert")).toHaveTextContent(/Processing failed again/);
      expect(screen.queryByText(/retry confirmed/i)).toBeNull();
      expect(mocks.retryDocumentProcessing).toHaveBeenCalledOnce();
      expect(mocks.uploadDoc).toHaveBeenCalledOnce();
    });

    it.each(["upload", "reconciliation"])("gives shared members an available next step after a failed %s", async path => {
      mocks.projectRole = "dev";
      mocks.getDocs.mockResolvedValueOnce([]);
      const failed = { ...doc, status: "failed" };
      if (path === "upload") mocks.uploadDoc.mockResolvedValueOnce(failed);
      else {
        mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out"));
        mocks.reconcileDocumentUpload.mockResolvedValueOnce({ documentId: doc.id, status: "failed" });
        mocks.getDocumentStatus.mockResolvedValueOnce(failed);
      }
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      if (path === "reconciliation") await user.click(await screen.findByRole("button", { name: "Upload" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/Ask a project manager to retry processing/);
      expect(screen.getByText(/Core PRD could not be processed/)).toHaveTextContent(/Ask a project manager to retry processing/);
      expect(screen.queryByText(/menu.*retry/i)).toBeNull();
      await user.click(screen.getByRole("button", { name: "Open actions for Core PRD" }));
      expect(screen.queryByRole("button", { name: "Retry processing" })).toBeNull();
      expect(mocks.retryDocumentProcessing).not.toHaveBeenCalled();
      expect(mocks.uploadDoc).toHaveBeenCalledOnce();
    });

    it("keeps the successful upload and its status when the initial empty read finishes later", async () => {
      let finish!: (rows: Doc[]) => void;
      mocks.getDocs.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      mocks.uploadDoc.mockResolvedValue(doc);
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      expect(await screen.findByRole("link", { name: "Open document" })).toBeVisible();
      await act(async () => finish([]));
      expect(screen.getByText("Core PRD is ready to read.")).toBeVisible();
      await waitFor(() => expect(screen.getByRole("button", { name: "Open actions for Core PRD" })).toBeVisible());
      expect(screen.queryByText(/No documents uploaded/)).toBeNull();
    });

    it("keeps newer status and unrelated rows when the first list predates an upload", async () => {
      let finish!: (rows: Doc[]) => void;
      mocks.getDocs.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      mocks.uploadDoc.mockResolvedValue({ ...doc, status: "partial" });
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await act(async () => finish([{ ...doc, status: "processing" }, page[0]]));
      expect(screen.getByText(/semantic indexing/i)).toBeVisible();
      expect(screen.queryByText(/Extraction is incomplete|has some readable text/)).toBeNull();
      expect(screen.getByText("Partially processed")).toHaveAttribute("title", "Text extraction or semantic indexing may be incomplete.");
      expect(screen.getAllByRole("button", { name: "Open actions for Core PRD" })).toHaveLength(1);
      await waitFor(() => expect(screen.getByText("Brief 1")).toBeVisible());
    });

    it("uses the exact document after an ambiguous upload outside the first page", async () => {
      mocks.getDocs.mockResolvedValue(page);
      mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out"));
      mocks.reconcileDocumentUpload.mockResolvedValue({ documentId: doc.id, status: "processing" });
      mocks.getDocumentStatus.mockResolvedValue(doc);
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await user.click(await screen.findByRole("button", { name: "Upload" }));
      expect(mocks.getDocumentStatus).toHaveBeenCalledWith("project-1", doc.id, expect.any(AbortSignal));
      expect(await screen.findByRole("link", { name: "Open document" })).toHaveAttribute("href", "/memory/docs/document-1/view");
      expect(screen.getByText("Core PRD is ready to read.")).toBeVisible();
      expect(mocks.getDocs).toHaveBeenCalledTimes(1);
      expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    });

    it.each(["cancel", "switch"])("ignores a late exact status after %s", async action => {
      let finish!: (row: Doc) => void;
      mocks.getDocs.mockResolvedValue([]);
      mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out"));
      mocks.reconcileDocumentUpload.mockResolvedValue({ documentId: doc.id, status: "ready" });
      mocks.getDocumentStatus.mockReturnValue(new Promise(resolve => { finish = resolve; }));
      const user = userEvent.setup();
      const view = renderSection(sources);
      await pick(user, view.container);
      await user.click(await screen.findByRole("button", { name: "Upload" }));
      expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(1);
      if (action === "cancel") await user.click(screen.getByRole("button", { name: "Stop upload" }));
      else {
        mocks.activeProjectId = "project-2";
        view.rerender(<MemoryRouter initialEntries={[sources]}><MemoryPage /><LocationProbe /></MemoryRouter>);
      }
      expect(mocks.getDocumentStatus.mock.calls[0][2].aborted).toBe(true);
      await act(async () => finish(doc));
      expect(screen.queryByText(/Core PRD|Document upload confirmed/)).toBeNull();
      expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    });

    it("keeps a partial search discoverable on All and exposes every loaded match", async () => {
      mocks.getDocs.mockResolvedValueOnce(page).mockResolvedValueOnce([doc]);
      const user = userEvent.setup();
      renderSection(sources);
      await screen.findByText("Brief 1");
      expect(screen.getByText("25 docs loaded · 0 connectors")).toBeVisible();
      expect(screen.getByRole("tab", { name: /Source Docs.*\(25\+\)/i })).toBeVisible();
      expect(screen.getByRole("tab", { name: /All.*\(25\+\)/i })).toBeVisible();
      const search = screen.getByRole("textbox", { name: "Search sources or ask Socrates" });
      await user.type(search, "Core PRD");
      expect(screen.getByText(/No matches in 25 loaded documents/i)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Load more documents" }));
      expect(mocks.getDocs).toHaveBeenLastCalledWith("project-1", 2);
      await waitFor(() => expect(screen.getByText("Core PRD")).toBeVisible());
      expect(screen.queryByRole("button", { name: "Load more documents" })).toBeNull();
      await user.clear(search);
      await user.type(search, "Brief");
      await waitFor(() => expect(screen.getByText("Brief 25")).toBeVisible());
      await user.clear(search);
      await user.type(search, "absent");
      expect(screen.getByText(/No matching documents/i)).toBeVisible();
    });

    it("clears loaded documents and a selected file when page access is denied", async () => {
      mocks.getDocs.mockResolvedValueOnce(page).mockRejectedValueOnce(denied(403, "project_access_denied")).mockResolvedValueOnce([doc]);
      const user = userEvent.setup();
      const view = renderSection(sources);
      await user.click(await screen.findByRole("tab", {name:/Source Docs/}));
      await user.upload(view.container.querySelector('input[type="file"]')!, new File(["synthetic"], "Sensitive.pdf", {type:"application/pdf"}));
      await user.click(screen.getByRole("button", { name: "Load more documents" }));
      expect(screen.queryByText("Brief 1")).toBeNull();
      expect(screen.queryByText("Sensitive.pdf")).toBeNull();
      expect(screen.getByText("Access unavailable")).toBeVisible();
      expect(screen.getByText("Documents unavailable · 0 connectors")).toBeVisible();
      expect(screen.getByRole("tab", { name: /All.*unavailable/i })).toBeVisible();
      expect(screen.getByRole("tab", { name: /Source Docs.*unavailable/i })).toBeVisible();
      expect(screen.getByRole("tab", { name: /Communications.*\(0\)/i })).toBeVisible();
      await user.click(screen.getByRole("button", {name:/retry/i}));
      await waitFor(() => expect(screen.getByText("Core PRD")).toBeVisible());
    });

    it("drops denied documents from mixed processing batches and ignores their stale page copies", async () => {
      vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
      const pending: Doc[] = page.map((row, index) => index < 4 ? { ...row, status: "processing" } : row);
      let finish!: (rows: Doc[]) => void;
      mocks.getDocs.mockResolvedValueOnce(pending).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      mocks.getDocumentStatus.mockRejectedValueOnce(denied(403, "document_forbidden"))
        .mockRejectedValueOnce(denied(404)).mockRejectedValueOnce(denied(410))
        .mockResolvedValueOnce({ ...page[3], name: "Finished" });
      const user = userEvent.setup();
      renderSection(sources);
      await user.click(await screen.findByRole("tab", {name:/Source Docs/}));
      await user.click(screen.getByRole("button", {name:"Load more documents"}));
      await waitFor(() => expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(4), {timeout:3500});
      await act(async () => finish(pending.slice(0, 3)));
      expect(screen.queryByText(/^Brief [123]$/)).toBeNull();
      expect(screen.getByText("Finished")).toBeVisible();
      expect(screen.queryByText(/Your uploaded file is retained/)).toBeNull();
    });

    it("keeps an unavailable status distinct from denial and lets the member retry immediately", async () => {
      vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
      mocks.getDocs.mockResolvedValue([{ ...doc, status: "processing" }, { ...page[0], status:"processing" }]);
      mocks.getDocumentStatus.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...page[0], name:"Finished" }).mockResolvedValue(doc);
      const user = userEvent.setup();
      renderSection(sources);
      await waitFor(() => expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(2), { timeout:3500 });
      expect(screen.getByText("Finished")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Retry document status" }));
      await waitFor(() => expect(screen.getAllByText("Ready")).toHaveLength(2));
      expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(3);
    });

    it("drops even a successful upload after a later project denial", async () => {
      let deny!: (error: Error) => void;
      mocks.getDocs.mockReturnValue(new Promise((_resolve, reject) => { deny = reject; }));
      mocks.uploadDoc.mockResolvedValue(doc);
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      expect(await screen.findByRole("link", {name:"Open document"})).toBeVisible();
      await act(async () => deny(denied(403, "project_access_denied")));
      expect(screen.getByText("Access unavailable")).toBeVisible();
      expect(screen.queryByText(/Core PRD/)).toBeNull();
      expect(screen.queryByRole("link", {name:"Open document"})).toBeNull();
    });

    it.each([null, {}, {documentId:"  "}])("rejects an incomplete upload receipt without sending another file (%j)", async receipt => {
      mocks.getDocs.mockResolvedValue([]);
      mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out"));
      mocks.reconcileDocumentUpload.mockResolvedValue(receipt);
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await user.click(await screen.findByRole("button", { name: "Upload" }));
      await waitFor(() => expect(screen.getByText(/upload receipt could not be verified/i)).toBeVisible());
      expect(mocks.getDocumentStatus).not.toHaveBeenCalled();
      expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    });

    it("does not treat a denied receipt as permission to re-post, even with the wrong error code", async () => {
      mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out"));
      mocks.reconcileDocumentUpload.mockRejectedValue(denied(403, "upload_operation_not_found"));
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await user.click(await screen.findByRole("button", { name: "Upload" }));
      expect(await screen.findByText("Access unavailable")).toBeVisible();
      expect(screen.queryByText(/Core PRD/)).toBeNull();
      expect(mocks.getDocumentStatus).not.toHaveBeenCalled();
      expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    });

    it("reuses the same operation only after an explicit missing-operation 404", async () => {
      mocks.getDocs.mockResolvedValue([]);
      mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out")).mockResolvedValueOnce(doc);
      mocks.reconcileDocumentUpload.mockRejectedValue(denied(404, "upload_operation_not_found"));
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await user.click(await screen.findByRole("button", { name: "Upload" }));
      expect(await screen.findByRole("link", {name:"Open document"})).toHaveAttribute("href", "/memory/docs/document-1/view");
      expect(screen.getByRole("link", {name:"Open document"})).toHaveFocus();
      expect(mocks.uploadDoc).toHaveBeenCalledTimes(2);
      const operationId = mocks.uploadDoc.mock.calls[0][2].operationId;
      expect(mocks.reconcileDocumentUpload.mock.calls[0][1]).toBe(operationId);
      expect(mocks.uploadDoc.mock.calls[1][2].operationId).toBe(operationId);
      expect(mocks.getDocumentStatus).not.toHaveBeenCalled();
    });

    it("never re-posts after the exact document lookup returns a denial", async () => {
      mocks.uploadDoc.mockRejectedValueOnce(new Error("Upload timed out"));
      mocks.reconcileDocumentUpload.mockResolvedValue({documentId:doc.id, status:"ready"});
      mocks.getDocumentStatus.mockRejectedValueOnce(denied(404));
      const user = userEvent.setup();
      await pick(user, renderSection(sources).container);
      await user.click(await screen.findByRole("button", {name:"Upload"}));
      expect(await screen.findByText(/Some documents are no longer available/)).toBeVisible();
      expect(screen.queryByText(/Core PRD/)).toBeNull();
      expect(screen.queryByRole("button", {name:"Upload"})).toBeNull();
      expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    });

    it("moves keyboard focus to the next source after removal", async () => {
      mocks.getDocs.mockResolvedValueOnce([doc, page[0]]).mockResolvedValueOnce([page[0]]);
      mocks.archiveDocument.mockResolvedValue({ documentId: doc.id });
      const user = userEvent.setup();
      renderSection(sources);
      await user.click(await screen.findByRole("button", {name:"Open actions for Core PRD"}));
      await user.click(screen.getByRole("button", {name:"Remove from memory"}));
      await user.click(screen.getByRole("button", {name:"Remove"}));
      await waitFor(() => expect(screen.getByRole("button", {name:"Open actions for Brief 1"})).toHaveFocus());
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("keeps source search shortcuts out of removal and restores the disclosure button", async () => {
      const user = userEvent.setup();
      renderSection(sources);
      const trigger = await screen.findByRole("button", {name:"Open actions for Core PRD"});
      await user.click(trigger);
      await user.click(screen.getByRole("button", {name:"Remove from memory"}));
      const cancel = screen.getByRole("button", {name:"Cancel"});
      expect(cancel).toHaveFocus();
      await user.keyboard("{Control>}k{/Control}{Meta>}k{/Meta}");
      expect(cancel).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(trigger).toHaveFocus());
    });
  });

  it("shows the exact cited Live Doc revision, then clears the citation when leaving", async () => {
    server.use(http.get(historyUrl, () => HttpResponse.json({ data: {
      section: { sectionKey: "overview", sectionLabel: "Product Overview", currentContent: "Current revision body" },
      revisions: [{ revisionId: "r2", nextContent: "Later" }, { revisionId: "r1", nextContent: "Original" }],
    } })));
    renderSection();
    expect(await screen.findByText("Original")).toBeVisible();
    expect(screen.getByText("Cited Live Doc revision")).toBeVisible();
    expect(screen.queryByText(/^(Current revision body|Later)$/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Source list" }));
    expect(screen.queryByText("Original")).toBeNull();
    expect(screen.getByLabelText("Current route")).toHaveTextContent("/memory?view=sources");
  });

  it.each([
    ["draft_created", "Draft wording."],
    ["draft_updated", "Draft wording."],
    ["proposal_created", "Proposed wording."],
    ["proposal_rejected", "Rejected proposal. Do not implement this wording."],
    ["proposal_accepted", null],
  ])("preserves the recorded %s event without asserting current approval", async (eventType, notice) => {
    const timestamp = "2026-08-15T03:00:00.000Z";
    server.use(http.get(historyUrl, () => HttpResponse.json({ data: {
      section: { sectionKey: "overview", sectionLabel: "Product Overview" },
      revisions: [{ revisionId: "r1", nextContent: "Historical wording", eventType, timestamp }],
    } })));
    renderSection();
    expect(await screen.findByText("Historical wording")).toBeVisible();
    if (notice) expect(screen.getByText(notice)).toBeVisible();
    expect(screen.getByRole("time")).toHaveAttribute("datetime", timestamp);
    expect(screen.getByText(/Check the recorded decision/)).toBeVisible();
    expect(screen.queryByText(/approved|accepted wording/i)).toBeNull();
  });

  it("opens dotted section keys and identifies summaries when the original wording is missing", async () => {
    server.use(http.get(historyUrl.replace("overview", "release.scope"), () => HttpResponse.json({ data: {
      section: { sectionKey: "release.scope", sectionLabel: "Release scope" },
      revisions: [{ revisionId: "r1", nextContent: null, changeSummary: "Reduced rollout" }],
    } })));
    renderSection("/memory?section=release.scope&revision=r1");
    expect(await screen.findByText("Reduced rollout")).toBeVisible();
    expect(screen.getByText("Only the change summary is available.")).toBeVisible();
  });

  it.each(["wrong section", "missing revision", "disabled history"])("never substitutes current text for %s", async scenario => {
    const current = vi.fn();
    server.use(http.get(currentUrl, () => { current(); return HttpResponse.json({ data: {} }); }),
      http.get(historyUrl, () => scenario === "disabled history"
        ? HttpResponse.json({ error: { code: "feature_disabled", message: "Disabled" } }, { status: 403 })
        : HttpResponse.json({ data: {
          section: { sectionKey: scenario === "wrong section" ? "other" : "overview", sectionLabel: "Product Overview", currentContent: "Latest" },
          revisions: [{ revisionId: scenario === "missing revision" ? "r2" : "r1", nextContent: "Unrelated" }],
        } })));
    renderSection();
    expect(await screen.findByRole("alert")).toHaveTextContent(/revision/i);
    expect(screen.queryByText(/^(Latest|Unrelated)$/)).toBeNull();
    expect(current).not.toHaveBeenCalled();
  });

  it("marks a current draft as pending review and supports retry after an outage", async () => {
    let tries = 0;
    server.use(http.get(currentUrl, () => ++tries === 1
      ? HttpResponse.json({ error: { code: "unavailable", message: "Unavailable" } }, { status: 503 })
      : HttpResponse.json({ data: { sections: [{ id: "overview", sectionLabel: "Product Overview", content: "Candidate text", hasPendingDraft: true }] } })));
    renderSection("/memory?section=overview");
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Candidate text")).toBeVisible();
    expect(screen.getByText(/pending review/i)).toBeVisible();
    expect(screen.queryByText("Cited Live Doc revision")).toBeNull();
  });

  it('refreshes pending desktop processing from the backend and stops after completion',async()=>{
    const spy=vi.spyOn(desktop,'isDesktop').mockReturnValue(true);
    mocks.getDocs.mockResolvedValue([{...doc,status:'processing'}]);
    // Keep the initial state until it has actually rendered. An immediately
    // resolved status plus the real entrance animation made this test race on
    // loaded clean-build machines before it could observe Processing.
    let complete!:(value:Doc)=>void;
    mocks.getDocumentStatus.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
    const view=render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    try{
      await waitFor(()=>expect(screen.getByText('Processing',{exact:true})).toBeVisible(),{timeout:3500});
      await waitFor(()=>expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(1),{timeout:3500});
      await act(async()=>complete({...doc,status:'partial'}));
      await waitFor(()=>expect(screen.getByText('Partially processed',{exact:true})).toBeVisible(),{timeout:3500});
      expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(1);
      await act(async()=>{await new Promise(resolve=>setTimeout(resolve,2200));});
      expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(1);
    }finally{view.unmount();spy.mockRestore();}
  },8000);

  it('does not apply a pending status response to another workspace',async()=>{
    const spy=vi.spyOn(desktop,'isDesktop').mockReturnValue(true);
    let complete!:(value:Doc)=>void;
    mocks.getDocs.mockResolvedValue([{...doc,status:'processing'}]);
    mocks.getDocumentStatus.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
    const view=render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    try{
      await waitFor(()=>expect(mocks.getDocumentStatus).toHaveBeenCalledTimes(1),{timeout:3500});
      const signal=mocks.getDocumentStatus.mock.calls[0][2] as AbortSignal;
      mocks.activeProjectId='project-2';mocks.getDocs.mockResolvedValue([{...doc,id:'other',name:'Other workspace document'}]);
      view.rerender(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
      await waitFor(()=>expect(screen.getByRole('button',{name:'Open actions for Other workspace document'})).toBeInTheDocument());
      expect(signal.aborted).toBe(true);
      await act(async()=>complete({...doc,name:'Obsolete response',status:'ready'}));
      expect(screen.queryByText('Obsolete response')).not.toBeInTheDocument();
    }finally{view.unmount();spy.mockRestore();}
  });

  it('retains the pending document and reports a failed status refresh honestly',async()=>{
    const spy=vi.spyOn(desktop,'isDesktop').mockReturnValue(true);
    mocks.getDocs.mockResolvedValue([{...doc,status:'processing'}]);
    mocks.getDocumentStatus.mockRejectedValue(new Error('Synthetic outage'));
    const view=render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    try{
      await waitFor(()=>expect(screen.getByText(/Document status could not be refreshed/)).toBeInTheDocument(),{timeout:3500});
      expect(screen.getByRole('button',{name:'Open actions for Core PRD'})).toBeInTheDocument();
    }finally{view.unmount();spy.mockRestore();}
  });

  it('retries a failed desktop document without deleting or uploading it again',async()=>{
    const spy=vi.spyOn(desktop,'isDesktop').mockReturnValue(true);
    mocks.getDocs.mockResolvedValue([{...doc,status:'failed'}]);
    mocks.retryDocumentProcessing.mockResolvedValue({queued:true});
    mocks.getDocumentStatus.mockResolvedValue({...doc,status:'partial'});
    const view=render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    try{
      const user=userEvent.setup();
      const trigger = await screen.findByRole("button", {name:"Open actions for Core PRD"});
      await user.click(trigger);
      screen.getByRole("button", {name:"Retry processing"}).focus();
      await user.keyboard("{Enter}");
      expect(trigger).toHaveFocus();
      await waitFor(()=>expect(mocks.retryDocumentProcessing).toHaveBeenCalledWith('project-1','document-1'));
      await waitFor(()=>expect(screen.getByText('Partially processed')).toBeInTheDocument());
      expect(mocks.uploadDoc).not.toHaveBeenCalled();expect(mocks.archiveDocument).not.toHaveBeenCalled();
    }finally{view.unmount();spy.mockRestore();}
  });

  it("reports loading rather than fabricated zero memory counts", () => {
    mocks.getDocs.mockReturnValue(new Promise(() => undefined));
    mocks.getCommunicationThreads.mockReturnValue(new Promise(() => undefined));
    mocks.getCommunicationReadiness.mockReturnValue(new Promise(() => undefined));
    mocks.listCommunicationConnectors.mockReturnValue(new Promise(() => undefined));

    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);

    expect(screen.getByText("Loading memory…")).toBeVisible();
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).toHaveAccessibleName(/loading/i);
      expect(tab).not.toHaveTextContent("0");
    }
    expect(screen.getByText("Socrates uses evidence from your selected, available project sources.")).toBeVisible();
    expect(screen.queryByText("0 docs · 0 connectors")).not.toBeInTheDocument();
  });

  it("does not count a send-only Gmail account as communication evidence", async () => {
    mocks.listCommunicationConnectors.mockResolvedValue([{id:'sender',provider:'gmail',accountLabel:'Synthetic sender',status:'connected',readiness:{deferredFeatures:['gmail_mailbox_sync_disabled_for_invitation_sender']}}]);
    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    await waitFor(()=>expect(screen.getByText('1 doc · 0 connectors')).toBeVisible());
    expect(screen.queryByText('Synthetic sender')).not.toBeInTheDocument();
  });

  it("keeps the dialog and document visible when the backend rejects removal", async () => {
    mocks.archiveDocument.mockRejectedValue(new Error("Manager access required"));
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);

    await user.click(await screen.findByRole("button", { name: "Open actions for Core PRD" }));
    await user.click(screen.getByRole("button", { name: "Remove from memory" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Manager access required");
    expect(screen.getAllByText("Core PRD")[0]).toBeVisible();
  });

  it("closes the document actions disclosure with Escape and restores trigger focus", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    const trigger = await screen.findByRole("button", { name: "Open actions for Core PRD" });
    await user.click(trigger);
    await user.keyboard("{Tab}{Escape}");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Download original" })).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("returns focus before the native save and leaves it there on cancellation", async () => {
    let focusedAtOpen: Element | null = null;
    const downloadDocument = vi.fn(async () => {
      focusedAtOpen = document.activeElement;
      return { ok: true, data: { cancelled: true } };
    });
    vi.stubGlobal("orchestra", { downloadDocument });
    try {
      const user = userEvent.setup();
      renderSection("/memory?view=sources");
      const trigger = await screen.findByRole("button", { name: "Open actions for Core PRD" });
      trigger.focus();
      await user.keyboard("{Enter}{Tab}{Tab}{Enter}");
      expect(downloadDocument).toHaveBeenCalledWith("project-1", doc.id, doc.currentVersionId);
      expect(focusedAtOpen).toBe(trigger);
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("Original document saved.")).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["stay", "tab away", "reopen"])("handles delayed Copy doc ID when I %s", async action => {
    const user = userEvent.setup();
    mocks.getDocs.mockResolvedValue([doc, { ...doc, id: "other", name: "Next brief" }]);
    let finish!: () => void;
    const saved = new Promise<void>(resolve => { finish = resolve; });
    const write = vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(saved);
    renderSection("/memory?view=sources");
    const trigger = await screen.findByRole("button", { name: "Open actions for Core PRD" });
    trigger.focus();
    await user.keyboard("{Enter}{Tab}{Tab}{Tab}{Enter}");
    expect(write).toHaveBeenCalledWith(doc.id);
    let destination = trigger;
    if (action === "tab away") {
      await user.keyboard("{Tab}{Tab}");
      destination = screen.getByRole("button", { name: "Open actions for Next brief" });
      expect(destination).toHaveFocus();
    } else if (action === "reopen") {
      await user.keyboard("{Escape}{Enter}{Tab}");
      destination = screen.getByRole("button", { name: "Open" });
    }
    await act(async () => { finish(); await saved; });
    expect(destination).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", String(action === "reopen"));
  });

  it("reloads the authoritative list after a successful archive", async () => {
    mocks.archiveDocument.mockResolvedValue({ documentId: doc.id, archivedAt: "2026-08-20T00:00:00.000Z" });
    mocks.getDocs.mockResolvedValueOnce([doc]).mockResolvedValueOnce([]);
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);

    await user.click(await screen.findByRole("button", { name: "Open actions for Core PRD" }));
    await user.click(screen.getByRole("button", { name: "Remove from memory" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(mocks.archiveDocument).toHaveBeenCalledWith("project-1", "document-1"));
    expect(mocks.getDocs).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText("Core PRD")).not.toBeInTheDocument());
  });

  it("does not retain a false empty state after a successful upload", async () => {
    mocks.getDocs.mockResolvedValue([]);
    mocks.uploadDoc.mockResolvedValue(doc);
    const user = userEvent.setup();
    const { container } = render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    await screen.findByText("No documents uploaded yet. Drag a PDF or DOCX above to get started.");

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(input, new File(["synthetic"], "core-prd.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: /^Upload$/ }));

    await waitFor(() => expect(screen.getByText("Core PRD")).toBeVisible());
    expect(screen.queryByText("No documents uploaded yet. Drag a PDF or DOCX above to get started.")).not.toBeInTheDocument();
  });

  it("[R03] exposes upload progress and lets the member cancel the in-flight transfer", async () => {
    let options: { signal?: AbortSignal; onProgress?: (progress: { loaded: number; total: number | null; percent: number | null; phase: "uploading" | "processing" }) => void } | undefined;
    let rejectUpload: ((reason?: unknown) => void) | undefined;
    mocks.uploadDoc.mockImplementation((_projectId, _file, input) => {
      options = input;
      options?.onProgress?.({ loaded: 25, total: 100, percent: 25, phase: "uploading" });
      return new Promise((_resolve, reject) => { rejectUpload = reject; });
    });
    const user = userEvent.setup();
    const { container } = render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    await user.upload(input, new File(["synthetic"], "core-prd.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: /^Upload$/ }));

    expect(await screen.findByText("25% uploaded")).toBeVisible();
    expect(screen.getByText("Stopping this browser request may not undo an upload already received by the server.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Stop upload" }));
    expect(options?.signal?.aborted).toBe(true);
    rejectUpload?.(Object.assign(new Error("Request cancelled by the user."), { code: "cancelled" }));
    expect(await screen.findByRole("button", { name: /^Upload$/ })).toHaveFocus();
    mocks.reconcileDocumentUpload.mockResolvedValue({ documentId: doc.id, documentVersionId: "version-1", status: "processing", parseRevision: 1, operationId: "unused" });
    await user.click(await screen.findByRole("button", { name: /^Upload$/ }));
    await waitFor(() => expect(mocks.reconcileDocumentUpload).toHaveBeenCalledTimes(1));
    expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
  });

  it("[R03] reconciles an ambiguous upload before retrying and does not post an already completed document", async () => {
    mocks.getDocs.mockResolvedValue([doc]);
    mocks.uploadDoc.mockRejectedValueOnce(Object.assign(new Error("The upload took too long."), { code: "timeout" }));
    mocks.reconcileDocumentUpload.mockResolvedValue({ documentId: doc.id, documentVersionId: "version-1", status: "ready", parseRevision: 1, operationId: "unused" });
    const user = userEvent.setup();
    const { container } = render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    await user.upload(input, new File(["synthetic"], "core-prd.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: /^Upload$/ }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: /^Upload$/ }));

    await waitFor(() => expect(mocks.reconcileDocumentUpload).toHaveBeenCalledTimes(1));
    const operationId = mocks.reconcileDocumentUpload.mock.calls[0][1];
    expect(mocks.uploadDoc).toHaveBeenCalledTimes(1);
    expect(mocks.uploadDoc).toHaveBeenCalledWith("project-1", expect.any(File), expect.objectContaining({ operationId }));
    expect(await screen.findByText("Core PRD")).toBeVisible();
  });

  it("[R03] aborts an old-project upload and ignores its late completion", async () => {
    let resolveUpload: ((value: Doc) => void) | undefined;
    let options: { signal?: AbortSignal } | undefined;
    mocks.getDocs.mockResolvedValue([]);
    mocks.uploadDoc.mockImplementation((_projectId, _file, input) => {
      options = input;
      return new Promise((resolve) => { resolveUpload = resolve; });
    });
    const user = userEvent.setup();
    const view = render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;

    await user.upload(input, new File(["synthetic"], "core-prd.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: /^Upload$/ }));
    mocks.activeProjectId = "project-2";
    view.rerender(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);

    expect(options?.signal?.aborted).toBe(true);
    resolveUpload?.(doc);
    await waitFor(() => expect(screen.queryByText("Core PRD")).not.toBeInTheDocument());
  });

  it("[R03] accepts upload completion after Strict Mode replays lifecycle effects", async () => {
    mocks.getDocs.mockResolvedValue([]);
    mocks.uploadDoc.mockResolvedValue(doc);
    const user = userEvent.setup();
    const { container } = render(<StrictMode><MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter></StrictMode>);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    await user.upload(input, new File(["synthetic"], "core-prd.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: /^Upload$/ }));

    await waitFor(() => {
      const visibleTitle = screen.getAllByText("Core PRD").find((title) => {
        try { expect(title).toBeVisible(); return true; }
        catch { return false; }
      });
      expect(visibleTitle).toBeDefined();
    });
  });

  it.each(["absent", "revoked", "disk"])("handles a %s original in the native source list", async reason => {
    const downloadDocument = vi.fn(async () => ({
      ok:false, error:{code:reason === "disk" ? "download_destination_failed" : "source_access_changed", message:"Orchid details"}
    }));
    vi.stubGlobal("orchestra", {downloadDocument});
    try {
      if (reason === "absent") mocks.getDocs.mockResolvedValue([{...doc,currentVersionId:undefined}]);
      const user = userEvent.setup();
      renderSection("/memory?view=sources");
      await user.click(await screen.findByRole("button", {name:"Open actions for Core PRD"}));
      await user.click(screen.getByRole("button", {name:"Download original"}));
      if (reason === "disk") {
        await waitFor(() => expect(screen.getByText(/Check the destination/)).toBeVisible());
        expect(screen.getByText("Core PRD")).toBeVisible();
      } else await waitFor(() => expect(screen.queryByText("Core PRD")).toBeNull());
      if (reason === "absent") expect(downloadDocument).not.toHaveBeenCalled();
      else expect(downloadDocument).toHaveBeenCalledWith("project-1", "document-1", "version-1");
      expect(screen.queryByText(/Orchid details/)).toBeNull();
      expect(mocks.getDocFileBlob).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("opens the stable document route and downloads through the authorized file contract", async () => {
    const reads = serveDocumentView("project-1", "document-1", "intro", "The launch requires sign-off.");
    mocks.getDocFileBlob.mockResolvedValue(new Blob(["synthetic"], { type: "application/pdf" }));
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:memory-document");
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/memory?view=sources"]}>
      <Routes>
        <Route path="/memory" element={<MemoryPage />} />
        <Route path="/memory/docs/:docId/view" element={<LiveDocViewerPage />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>);

    await user.click(await screen.findByText("Core PRD"));
    expect(screen.getByLabelText("Current route")).toHaveTextContent("/memory/docs/document-1/view");
    expect(await screen.findByText("The launch requires sign-off.")).toBeVisible();
    expect(reads).toEqual([""]);
    await user.click(screen.getByRole("link", { name: "Back to source list" }));
    expect(screen.getByLabelText("Current route")).toHaveTextContent("/memory?view=sources");

    await user.click(await screen.findByRole("button", { name: "Open actions for Core PRD" }));
    await user.click(screen.getByRole("button", { name: "Download original" }));
    await waitFor(() => expect(mocks.getDocFileBlob).toHaveBeenCalledWith("project-1", "document-1", "version-1"));
    expect(createObjectUrl).toHaveBeenCalled();
    expect(anchorClick).toHaveBeenCalled();
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:memory-document");
    expect(screen.queryByText("Original document downloaded.")).not.toBeInTheDocument();
    expect(screen.getByText("Download requested. Complete the save dialog to keep the file.")).toBeInTheDocument();
  });

  it("shows provider provenance and opens the real provider source", async () => {
    mocks.listCommunicationConnectors.mockResolvedValue([{ id: "teams-1", projectId: "project-1", provider: "microsoft_teams", accountLabel: "Engineering", status: "connected", lastSyncedAt: null, lastError: null }]);
    mocks.getCommunicationThreads.mockResolvedValue([{ threadId: "thread-1", connectorId: "teams-1", provider: "microsoft_teams", accountLabel: "Engineering", subject: "Release plan", lastMessageAt: null, latestMessage: null, providerOpenTarget: { targetType: "provider_evidence", provider: "microsoft_teams", url: "https://teams.example/thread/1" } }]);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);

    expect(await screen.findByText("Microsoft Teams")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open Release plan from Microsoft Teams" }));
    expect(open).toHaveBeenCalledWith("https://teams.example/thread/1", "_blank", "noopener,noreferrer");
  });

  it("refuses an unsafe Slack authorization redirect", async () => {
    mocks.getCommunicationReadiness.mockResolvedValue([{
      provider: "slack",
      metadata: { label: "Slack" },
      connectorId: null,
      connectorStatus: null,
      readiness: { state: "enabled", canConnect: true, canSync: false, canDisconnect: false, canWebhook: false, reasons: [], missingConfig: [], deferredFeatures: [] },
    }]);
    mocks.connectSlack.mockResolvedValue({ connectorId: "slack-1", provider: "slack", status: "pending_auth", redirectUrl: "javascript:alert(1)" });
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/memory?view=sources']}><MemoryPage /></MemoryRouter>);

    await user.click(await screen.findByRole("button", { name: /Connect Slack/i }));
    expect(await screen.findByText("Slack returned an unsafe redirect URL.")).toBeInTheDocument();
  });
});
