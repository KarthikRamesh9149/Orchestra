export interface ParsedSection {
  title: string;
  headingPath: string[];
  pageNumber: number | null;
  text: string;
  metadataJson?: Record<string, unknown>;
}

export interface ParsedDocument {
  text: string;
  sections: ParsedSection[];
  warning?: { code: "document_pdf_pages_without_text"; pagesWithoutText: number[] };
}
