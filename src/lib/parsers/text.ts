import type { ParsedDocument, ParsedSection } from "./types.js";
import { assertParsedTextSafe, MAX_PARSED_SECTIONS } from "./file-safety.js";

const MAX_HEADING_CHARS = 200;

function splitMarkdownSections(content: string): ParsedSection[] {
  const lines = content.split(/\r?\n/);
  const sections: ParsedSection[] = [];
  const path: Array<{ level: number; title: string }> = [];
  let buffer: string[] = [];

  const flush = () => {
    const text = buffer.join("\n").trim();
    buffer = [];
    if (!text) return;
    const headingPath = path.length ? path.map(h => h.title) : ["Introduction"];
    sections.push({ title: headingPath[headingPath.length - 1], headingPath, pageNumber: null, text });
  };

  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const delimiter = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      buffer.push(line);
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = undefined;
      continue;
    }
    if (delimiter && !(delimiter[1][0] === "\x60" && delimiter[2].includes("\x60"))) {
      fence = delimiter[1];
      buffer.push(line);
      continue;
    }

    // Four-space indents are code. Limit setext to single, unambiguous titles
    // to avoid moving list items or table rows under the wrong heading.
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    const underline = !heading && /^ {0,3}[^\s>|#*+-]/.test(line) && !line.includes("|")
      ? /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1] ?? "") : null;
    if ((!heading && !underline) || sections.length >= MAX_PARSED_SECTIONS - 1) {
      buffer.push(line);
      continue;
    }
    flush();
    const level = heading ? heading[1].length : underline?.[1][0] === "=" ? 1 : 2;
    const raw = heading ? heading[2].replace(/[ \t]+#+[ \t]*$/, "").trim() : line.trim();
    const title = raw.slice(0, MAX_HEADING_CHARS) || "Untitled section";
    while (path.length && path[path.length - 1].level >= level) path.pop();
    path.push({ level, title });
    if (underline) i++;
    if (raw.length > MAX_HEADING_CHARS) buffer.push(raw);
  }
  flush();
  if (!sections.length) {
    sections.push({ title: "Document", headingPath: ["Document"], pageNumber: null, text: content.trim() });
  }
  return sections;
}

export function parseTextDocument(content: string): ParsedDocument {
  assertParsedTextSafe(content);
  return { text: content, sections: splitMarkdownSections(content) };
}
