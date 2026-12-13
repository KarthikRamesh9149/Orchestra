import { beforeEach, describe, expect, it, vi } from "vitest";
import { actOnTruthInboxItem, getTruthChangePacket, getTruthInbox } from "./api/truthInbox";
import { getDecisionDeliveryTrace } from "./api/delivery";

const apiJson = vi.fn();
vi.mock("./api/client", async (original) => ({
  ...await original<typeof import("./api/client")>(), apiJson: (...args: unknown[]) => apiJson(...args)
}));

describe("Truth Inbox API", () => {
  beforeEach(() => apiJson.mockReset());

  it("gets current queue permissions with cursor filters, bypassing cached results", async () => {
    apiJson.mockResolvedValue({ items: [] });
    await getTruthInbox("project-1", { category: "spec_drift", status: "active", owner: "me", cursor: "next-page", limit: 25 });
    expect(apiJson).toHaveBeenCalledExactlyOnceWith("/v1/projects/project-1/truth-inbox?category=spec_drift&status=active&owner=me&cursor=next-page&limit=25", { signal: undefined, cache:"no-store" });
  });

  it("encodes cross-source item ids and preserves structured action input", async () => {
    apiJson.mockResolvedValue({ item: null });
    await actOnTruthInboxItem("project-1", "suggestion:sug signal", "request_clarification", { note: "Which launch is affected?", reviewedDigest: "a".repeat(64), stateDigest: "b".repeat(64) });
    expect(apiJson).toHaveBeenCalledWith(
      "/v1/projects/project-1/truth-inbox/suggestion%3Asug%20signal/actions/request_clarification",
      { method: "POST", body: JSON.stringify({ note: "Which launch is affected?", reviewedDigest: "a".repeat(64), stateDigest: "b".repeat(64) }) }
    );
  });

  it("reloads the packet and trace without reusing a cached decision or access grant", async () => {
    apiJson.mockResolvedValue({ id: "packet-1" });
    await getTruthChangePacket("project-1", "proposal:change one");
    expect(apiJson).toHaveBeenCalledExactlyOnceWith("/v1/projects/project-1/truth-inbox/proposal%3Achange%20one/packet", { signal: undefined, cache:"no-store" });
    const controller = new AbortController();
    await getDecisionDeliveryTrace("project-1", "proposal:change one", controller.signal);
    expect(apiJson).toHaveBeenLastCalledWith("/v1/projects/project-1/delivery/traces/proposal%3Achange%20one", {signal:controller.signal,cache:"no-store"});
  });

  it.each(["accept","reject","defer","assign_owner","request_clarification"] as const)("binds %s to the reviewed revision", async action => {
    const reviewedDigest = "f".repeat(64);
    await expect(actOnTruthInboxItem("project-1","proposal:p1",action)).rejects.toMatchObject({status:409,code:"proposal_state_changed"});
    await expect(actOnTruthInboxItem("project-1","proposal:p1",action,{reviewedDigest:"bad"})).rejects.toMatchObject({status:409});
    expect(apiJson).not.toHaveBeenCalled();
    const editable = action === "request_clarification" || action === "assign_owner";
    if (editable) {
      for (const stateDigest of [undefined, "bad"]) {
        await expect(actOnTruthInboxItem("project-1", "proposal:p1", action, { reviewedDigest, stateDigest }))
          .rejects.toMatchObject({ status: 409, code: "truth_inbox_edit_conflict" });
      }
    }
    const binding = editable ? { reviewedDigest, stateDigest: "e".repeat(64) } : { reviewedDigest };
    await actOnTruthInboxItem("project-1","proposal:p1",action,binding);
    expect(apiJson).toHaveBeenCalledExactlyOnceWith(`/v1/projects/project-1/truth-inbox/proposal%3Ap1/actions/${action}`,
      {method:"POST",body:JSON.stringify(binding)});
  });

  it("omits blank optional reasons while retaining a deliberate dismissal reason", async () => {
    const reviewedDigest = "9".repeat(64);
    await expect(actOnTruthInboxItem("project-1", "suggestion:p1", "dismiss", {}))
      .rejects.toMatchObject({ status: 409, code: "truth_inbox_state_changed" });
    expect(apiJson).not.toHaveBeenCalled();
    await actOnTruthInboxItem("project-1","suggestion:p1","dismiss",{note:"  ", reviewedDigest});
    await actOnTruthInboxItem("project-1","suggestion:p1","dismiss",{note:"Duplicate signal", reviewedDigest});
    expect(apiJson.mock.calls.map(([,init])=>JSON.parse(init.body))).toEqual([{ reviewedDigest }, {note:"Duplicate signal", reviewedDigest}]);
  });
});
