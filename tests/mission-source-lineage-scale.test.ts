import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { readLineage, authorizeLineage, sealProjectLineage, sealSourcePackageLineage, type LineageRef } from "../src/lib/retrieval/lineage.js";

const project = "local-project";
const hash = "a".repeat(64);
const refs = (count: number): LineageRef[] => Array.from({ length: count }, (_, i) => ({
  kind: "document_version", id: `version-${i}`, hash, revision: 1
}));
const receipt = (pins: LineageRef[]) => ({ __lineage: { v: 1, refs: pins } });

function store(pins: LineageRef[]) {
  const pages: number[] = [];
  const hidden = new Set<string>();
  const db = {
    project: { findUnique: async () => ({ orgId: "org" }) },
    projectMember: { findFirst: async () => ({ projectRole: "manager", project: { orgId: "org" } }) },
    artifactVersion: { findMany: async () => [{
      id: "package", payloadJson: receipt(pins), status: "accepted", artifactType: "source_package"
    }] },
    documentVersion: { findMany: async ({ where }: { where: { projectId: string; id: { in: string[] } } }) => {
      expect(where.projectId).toBe(project);
      pages.push(where.id.in.length);
      return where.id.in.map(id => ({
        id, document: { currentVersionId: hidden.has(id) ? "replacement" : id },
        parseRevision: 1, checksumSha256: hash, sourceLabel: "uploaded", lineageJson: null
      }));
    } }
  } as unknown as PrismaClient;
  return { db, pages, hidden };
}

describe("Large source packages", () => {
  it("pins all 10,003 versions, checks every page on each read and denies a late withdrawn document", async () => {
    const pins = refs(10_003);
    const { db, pages, hidden } = store(pins);
    const sealed = await sealProjectLineage(db, project, pins);
    expect(sealed.refs).toHaveLength(pins.length);
    expect(readLineage({ __lineage: sealed })).toHaveLength(pins.length);
    const read = () => authorizeLineage(db, project, "member", [[{ kind: "artifact", id: "package" }]]);
    expect(await read()).toEqual([true]);
    hidden.add("version-10002");
    expect(await read()).toEqual([false]);
    await expect(sealProjectLineage(db, project, pins)).rejects.toMatchObject({ code: "source_access_changed" });
    hidden.clear();
    pins[9777].hash = "b".repeat(64);
    expect(await read()).toEqual([false]);
    pins[9777].hash = hash;
    pins[9777].revision = 2;
    expect(await read()).toEqual([false]);
    expect(Math.max(...pages)).toBeLessThanOrEqual(512);
  });

  it("reserves the full downstream publication path before accepting a package", async () => {
    const pins = refs(16_379);
    const { db, pages } = store(pins);
    expect(() => sealSourcePackageLineage(db, project, null, pins)).toThrowError(/publication limit/);
    expect(pages).toHaveLength(0);
    pins.pop();
    expect((await sealSourcePackageLineage(db, project, null, pins)).refs).toHaveLength(16_378);
    const graph = refs(8187).map(ref => ({ kind: ref.kind, id: ref.id }));
    await expect(sealSourcePackageLineage(db, project, null, graph)).rejects.toMatchObject({ code: "source_access_changed" });
  });

  it("keeps the normal graph limit, refuses unpinned expansion and caps even complete document manifests", async () => {
    const excessive = refs(16_385);
    expect(readLineage(receipt(excessive))).toBeNull();
    const { db, pages } = store([]);
    await expect(sealProjectLineage(db, project, excessive)).rejects.toMatchObject({ code: "source_access_changed" });
    expect(pages).toHaveLength(0);
    for (const pin of [{ kind: "artifact" }, { revision: undefined }, { hash: "short" }]) {
      const ordinary = refs(8193).map(ref => ({ ...ref, ...pin }));
      expect(readLineage(receipt(ordinary.slice(0, 8192)))).toHaveLength(8192);
      expect(readLineage(receipt(ordinary))).toBeNull();
      await expect(sealProjectLineage(db, project, ordinary)).rejects.toMatchObject({ code: "source_access_changed" });
    }
    expect(pages).toHaveLength(0);
  });
});
