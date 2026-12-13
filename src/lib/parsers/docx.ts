import mammoth from "mammoth";
import { AppError } from "../../app/errors.js";
import { parseTextDocument } from "./text.js";
import { assertDocxZipContentSafe, assertParsedTextSafe, consumeParsedTextBudget, withParserTimeout } from "./file-safety.js";

type WordNode = {
  type: string;
  children?: WordNode[];
  value?: string;
  styleId?: string;
  styleName?: string;
};

function renderWordText(root: WordNode) {
  const budget = { used: 0 };
  const output: string[] = [];
  let nodes = 0;
  const emit = (value: string) => {
    consumeParsedTextBudget(budget, value);
    output.push(value);
  };
  const visit = (node: WordNode, depth: number, inCell: boolean) => {
    if (depth > 64 || ++nodes > 500_000) {
      throw new AppError(413, "DOCX exceeds structural limits", "document_docx_structure_limit_exceeded");
    }
    if (node.type === "text") return emit(node.value ?? "");
    if (node.type === "tab") return emit("\t");
    if (node.type === "break") return emit(inCell ? " " : "\n");
    if (node.type === "paragraph" && !inCell) {
      const style = /^heading\s*([1-6])$/i.exec(node.styleId ?? "") ?? /^heading\s*([1-6])$/i.exec(node.styleName ?? "");
      if (style) emit("#".repeat(Number(style[1])) + " ");
    }
    for (const [index, child] of (node.children ?? []).entries()) {
      if (index && node.type === "tableRow") emit("\t");
      if (index && node.type === "tableCell") emit(" ");
      visit(child, depth + 1, inCell || node.type === "tableCell");
    }
    if (node.type === "tableRow") emit("\n");
    if (node.type === "table" || (node.type === "paragraph" && !inCell)) emit("\n\n");
  };
  visit(root, 0, false);
  return output.join("");
}

export async function parseDocxDocument(buffer: Buffer) {
  await assertDocxZipContentSafe(buffer);
  let text = "";
  // Only inspect the document tree. Clear the conversion tree before HTML
  // rendering so that links, image files and HTML never enter the index.
  await withParserTimeout(mammoth.convertToHtml({ buffer }, {
    includeEmbeddedStyleMap: false,
    externalFileAccess: false,
    transformDocument(root: WordNode) {
      text = renderWordText(root);
      return { ...root, children: [] };
    }
  }), "DOCX parsing");
  assertParsedTextSafe(text);
  return parseTextDocument(text);
}
