import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prefetchPrimaryRoute } from "./prefetch";
import "../desktop";

const settings = vi.hoisted(() => ({
  getIntegrationsList: vi.fn(),
  getWorkspace: vi.fn(),
  getMembersList: vi.fn(),
  listWorkspaceInvites: vi.fn(),
  getProfile: vi.fn(),
  getSessions: vi.fn(),
  getLinkedAccounts: vi.fn(),
  getAppearancePreference: vi.fn(),
}));

const memoryReads = vi.hoisted(() => ({
  getDocs: vi.fn(), listCommunicationConnectors: vi.fn(), getCommunicationThreads: vi.fn(), getCommunicationReadiness: vi.fn()
}));
const inboxRead = vi.hoisted(() => vi.fn());
vi.mock("../api", () => memoryReads);
vi.mock("../api/truthInbox", () => ({ getTruthInbox: inboxRead }));
vi.mock("../../pages/MemoryTimelinePage", () => ({ default: () => null }));
vi.mock("../../pages/TruthInboxPage", () => ({ default: () => null }));
const deliveryRead = vi.hoisted(() => vi.fn());
vi.mock("../api/delivery", () => ({ getDeliveryOverview: deliveryRead }));
vi.mock("../../pages/DeliveryPage", () => ({ default: () => null }));
vi.mock("../api/settings", () => settings);
vi.mock("../../pages/SettingsPage", () => ({ default: () => null }));

beforeEach(() => {
  vi.useFakeTimers();
  for (const read of Object.values(settings)) read.mockResolvedValue([]);
  delete window.orchestra;
  delete window.orchestraShared;
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete window.orchestra;
  delete window.orchestraShared;
});

function setRuntime(runtime: "local" | "shared" | "browser") {
  if (runtime === "local") {
    window.orchestra = {
      status: async () => ({ state: "ready", message: "" }),
      bootstrap: async () => ({ ok: true }),
      completeOnboarding: async () => ({ ok: true }),
    };
  } else if (runtime === "shared") {
    window.orchestraShared = {
      connection: { id: "server", name: "Shared", origin: "https://example.test", serverId: "server" },
      close: async () => {},
      copyText: async () => ({ ok: true }),
    };
  }
}

describe("Settings route prefetch", () => {
  it.each([
    { runtime: "local", canManage: true },
    { runtime: "shared", canManage: true },
    { runtime: "browser", canManage: true },
    { runtime: "local", canManage: false },
    { runtime: "shared", canManage: false },
    { runtime: "browser", canManage: false },
  ] as const)("$runtime, canManage=$canManage defers membership reads to the active panel", async ({ runtime, canManage }) => {
    setRuntime(runtime);
    const projectId = `project-${runtime}-${canManage}`;

    await prefetchPrimaryRoute("/settings", projectId, canManage);

    expect(settings.getIntegrationsList).toHaveBeenCalledExactlyOnceWith(projectId);
    for (const read of [settings.getWorkspace, settings.getMembersList, settings.listWorkspaceInvites]) {
      expect(read).not.toHaveBeenCalled();
    }
    for (const read of [settings.getProfile, settings.getSessions, settings.getLinkedAccounts, settings.getAppearancePreference]) {
      expect(read).toHaveBeenCalledExactlyOnceWith();
    }
  });

  it("reuses a pending warm-up across Settings query strings", async () => {
    const first = prefetchPrimaryRoute("/settings?tab=profile", "deduplicated-project", true);
    const second = prefetchPrimaryRoute("/settings?tab=team", "deduplicated-project", true);

    expect(second).toBe(first);
    await first;
    expect(settings.getIntegrationsList).toHaveBeenCalledOnce();
    expect(settings.getMembersList).not.toHaveBeenCalled();
    expect(settings.listWorkspaceInvites).not.toHaveBeenCalled();
  });
});

it("warms Memory and Inbox code without reading protected data", async () => {
  await prefetchPrimaryRoute("/memory", "memory-project", true);
  await prefetchPrimaryRoute("/truth-inbox", "inbox-project", true);
  for (const read of [...Object.values(memoryReads), inboxRead]) expect(read).not.toHaveBeenCalled();
});

it("prefetches Delivery without reading protected project data", async () => {
  await prefetchPrimaryRoute("/delivery", "delivery-project", true);
  expect(deliveryRead).not.toHaveBeenCalled();
});
