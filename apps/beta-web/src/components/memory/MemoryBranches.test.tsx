import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Doc } from "../../lib/types";
import { MemoryBranches, type MemorySourceState } from "./MemoryBranches";

const api = vi.hoisted(() => ({
  getTruthInbox: vi.fn(),
  getTruthChangePacket: vi.fn(),
  getDocViewer: vi.fn(),
}));
vi.mock("../../lib/api/truthInbox", () => api);
vi.mock("../../lib/api/documents", () => api);
const doc = (id: string, name: string): Doc => ({
  id,
  name,
  type: "spec",
  size: "1 KB",
  pages: 1,
  status: "ready",
  uploadedBy: "Owner",
  uploadedAt: "",
  excerpt: "",
});
const docs = [doc("a", "Pilot brief"), doc("b", "Test plan")];
const branches = (documents: Doc[], documentState: MemorySourceState = "ready", canRetry = true) => (
  <MemoryRouter>
    <MemoryBranches
      projectId="p"
      projectName="Desktop pilot"
      documents={documents}
      threads={[]}
      documentState={documentState}
      conversationState="ready"
      canRetry={canRetry}
      onSources={vi.fn()}
    />
  </MemoryRouter>
);
const page = (documents: Doc[] = docs) => render(branches(documents));
const viewer = (text: string) => ({
  version: { id: "version-2" },
  sections: [
    {
      sectionId: "s",
      anchorId: "acceptance",
      headingPath: ["Release criteria"],
      text,
    },
  ],
});

describe("Project Memory branches", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.getTruthInbox.mockResolvedValue({
      items: [],
      page: { hasMore: false },
    });
  });

  it("keeps a visible, associated search label after a query is entered", async () => {
    page([]);
    expect(await screen.findByText(/No sources yet/)).toBeVisible();
    const name = "Find a topic, source or person";
    const input = screen.getByRole("textbox", { name });
    await userEvent.type(input, "pilot");
    expect(screen.getByText(name, { selector: "label" })).toBeVisible();
    expect(screen.getByLabelText(name)).toBe(input);
    expect(input).toHaveValue("pilot");
  });

  it("only announces an empty project after both review queues recover", async () => {
    api.getTruthInbox.mockRejectedValueOnce(new Error("Inbox unavailable"));
    page([]);
    expect(await screen.findByText(/Some review topics could not be loaded/)).toBeVisible();
    expect(screen.queryByText(/No sources yet|0 branches shown/)).toBeNull();
    expect(screen.getAllByRole("status")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/No sources yet/)).toBeVisible();
    expect(screen.getByText("0 branches shown")).toBeVisible();
    expect(screen.queryByText(/Some review topics/)).toBeNull();
    expect(api.getTruthInbox).toHaveBeenCalledTimes(4);
  });

  it("does not turn a pending, partial or denied document read into an empty result", async () => {
    const view = render(branches([], "loading"));
    expect(screen.getByText("Loading project memory…")).toBeVisible();
    expect(screen.queryByText(/0 branches shown/)).toBeNull();
    view.rerender(branches([], "partial"));
    expect(await screen.findByText("No branches in the loaded sources.")).toBeVisible();
    expect(screen.queryByText(/No sources yet|0 branches shown/)).toBeNull();
    view.rerender(branches(docs, "denied"));
    expect(screen.queryByText(/Pilot brief|No sources yet|0 branches shown/)).toBeNull();
    expect(api.getDocViewer).not.toHaveBeenCalled();
  });

  it("does not instruct a shared member to use an unavailable retry action", async () => {
    render(branches([{ ...docs[0], status: "failed" }], "ready", false));
    expect(await screen.findByText(/Ask a project manager to retry processing/)).toBeVisible();
    expect(screen.queryByText(/Open the source list to retry/)).toBeNull();
    expect(api.getDocViewer).not.toHaveBeenCalled();
  });

  it("invalidates same-id records on refresh, status and version changes and ignores a late response", async () => {
    const first = { ...docs[0], currentVersionId: "version-2" };
    const next = { ...first, currentVersionId: "version-3" };
    let finish!: (value: ReturnType<typeof viewer>) => void;
    api.getDocViewer.mockResolvedValueOnce(viewer("Original passage"))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ ...viewer("Current passage"), version: { id: "version-3" } });
    const view = page([first]);
    expect(await screen.findByText("Original passage")).toBeVisible();
    expect(api.getDocViewer).toHaveBeenCalledWith("p", "a", { versionId: "version-2" }, expect.any(AbortSignal));
    view.rerender(branches([{ ...first }]));
    expect(screen.queryByText("Original passage")).toBeNull();
    expect(screen.getByText("Loading records…")).toBeVisible();
    view.rerender(branches([next]));
    expect(await screen.findByText("Current passage")).toBeVisible();
    expect(api.getDocViewer).toHaveBeenLastCalledWith("p", "a", { versionId: "version-3" }, expect.any(AbortSignal));
    expect(api.getDocViewer.mock.calls[1][3].aborted).toBe(true);
    await act(async () => finish(viewer("Late passage")));
    expect(screen.queryByText("Late passage")).toBeNull();
    expect(screen.getByText("Current passage")).toBeVisible();
    view.rerender(branches([{ ...next, status: "processing" }]));
    expect(screen.queryByText("Current passage")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open passage" })).toBeNull();
    expect(await screen.findByText("Processing this document…")).toBeVisible();
    expect(api.getDocViewer).toHaveBeenCalledTimes(3);
  });

  it.each(["replacement", "withdrawn", "other project"])("withholds mismatched or unavailable document evidence (%s)", async fault => {
    api.getDocViewer.mockResolvedValue({
      ...viewer("Do not display"),
      ...(fault === "withdrawn" ? { withheld: true } : {}),
      ...(fault === "other project" ? { document: { id: "a", projectId: "elsewhere", currentVersionId: "version-2" } } : {}),
    });
    page([{ ...docs[0], currentVersionId: fault === "replacement" ? "version-3" : "version-2" }]);
    expect(await screen.findByRole("alert")).toHaveTextContent(/source has changed/i);
    expect(screen.queryByText("Do not display")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open passage" })).toBeNull();
  });

  it("never exposes withheld passage text, headings or links from a mixed response", async () => {
    api.getDocViewer.mockResolvedValue({
      ...viewer("Allowed"),
      sections: [
        { withheld: true, text: "Withheld passage", anchorId: "withheld", headingPath: ["Withheld topic"] },
        { available: false, text: "Withdrawn passage", anchorId: "withdrawn" },
        ...viewer("Allowed").sections,
      ],
    });
    page();
    expect(await screen.findByText("Allowed")).toBeVisible();
    expect(screen.queryByText(/Withheld|Withdrawn/)).toBeNull();
    expect(screen.getByRole("link", { name: "Open passage" })).toHaveAttribute(
      "href", "/memory/docs/a/view?versionId=version-2#acceptance",
    );
  });

  it("reads only the selected source and opens its exact version and passage", async () => {
    api.getDocViewer.mockResolvedValue(viewer("Two reviewers are required."));
    page();
    expect(
      await screen.findByText("Two reviewers are required."),
    ).toBeVisible();
    expect(api.getDocViewer).toHaveBeenCalledTimes(1);
    expect(api.getDocViewer).toHaveBeenCalledWith(
      "p",
      "a",
      undefined,
      expect.any(AbortSignal),
    );
    expect(screen.getByRole("link", { name: "Open passage" })).toHaveAttribute(
      "href",
      "/memory/docs/a/view?versionId=version-2#acceptance",
    );
    await userEvent.type(screen.getByRole("textbox"), "nothing matches");
    expect(
      screen.getByText("No matching branches in this view."),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Open passage" }),
    ).not.toBeInTheDocument();
  });

  it("ignores a late response for a previously selected branch", async () => {
    let finish!: (value: ReturnType<typeof viewer>) => void;
    api.getDocViewer.mockImplementation((_project: string, id: string) =>
      id === "a"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(viewer("Current test plan.")),
    );
    page();
    await userEvent.click(screen.getByRole("button", { name: /Test plan/ }));
    expect(await screen.findByText("Current test plan.")).toBeVisible();
    await act(async () => {
      finish(viewer("Old selection."));
    });
    expect(screen.queryByText("Old selection.")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open passage" })).toHaveAttribute(
      "href",
      "/memory/docs/b/view?versionId=version-2#acceptance",
    );
  });

  it("keeps an empty or unavailable source distinct from an accepted decision and permits retry", async () => {
    api.getDocViewer
      .mockRejectedValueOnce(new Error("Source unavailable"))
      .mockResolvedValue({ sections: [] });
    page();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Source unavailable",
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        screen.getByText("No linked passages are available."),
      ).toBeVisible(),
    );
    expect(screen.queryByText("Recorded decision")).not.toBeInTheDocument();
  });

  it("shows approved requirement wording without calling it a decision record", async () => {
    api.getTruthInbox.mockResolvedValue({items:[{id:"proposal:x", title:"Reviewer count", description:"Review", status:"resolved"}],page:{hasMore:false}});
    api.getTruthChangePacket.mockResolvedValue({item:{comparison:{acceptedWording:"Three reviewers"}},newEvidence:[],
      affected:{productAreas:[]},currentAcceptedTruth:[]});
    page([]);
    expect(await screen.findByText("Three reviewers")).toBeVisible();
    expect(screen.getByText("Accepted change")).toBeVisible();
    expect(screen.queryByText("Recorded decision")).not.toBeInTheDocument();
  });
  it("keeps a later approved change alongside the earlier recorded decision", async () => {
    api.getTruthInbox.mockResolvedValue({items:[{id:"proposal:x", title:"Reviewer count", description:"Change", status:"resolved"}],page:{hasMore:false}});
    api.getTruthChangePacket.mockResolvedValue({item:{comparison:{acceptedWording:"Require five reviewers."}},newEvidence:[],
      affected:{productAreas:[]},currentAcceptedTruth:[{ type: "accepted_decision", detail: "Require three reviewers." }]});
    page([]);
    expect(await screen.findByText("Require five reviewers.")).toBeVisible();
    expect(screen.getByText("Accepted change")).toBeVisible();
    expect(screen.getByText("Require three reviewers.")).toBeVisible();
    expect(screen.getByText("Recorded decision")).toBeVisible();
  });

  it("labels only the recorded decision, not proposed wording or a generated summary", async () => {
    api.getTruthInbox.mockResolvedValue({
      items: [
        {
          id: "proposal:x",
          title: "Reviewer count",
          description: "Review",
          status: "resolved",
        },
      ],
      page: { hasMore: false },
    });
    api.getTruthChangePacket.mockResolvedValue({
      newEvidence: [],
      affected: { productAreas: [] },
      currentAcceptedTruth: [
        { type: "brain_node", detail: "Unverified summary" },
        { type: "accepted_decision", detail: "Reviewed by three people." },
      ],
    });
    page([]);
    expect(await screen.findByText("Reviewed by three people.")).toBeVisible();
    expect(screen.getByText("Recorded decision")).toBeVisible();
    expect(screen.queryByText("Unverified summary")).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Open change packet/ }),
    ).toHaveAttribute("href", "/truth-inbox/proposal%3Ax");
    expect(api.getTruthChangePacket).toHaveBeenCalledTimes(1);
  });
});
