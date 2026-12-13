import { beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeLineage } from "../src/lib/retrieval/lineage.js";
import { searchAuthorizedAlternateChunks, searchAuthorizedSparseChunks } from "../src/lib/retrieval/sparse/postgres.js";
import { SocratesService } from "../src/modules/socrates/service.js";

vi.mock("../src/lib/retrieval/sparse/postgres.js", () => ({
  searchAuthorizedSparseChunks: vi.fn(), searchAuthorizedAlternateChunks: vi.fn()
}));
vi.mock("../src/lib/retrieval/lineage.js", async original => ({
  ...await original<typeof import("../src/lib/retrieval/lineage.js")>(), authorizeLineage: vi.fn()
}));

const question = 'Compare documents "Harbor Ledger" and "Ledger Harbor" for zircon.';
const named = (id: string, title: string) => ({ id, title, currentVersionId: "v-" + id,
  ref: { kind: "document_identity", id, hash: "identity-" + id } });
const first = named("a", "Harbor Ledger"), second = named("b", "Ledger Harbor");
const scope = { projectId: "project", actorUserId: "reader", documentIds: ["a", "b"], query: question,
  reserveDocumentMatches: true };
function chunk(document: ReturnType<typeof named>, id: string, content = "Zircon requires review.") {
  return { id, content, parseRevision: 1, documentVersionId: document.currentVersionId,
    documentVersion: { id: document.currentVersionId, status: "ready", document, parseRevision: 1 } };
}

function fixture(documents = [first, second]) {
  const rows = [chunk(second, "short"), ...Array.from({ length: 99 }, (_, i) => chunk(first, "long-" + i))];
  const findMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
    rows.filter(row => where.id.in.includes(row.id)));
  const service = Object.assign(Object.create(SocratesService.prototype), {
    prisma: { documentChunk: { findMany } },
    env: { SOCRATES_SPARSE_RETRIEVAL: true, OPENAI_EMBEDDING_MODEL: "mock" },
    findSocratesV1ExplicitDocumentScope: vi.fn(async () => documents),
    cachedV1Evidence: vi.fn(() => { throw new Error("Unexpected recent evidence"); }),
    findSocratesV1DocumentEvidenceIds: vi.fn(() => { throw new Error("Unexpected legacy lookup"); })
  });
  const read = (query = question, sparse = true) =>
    service.findSocratesV1DocumentEvidence("project", query, sparse, "reader") as Promise<typeof rows>;
  return { rows, read, findMany, service };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(authorizeLineage).mockImplementation(async (_db, _project, _actor, groups) => groups.map(Boolean));
  vi.mocked(searchAuthorizedAlternateChunks).mockResolvedValue({ ranked: [], recent: [] });
});

describe("named document comparison shortlists", () => {
  it("requests one joint ranking and keeps its last document in the first two evidence slots", async () => {
    const { read, findMany } = fixture();
    const ids = [...Array.from({ length: 99 }, (_, i) => "long-" + i), "short"];
    vi.mocked(searchAuthorizedSparseChunks).mockResolvedValue({ status: "ready", hits: ids.map(id => ({ id, score: 1 })) });
    const result = await read();
    expect(searchAuthorizedSparseChunks).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...scope, limit: 100 });
    expect(searchAuthorizedAlternateChunks).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(result.map(row => row.id)).toEqual(["long-0", "short", ...ids.slice(1, 7)]);
    expect(authorizeLineage).toHaveBeenCalledWith(expect.anything(), "project", "reader", expect.arrayContaining([[
      { kind: "document_chunk", id: "short", revision: 1, hash: "v-b" }, second.ref
    ]]));
  });

  it.each(["pending", "direct", "empty"])("reserves the same sides in %s text lookup without recent padding", async path => {
    const { read } = fixture();
    vi.mocked(searchAuthorizedSparseChunks).mockResolvedValue(path === "pending"
      ? { status: "incomplete" } : { status: "ready", hits: [] });
    vi.mocked(searchAuthorizedAlternateChunks).mockResolvedValue({
      ranked: [...Array.from({ length: 47 }, (_, i) => "long-" + i), "short"], recent: []
    });
    const result = await read(question, path !== "direct");
    expect(searchAuthorizedSparseChunks).toHaveBeenCalledTimes(path === "direct" ? 0 : 1);
    expect(searchAuthorizedAlternateChunks).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      { ...scope, method: "text", includeRecent: false });
    expect(result.slice(0, 2).map(row => row.id)).toEqual(["long-0", "short"]);
  });

  it.each([
    { query: "Compare documents and Slack", documents: [] },
    { query: "Compare Harbor Ledger against Slack", documents: [first] },
    { query: "Summarize Harbor Ledger and Ledger Harbor", documents: [first, second] },
    { query: 'Read files "Comparison Guide" and "Ledger Harbor"', documents: [named("a", "Comparison Guide"), second] }
  ])("leaves ordinary SQL unchanged for $query", async ({ query, documents }) => {
    const { read } = fixture(documents);
    vi.mocked(searchAuthorizedSparseChunks).mockResolvedValue({ status: "incomplete" });
    await read(query);
    expect(vi.mocked(searchAuthorizedSparseChunks).mock.calls[0]![1]).not.toHaveProperty("reserveDocumentMatches");
    expect(vi.mocked(searchAuthorizedAlternateChunks).mock.calls[0]![1]).not.toHaveProperty("reserveDocumentMatches");
  });

  it("preserves strict identifiers and never widens a definitive miss", async () => {
    const { read } = fixture();
    const query = 'Contrast documents "Harbor Ledger" and "Ledger Harbor" for QA-17.';
    vi.mocked(searchAuthorizedSparseChunks).mockResolvedValue({ status: "ready", hits: [] });
    expect(await read(query)).toEqual([]);
    expect(searchAuthorizedSparseChunks).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      { ...scope, query, requiredIdentifiers: ["qa-17"], limit: 100 });
    expect(searchAuthorizedAlternateChunks).not.toHaveBeenCalled();
  });

  it("does not count a stale reserved hit toward comparison coverage", async () => {
    const { read, rows, service } = fixture();
    rows[0]!.documentVersion.parseRevision++;
    vi.mocked(searchAuthorizedSparseChunks).mockResolvedValue({ status: "incomplete" });
    vi.mocked(searchAuthorizedAlternateChunks).mockResolvedValue({ ranked: ["long-0", "short"], recent: [] });
    const selected = await read();
    expect(selected.map(row => row.id)).toEqual(["long-0"]);
    const missing = service.missingComparisonSource(service.comparisonSources(question, [first, second]),
      selected.map(row => service.socratesV1FromDocumentChunk(row)), new Set(["documents"]), {}, 2);
    expect(missing).toContain("Ledger Harbor");
  });

  it("rejects a changed grant after loading the reserved passage", async () => {
    const { read } = fixture();
    vi.mocked(searchAuthorizedSparseChunks).mockResolvedValue({ status: "ready", hits: [{ id: "short", score: 1 }] });
    vi.mocked(authorizeLineage).mockResolvedValue([false]);
    await expect(read()).rejects.toMatchObject({ code: "source_access_changed" });
    expect(searchAuthorizedAlternateChunks).not.toHaveBeenCalled();
  });
});
