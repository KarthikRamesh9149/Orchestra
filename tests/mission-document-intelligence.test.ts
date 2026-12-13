import { describe, expect, it } from "vitest";
import { PDFDocument, rgb } from "pdf-lib";
import { left, longRecords, markdown, right, syntheticDocuments } from "./fixtures/mission-documents.js";
import { parseCsvDocument } from "../src/lib/parsers/csv.js";
import { parseDocxDocument } from "../src/lib/parsers/docx.js";
import { MAX_PDF_PAGES } from "../src/lib/parsers/file-safety.js";
import { parsePdfDocument } from "../src/lib/parsers/pdf.js";
import { readingOrder, type GlyphRun } from "../src/lib/parsers/pdf-layout.js";
import { parseTextDocument } from "../src/lib/parsers/text.js";
import { parseXlsxDocument } from "../src/lib/parsers/xlsx.js";
import { chunkText, MAX_CHUNK_CHARS } from "../src/lib/retrieval/chunking.js";

const examples = syntheticDocuments();
const context = { documentTitle: "Instructions", kind: "reference", headingPath: ["Requests", "Controls"], pageNumber: 11 };

function assertRanges(content: string, chunks: ReturnType<typeof chunkText>) {
  let start = -1;
  let end = 0;
  for (const chunk of chunks) {
    expect(chunk.charStart).toBeGreaterThan(start);
    expect(chunk.charEnd).toBeGreaterThan(end);
    expect(content.slice(end, chunk.charStart).trim()).toBe("");
    expect(chunk.content).toBe(content.slice(chunk.charStart, chunk.charEnd));
    expect(chunk.content.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(chunk.content).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    expect(chunk.contextualContent.endsWith(chunk.content)).toBe(true);
    expect(chunk.contextualContent).toContain("Heading: Requests > Controls / Page: 11");
    start = chunk.charStart;
    end = chunk.charEnd;
  }
  expect(content.slice(end).trim()).toBe("");
}

describe("document layout and source identity", () => {
  it("separates alternating columns, keeping a heading above both on the original physical page", async () => {
    const { columns } = await examples;
    const copy = Buffer.from(columns);
    const parsed = await parsePdfDocument(columns);
    expect(parsed.sections.map(s => s.text)).toEqual(["Operating instructions", left.join("\n"), right.join("\n")]);
    expect(parsed.sections.map(s => s.pageNumber)).toEqual([1, 1, 1]);
    expect(parsed.sections.map(s => s.metadataJson?.column)).toEqual([undefined, 1, 2]);
    expect(columns).toEqual(copy);
  });

  it("keeps numeric tables in row order, with no cell values fabricated", async () => {
    const table = await parsePdfDocument((await examples).tables);
    expect(table.text.split("\n")).toEqual([
      "Region\tCount\tRate", "West\t102\t30%", "North\t24\t10%", "South\t83\t21%",
      "Reserve\t230", "Renewal\t713", "Credit\t809", "Net\t310"
    ]);
  });

  it("extracts visible labels from a real vector diagram without inventing graph relationships", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    page.drawText("Approval flow", { x: 32, y: 740, size: 16 });
    for (const [i, label] of ["Draft", "Review", "Accepted"].entries()) {
      const x = 30 + 190 * i;
      page.drawRectangle({ x, y: 550, width: 115, height: 60, borderColor: rgb(0, 0, 0), borderWidth: 1 });
      page.drawText(label, { x: x + 10, y: 575, size: 12 });
      if (i < 2) {
        page.drawLine({ start: { x: x + 115, y: 580 }, end: { x: x + 190, y: 580 }, thickness: 2 });
        page.drawLine({ start: { x: x + 183, y: 574 }, end: { x: x + 190, y: 580 }, thickness: 2 });
      }
    }
    const result = await parsePdfDocument(Buffer.from(await pdf.save()));
    expect(result.text).toBe("Approval flow\nDraft\tReview\tAccepted");
    expect(result.sections.map(s => s.pageNumber)).toEqual([1]);
  });

  it("keeps source-stream order for rotated or right-to-left text", () => {
    const run: GlyphRun = { text: "first", x: 80, y: 400, width: 20, height: 11, eol: true, horizontal: false };
    expect(readingOrder([run, { ...run, text: "second", y: 100 }], 600)).toEqual([
      { layout: "stream", text: "first\nsecond" }
    ]);
  });

  it("flags only pages without a text layer and rejects an image-only PDF", async () => {
    const { pages, image } = await examples;
    const parsed = await parsePdfDocument(pages);
    expect(parsed.sections.map(s => s.pageNumber)).toEqual([1, 3]);
    expect(parsed.warning).toEqual({ code: "document_pdf_pages_without_text", pagesWithoutText: [2, 4] });
    await expect(parsePdfDocument(image)).rejects.toMatchObject({ code: "document_pdf_no_text" });
  });

  it("enforces the physical page limit even when every page has no text", async () => {
    const pdf = await PDFDocument.create();
    for (let i = 0; i <= MAX_PDF_PAGES; i++) pdf.addPage();
    await expect(parsePdfDocument(Buffer.from(await pdf.save()))).rejects.toMatchObject({
      code: "document_pdf_page_limit_exceeded", statusCode: 413
    });
  });

  it("retains Word heading ancestry and table rows without rendering HTML", async () => {
    const word = await parseDocxDocument((await examples).docx);
    expect(word.sections.map(s => s.headingPath)).toEqual([["Procurement"], ["Procurement", "Coverage"]]);
    expect(word.sections[1].text).toBe("Region\tUnits\nEvergreen\t62");
  });

  it("respects skipped heading levels, setext, code comments, and long titles", () => {
    const parsed = parseTextDocument(markdown);
    expect(parsed.sections.map(s => s.headingPath)).toEqual([
      ["Procurement"], ["Procurement", "Quotes"], ["Procurement", "Supplier"], ["Procurement", "Coverage"]
    ]);
    expect(parsed.sections[2].text).toContain("    # an indented code comment");
    expect(parsed.sections[2].text).toContain("~~~js\n# a fenced code comment\n~~~");
    const long = "Long ".repeat(90) + "tail";
    const child = parseTextDocument("### " + long + "\nBody").sections[0];
    expect(child.headingPath).toHaveLength(1);
    expect(child.title.length).toBeLessThanOrEqual(200);
    expect(child.text).toContain(long);
  });

  it("keeps a self-closing worksheet cell empty, a trailing column and sparse source row IDs", async () => {
    const section = (await parseXlsxDocument((await examples).xlsx)).sections[1];
    expect(section.metadataJson).toMatchObject({ sourceType: "xlsx", sheetName: "Suppliers", headerRow: 3, sourceRows: [9, 14] });
    expect(section.text).toContain("Office: (blank) | Count: 417");
    expect(section.text).toContain("Column 4: 506");
  });

  it("counts CSV records, including empty records, independently of quoted newlines", async () => {
    const section = parseCsvDocument((await examples).csv).sections[1];
    expect(section.metadataJson).toMatchObject({ sourceType: "csv", headerRow: 1, sourceRows: [2, 4] });
    expect(section.text).toContain("Note: line one line two");
    expect(parseCsvDocument(Buffer.from("id\n1,added")).sections[1].text).toContain("Column 2: added");
  });

  it.each(Object.entries(longRecords()))("anchors all %s chunks as exact parent spans", (_, set) => {
    const content = set.records.join(set.join);
    const chunks = chunkText({ ...context, content });
    assertRanges(content, chunks);
    expect(set.records.filter(record => !chunks.some(chunk => chunk.content.includes(record)))).toHaveLength(0);
    if (set.join.includes("\n")) for (const chunk of chunks.slice(0, -1)) expect(content[chunk.charEnd]).toBe("\n");
  });

  it("locates identical passages by offset and bounds unbroken tokens without splitting surrogate pairs", () => {
    const content = "one identical claim. ".repeat(2000);
    assertRanges(content, chunkText({ ...context, content }));
    const token = "x" + "🟩".repeat(MAX_CHUNK_CHARS * 2);
    const slices = chunkText({ ...context, content: token });
    assertRanges(token, slices);
    expect(slices.map(s => s.content).join("")).toBe(token);
  });

  it("never re-emits a previous suffix when the next word nearly fills the whole window", () => {
    const content = "word ".repeat(49) + "word\n" + "x".repeat(8000) + " " + "x".repeat(210);
    assertRanges(content, chunkText({ ...context, content, chunkSize: 50, overlapSize: 25 }));
  });

  it("advances across sparse whitespace and adversarial overlap values", () => {
    const content = "alpha ".repeat(32) + " ".repeat(MAX_CHUNK_CHARS + 10) + "beta\n" + "x".repeat(MAX_CHUNK_CHARS + 5) + " tail";
    for (const [chunkSize, overlapSize] of [[0, 3], [1, 999], [50, NaN], [500, Infinity], [-1, -1]]) {
      assertRanges(content, chunkText({ ...context, content, chunkSize, overlapSize }));
    }
    expect(chunkText({ ...context, content: "\n\t " })).toHaveLength(0);
  });
});
