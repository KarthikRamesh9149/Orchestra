import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { AppError } from "../../app/errors.js";
import { assertParsedTextSafe, consumeParsedTextBudget, MAX_PARSED_SECTIONS, MAX_PDF_PAGES, withParserTimeout } from "./file-safety.js";
import { readingOrder, type GlyphRun } from "./pdf-layout.js";
import { parseTextDocument } from "./text.js";
import type { ParsedDocument, ParsedSection } from "./types.js";

async function readPages(task: ReturnType<typeof getDocument>): Promise<ParsedDocument> {
  const pdf = await task.promise;
  if (pdf.numPages > MAX_PDF_PAGES) {
    throw new AppError(413, "PDF exceeds page safety limits", "document_pdf_page_limit_exceeded");
  }
  const sections: ParsedSection[] = [];
  const pageTexts: string[] = [];
  const pagesWithoutText: number[] = [];
  const budget = { used: 0 };
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    try {
      const viewport = page.getViewport({ scale: 1 });
      const runs: GlyphRun[] = [];
      for (const item of (await page.getTextContent()).items) {
        if (!("str" in item)) continue;
        consumeParsedTextBudget(budget, item.str);
        if (runs.length >= 200_000) {
          throw new AppError(413, "PDF page exceeds text item safety limits", "document_pdf_item_limit_exceeded");
        }
        const [a, b, c, d, x, y] = item.transform;
        const [left, top] = viewport.convertToViewportPoint(x, y);
        runs.push({
          text: item.str, x: left, y: top, width: item.width, height: item.height, eol: item.hasEOL,
          horizontal: page.rotate === 0 && item.dir === "ltr" && a > 0 && d > 0 &&
            Math.abs(b) < 0.01 && Math.abs(c) < 0.01 && [left, top, item.width, item.height].every(Number.isFinite)
        });
      }
      const blocks = readingOrder(runs, viewport.width);
      const text = blocks.map(block => block.text).join("\n\n");
      pageTexts.push(text);
      if (!text) {
        pagesWithoutText.push(pageNumber);
        continue;
      }
      const title = "Page " + pageNumber;
      // Reserve a slot per remaining physical page, even after a page with
      // hundreds of layouts or apparent headings.
      const limit = MAX_PARSED_SECTIONS - sections.length - (pdf.numPages - pageNumber);
      const parsed: ParsedSection[] = [];
      for (const block of blocks) {
        if (parsed.length > limit) break;
        const body = block.layout !== "rows" || block.text.includes("\t")
          ? [{ title, headingPath: [title], pageNumber, text: block.text }]
          : parseTextDocument(block.text).sections;
        for (const section of body) {
          const unnamed = section.headingPath.length === 1 && section.title === "Introduction";
          parsed.push({
            ...section, ...(unnamed ? { title, headingPath: [title] } : {}), pageNumber,
            metadataJson: { layout: block.layout, ...(block.column ? { column: block.column } : {}) }
          });
        }
      }
      if (parsed.length > limit) {
        sections.push({ title, headingPath: [title], pageNumber, text, metadataJson: { layout: "page" } });
      } else {
        sections.push(...parsed);
      }
    } finally {
      page.cleanup();
    }
  }
  if (!sections.length) {
    throw new AppError(422, "No readable text found. Upload a PDF with a text layer or a text export.", "document_pdf_no_text");
  }
  const text = pageTexts.join("\n\n");
  assertParsedTextSafe(text);
  return {
    text, sections,
    ...(pagesWithoutText.length ? { warning: { code: "document_pdf_pages_without_text", pagesWithoutText } } : {})
  };
}

export async function parsePdfDocument(buffer: Buffer): Promise<ParsedDocument> {
  // PDF.js may transfer its input to a worker. Never detach original bytes.
  let task: ReturnType<typeof getDocument> | undefined;
  try {
    task = getDocument({
      data: new Uint8Array(buffer), verbosity: 0, isEvalSupported: false, useWorkerFetch: false,
      useSystemFonts: false, disableFontFace: true, disableAutoFetch: true
    });
    return await withParserTimeout(readPages(task), "PDF parsing");
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(422, "PDF could not be parsed. Upload a valid exported PDF file.", "document_pdf_parse_failed");
  } finally {
    await task?.destroy().catch(() => undefined);
  }
}
