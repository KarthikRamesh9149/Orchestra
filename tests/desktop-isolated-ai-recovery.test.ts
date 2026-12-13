import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error The standalone qualification script has no TypeScript declarations.
import { durableResearchClaim, parseRecoveryArgs, preservedEarlierMessages } from "../scripts/desktop/qualify-isolated-ai-recovery.mjs";

describe("isolated AI recovery pure helpers", () => {
  describe("durableResearchClaim", () => {
    const before = { jobs: [{ id: "job", runId: "run", status: "queued", attempts: 0 }],
      runs: [{ id: "run", status: "queued", resultsHash: null, leaseOwnerPresent: false }], completionAudits: 2 };
    const after = { jobs: [{ ...before.jobs[0], status: "running", attempts: 1, leaseUntil: 200 }],
      runs: [{ ...before.runs[0], status: "running", leaseOwnerPresent: true, leaseExpiresAt: 500, errorPresent: false }],
      completionAudits: 2 };
    it("requires both live leases, the matching first attempt and no partial publication", () => {
      const check = (state: object) => durableResearchClaim(before, state, "job", "run", 100);
      expect(check(after)).toBe(true);
      for (const patch of [{ status: "queued" }, { attempts: 2 }, { runId: "other" }, { leaseUntil: 100 }]) {
        expect(check({ ...after, jobs: [{ ...after.jobs[0], ...patch }] })).toBe(false);
      }
      for (const patch of [{ id: "other" }, { status: "queued" }, { leaseOwnerPresent: false }, { leaseExpiresAt: 100 },
        { resultsHash: "partial" }, { errorPresent: true }]) {
        expect(check({ ...after, runs: [{ ...after.runs[0], ...patch }] })).toBe(false);
      }
      expect(check({ ...after, completionAudits: 3 })).toBe(false);
      expect(durableResearchClaim(after, after, "job", "run", 100)).toBe(false);
    });
  });

  describe("parseRecoveryArgs", () => {
    it("defaults only to this checkout's absolute build paths", () => {
      const repository = fileURLToPath(new URL("..", import.meta.url));
      const options = parseRecoveryArgs([]);

      expect(options).toEqual({
        bundle: resolve(repository, ".desktop/runtime"),
        dist: resolve(repository, "dist")
      });
      expect(Object.values(options).every(value => isAbsolute(value as string))).toBe(true);
    });

    it("accepts each supported absolute build path in either order", () => {
      expect(parseRecoveryArgs([
        "--backend-dist", "/private/tmp/synthetic build/dist",
        "--bundle", "/private/tmp/synthetic build/runtime/../runtime"
      ])).toEqual({
        bundle: "/private/tmp/synthetic build/runtime",
        dist: "/private/tmp/synthetic build/dist"
      });
    });

    it.each([
      ["--profile", "/private/tmp/existing-profile"],
      ["--key-file", "/private/tmp/provider.env"],
      ["--database-url", "/private/tmp/database"],
      ["--provider", "/private/tmp/provider"],
      ["--bundle", "relative/runtime"],
      ["--backend-dist", "~/dist"],
      ["--bundle"],
      ["--backend-dist", ""],
      ["--bundle", "/private/tmp/runtime", "--bundle", "/private/tmp/other"],
      ["--backend-dist", "/private/tmp/dist", "--backend-dist", "/private/tmp/other"],
      ["--bundle", "/private/tmp/runtime", "extra"],
      ["--bundle=/private/tmp/runtime"]
    ])("rejects unsupported, incomplete, repeated or nonabsolute arguments: %j", (...argv) => {
      expect(() => parseRecoveryArgs(argv)).toThrow("Only absolute --bundle and --backend-dist arguments are allowed.");
    });
  });

  describe("preservedEarlierMessages", () => {
    const earlier = [
      { id: "user-1", sessionId: "session-1", role: "user", content: "Synthetic question", responseStatus: "completed" },
      { id: "assistant-1", sessionId: "session-1", role: "assistant", content: "Synthetic cited answer [E1]", responseStatus: "completed", payloadHash: "original-payload" }
    ];

    it("allows appended turns and reordered rows while requiring unchanged earlier messages", () => {
      const before = structuredClone(earlier);
      const after = [
        structuredClone(earlier[1]),
        structuredClone(earlier[0]),
        { id: "user-2", content: "Synthetic follow-up" },
        { id: "assistant-2", content: "Response stopped.", responseStatus: "failed", cancelled: true }
      ];

      expect(preservedEarlierMessages(before, after)).toBe(true);
      expect(before).toEqual(earlier);
      expect(after).toHaveLength(4);
    });

    it("rejects removal or replacement even when total message count is preserved", () => {
      expect(preservedEarlierMessages(earlier, [earlier[0]])).toBe(false);
      expect(preservedEarlierMessages(earlier, [earlier[0], { ...earlier[1], id: "replacement" }])).toBe(false);
    });

    it.each([
      { content: "Overwritten answer" },
      { responseStatus: "failed" },
      { payloadHash: "changed-citations" },
      { sessionId: "different-session" },
      { cancelled: true }
    ])("rejects changed persisted evidence: %j", patch => {
      expect(preservedEarlierMessages(earlier, [earlier[0], { ...earlier[1], ...patch }])).toBe(false);
    });

    it("accepts an empty baseline without claiming any earlier-turn coverage", () => {
      expect(preservedEarlierMessages([], [])).toBe(true);
      expect(preservedEarlierMessages([], earlier)).toBe(true);
    });
  });
});
