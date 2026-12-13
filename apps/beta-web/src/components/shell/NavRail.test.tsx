import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api/client";
import { useChatStore } from "../../store/chatStore";
import { NavRail, useRailStore } from "./NavRail";

const apiMocks = vi.hoisted(() => ({
  deleteSocratesSession: vi.fn(async (_projectId: string, sessionId: string) => ({ deleted: true, sessionId }))
}));

const authState = vi.hoisted(() => ({
  user: { id:"user-1", orgId:"org-1", displayName: "Karthik" },
  activeProject: { id: "project-1", projectRole: "manager" }
}));

vi.mock("../../context/AuthContext", () => ({
  useAuth: () => authState
}));
vi.mock("../../lib/api/settings", () => ({
  getAppearancePreference: vi.fn(async () => ({ theme: "auto" })),
  updateAppearancePreference: vi.fn(async (theme: string) => ({ theme }))
}));
vi.mock("../../lib/performance/prefetch", () => ({ prefetchPrimaryRoute: vi.fn() }));
vi.mock("../../lib/api/socrates", () => ({ deleteSocratesSession: apiMocks.deleteSocratesSession }));

describe("Socrates conversation navigation", () => {
  beforeEach(() => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(min-width: 768px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }));
    useRailStore.setState({ isExpanded: false });
    apiMocks.deleteSocratesSession.mockClear();
    useChatStore.setState({ identityKey:"user-1:org-1",
      projectId: "project-1",
      activeId: "chat-1",
      conversations: [
        { id: "chat-1", title: "GitHub launch summary", preview: "", timestamp: new Date().toISOString(), messageCount: 2, hasArtifacts: false, messages: [] },
        { id: "chat-2", title: "Pilot readiness", preview: "", timestamp: new Date().toISOString(), messageCount: 4, hasArtifacts: false, messages: [] }
      ]
    });
  });

  it("opens named recent chats by default on desktop Chat routes", async () => {
    render(
      <MemoryRouter initialEntries={["/chat/chat-1"]}>
        <NavRail />
      </MemoryRouter>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Collapse navigation" })).toBeInTheDocument());
    expect(screen.getByText("Your conversations")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /GitHub launch summary/ })).toHaveAttribute("href", "/chat/chat-1");
    expect(screen.getByRole("link", { name: /Pilot readiness/ })).toHaveAttribute("href", "/chat/chat-2");
    expect(screen.getByRole("button", { name: "New chat" })).toBeInTheDocument();
  });

  it("keeps every authorized conversation reachable in the expanded rail", async () => {
    const conversation = useChatStore.getState().conversations[0];
    useChatStore.setState({ conversations: Array.from({ length: 30 }, (_, index) => ({
      ...conversation, id: "chat-" + (index + 1), title: "Conversation " + (index + 1),
    })) });
    render(<MemoryRouter initialEntries={["/chat"]}><NavRail /></MemoryRouter>);
    const last = await screen.findByRole("link", { name: "Conversation 30" });
    expect(screen.getAllByRole("link")).toHaveLength(30);
    expect(last).toHaveAttribute("href", "/chat/chat-30");
    await userEvent.click(last);
    expect(useChatStore.getState().activeId).toBe("chat-30");
  });

  it.each([["another-user:org-1", "project-1"], ["user-1:org-1", "another-project"]])("never previews a different member or project's cached chats", async (identityKey, projectId) => {
    useRailStore.setState({isExpanded:true});
    useChatStore.setState({identityKey, projectId});
    render(<MemoryRouter initialEntries={["/memory"]}><NavRail /></MemoryRouter>);
    await screen.findByRole("button", {name:"Collapse navigation"});
    expect(screen.queryByRole("link",{name:/GitHub launch summary/})).not.toBeInTheDocument();
  });

  it("deletes a chat only after authoritative confirmation", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/chat/chat-1"]}>
        <NavRail />
      </MemoryRouter>
    );

    await user.click(await screen.findByRole("button", { name: "Delete chat GitHub launch summary" }));
    await waitFor(() => expect(screen.getByRole("alertdialog", { name: "Delete chat" })).toBeVisible());
    expect(apiMocks.deleteSocratesSession).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /^Delete$/ }));
    await waitFor(() => expect(apiMocks.deleteSocratesSession).toHaveBeenCalledWith("project-1", "chat-1"));
    await waitFor(() => expect(useChatStore.getState().conversations.map((conversation) => conversation.id)).toEqual(["chat-2"]));
    expect(useChatStore.getState().activeId).toBeNull();
  });

  it("revokes project chat access and clears only its drafts on a rejected delete", async () => {
    const generation = useChatStore.getState().generation;
    useChatStore.setState({drafts: {"project-1:chat-1":"private", "project-2:new":"elsewhere"}});
    apiMocks.deleteSocratesSession.mockRejectedValueOnce(new ApiError({status:403,code:"forbidden",message:"Denied"}));
    render(<MemoryRouter initialEntries={["/chat/chat-1"]}><NavRail /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "Delete chat GitHub launch summary" }));
    await userEvent.click(screen.getByRole("button",{name:"Delete"}));
    await waitFor(() => expect(useChatStore.getState().conversations).toEqual([]));
    expect(useChatStore.getState()).toMatchObject({generation:generation+1,activeId:null,drafts:{"project-2:new":"elsewhere"}});
    expect(useChatStore.getState().drafts).not.toHaveProperty("project-1:chat-1");
  });

  it("cleans a stale cached chat when the server confirms it is already absent", async () => {
    apiMocks.deleteSocratesSession.mockRejectedValueOnce(new ApiError({
      status: 404,
      code: "session_not_found",
      message: "Session not found",
    }));
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/chat/chat-1"]}>
        <NavRail />
      </MemoryRouter>
    );

    await user.click(await screen.findByRole("button", { name: "Delete chat GitHub launch summary" }));
    await user.click(await screen.findByRole("button", { name: /^Delete$/ }));

    await waitFor(() => expect(useChatStore.getState().conversations.map((conversation) => conversation.id)).toEqual(["chat-2"]));
    expect(useChatStore.getState().activeId).toBeNull();
    expect(screen.queryByText("Session not found")).not.toBeInTheDocument();
  });
});

it("offers keyboard access to named histories and confirmed deletion when the rail is collapsed", async () => {
  const user = userEvent.setup();
  const media = window.matchMedia("(min-width: 768px)");
  const match = vi.spyOn(window,"matchMedia").mockReturnValue({...media,matches:false});
  useChatStore.setState({identityKey:"user-1:org-1",projectId:"project-1",activeId:"chat-1",conversations:[
    {id:"chat-1",title:"Pilot decision",preview:"",timestamp:new Date().toISOString(),messageCount:1,hasArtifacts:false,messages:[]},
    {id:"chat-2",title:"Check pricing",preview:"",timestamp:new Date().toISOString(),messageCount:1,hasArtifacts:false,messages:[]},
  ]});
  try {
    render(<MemoryRouter initialEntries={["/chat/chat-1"]}><NavRail/></MemoryRouter>);
    const open = screen.getByRole("button",{name:"Conversation history"});
    open.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog",{name:"Conversation history"})).toBeVisible();
    expect(screen.getByRole("button",{name:"Close"})).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(open).toHaveFocus();
    await user.click(open);
    await user.click(screen.getByRole("link",{name:"Check pricing"}));
    expect(useChatStore.getState().activeId).toBe("chat-2");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(open);
    await user.click(screen.getByRole("button",{name:"Delete chat Pilot decision"}));
    await waitFor(() => expect(screen.getByRole("alertdialog",{name:"Delete chat"})).toBeVisible());
    await user.click(screen.getByRole("button",{name:"Delete"}));
    expect(apiMocks.deleteSocratesSession).toHaveBeenCalledWith("project-1","chat-1");
    expect(useChatStore.getState().conversations.map(chat=>chat.id)).toEqual(["chat-2"]);
  } finally {match.mockRestore();}
});
