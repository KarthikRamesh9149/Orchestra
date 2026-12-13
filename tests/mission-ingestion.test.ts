import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { parsePdfDocument } from "../src/lib/parsers/pdf.js";
import { parseTextDocument } from "../src/lib/parsers/text.js";
import { chunkText } from "../src/lib/retrieval/chunking.js";

async function pdf(pages: string[]) {
  const document = await PDFDocument.create();
  for (const text of pages) {
    const page = document.addPage();
    if (text) page.drawText(text, { x: 48, y: 700, size: 12 });
  }
  return Buffer.from(await document.save());
}

describe("location-preserving ingestion", () => {
  it("retains physical page numbers across blank pages and never joins unrelated page claims", async () => {
    const bytes = await pdf(["Draft limit 900", "", "Revised limit 135"]);
    const original = Buffer.from(bytes);
    const parsed = await parsePdfDocument(bytes);
    expect(parsed.sections.map(s => [s.pageNumber, s.text])).toEqual([[1, "Draft limit 900"], [3, "Revised limit 135"]]);
    expect(parsed.text).not.toMatch(/--\s*\d+\s+of\s+\d+\s*--/);
    expect(bytes).toEqual(original);
  });

  it("reports a PDF without readable text instead of indexing synthetic page counters", async () => {
    await expect(parsePdfDocument(await pdf(["", ""]))).rejects.toMatchObject({ statusCode: 422, code: "document_pdf_no_text" });
  });

  it("preserves headings inside fenced source as code including shorter embedded fences", () => {
    const parsed = parseTextDocument("# Configuration\n~~~~sh\n# only a comment\n~~~\n# another\n~~~~\n## Retries\nThree attempts");
    expect(parsed.sections.map(s => s.headingPath)).toEqual([["Configuration"], ["Configuration", "Retries"]]);
    expect(parsed.sections[0]?.text).toContain("# only a comment\n~~~\n# another");
  });

  it("keeps original indentation, table rows and line breaks inside overlapping windows", () => {
    const input = "alpha\n  beta\tgamma\n | 10 | 20 |";
    const chunks = chunkText({ content: input, documentTitle: "Spec", kind: "reference", headingPath: ["Settings"],
      pageNumber: 2, chunkSize: 4, overlapSize: 1 });
    expect(chunks.map(c => c.content)).toEqual(["alpha\n  beta\tgamma\n |", "| 10 | 20", "20 |"]);
  });
});
