import { buildDocumentContextualRetrievalText } from "./contextualize.js";

export interface ChunkResult {
  chunkIndex: number;
  content: string;
  contextualContent: string;
  tokenCount: number;
  /** Half-open UTF-16 offsets into the exact supplied parent section. */
  charStart: number;
  charEnd: number;
}

export function estimateTokenCount(value: string) {
  return Math.ceil(value.split(/\s+/).filter(Boolean).length * 1.3);
}

export const MAX_CHUNK_CHARS = 8192;

function wordSpans(text: string) {
  const starts: number[] = [];
  const ends: number[] = [];
  // A blank line is a stronger boundary than a row, then sentence punctuation.
  // Avoid voluntary breaks inside fenced code. Hard safety limits still apply.
  const breaks: number[] = [];
  let fence: string | undefined;
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0];
    const start = match.index;
    const end = start + word.length;
    const previousEnd = ends.at(-1) ?? 0;
    const gap = text.slice(previousEnd, start);
    const newLine = !starts.length || gap.includes("\n");
    const boundary = fence ? 0 : newLine ? (/\n[ \t\r]*\n/.test(gap) ? 3 : 2)
      : /[.!?。！？]/u.test(text[previousEnd - 1] ?? "") ? 1 : 0;
    if (newLine) {
      const delimiter = /^(\x60{3,}|~{3,})/.exec(word)?.[1];
      if (delimiter) {
        if (!fence) fence = delimiter;
        else if (delimiter.startsWith(fence) && delimiter === word) fence = undefined;
      }
    }
    // Whitespace-free IDs, URLs and scripts can span the whole section.
    for (let left = start; left < end;) {
      let right = Math.min(end, left + MAX_CHUNK_CHARS);
      if (right < end && /[\uD800-\uDBFF]/.test(text[right - 1]) && /[\uDC00-\uDFFF]/.test(text[right])) right--;
      starts.push(left);
      ends.push(right);
      breaks.push(left === start ? boundary : 0);
      left = right;
    }
  }
  return { starts, ends, breaks };
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value != null && Number.isFinite(value) ? Math.floor(value) : fallback));
}

export function chunkText(input: {
  content: string;
  documentTitle: string;
  kind: string;
  headingPath: string[];
  pageNumber: number | null;
  chunkSize?: number;
  overlapSize?: number;
}) {
  const chunkSize = boundedInteger(input.chunkSize, 500, 1, 4096);
  const overlap = boundedInteger(input.overlapSize, 75, 0, Math.floor(chunkSize / 2));
  const { starts, ends, breaks } = wordSpans(input.content);
  const results: ChunkResult[] = [];
  let previousEnd = 0;
  for (let index = 0; index < starts.length;) {
    const charStart = starts[index];
    let end = index + 1;
    while (end < starts.length && end - index < chunkSize && ends[end] - charStart <= MAX_CHUNK_CHARS) end++;
    const capacity = end - index;
    if (capacity >= 24 && end < starts.length) {
      let best = end;
      // A structural break inside the previous overlap could otherwise
      // emit the same suffix twice when the next word is nearly 8 KiB.
      const earliest = Math.max(previousEnd + 1, index + Math.ceil(capacity * 0.65));
      for (let at = end - 1; at >= earliest; at--) {
        if (breaks[at] > breaks[best]) best = at;
      }
      end = best;
    }
    const charEnd = ends[end - 1];
    const content = input.content.slice(charStart, charEnd);
    results.push({
      chunkIndex: results.length, charStart, charEnd, content,
      contextualContent: buildDocumentContextualRetrievalText({
        content,
        documentTitle: input.documentTitle,
        kind: input.kind,
        headingPath: input.headingPath,
        pageNumber: input.pageNumber,
        sourceType: "document_chunk"
      }),
      tokenCount: estimateTokenCount(content)
    });
    if (end === starts.length) break;

    // Aim for the requested overlap. For rows and paragraphs restart near a
    // natural boundary without leaving gaps or repeatedly emitting a prefix.
    const limit = Math.min(overlap, Math.floor((end - index) / 2));
    const target = end - limit;
    let next = target;
    if (capacity >= 24 && limit && breaks[end]) {
      let distance = limit + 1;
      for (let at = Math.max(index + Math.ceil((end - index) / 2), target - limit); at <= end; at++) {
        if (breaks[at] >= breaks[end] && Math.abs(at - target) <= distance) {
          next = at;
          distance = Math.abs(at - target);
        }
      }
    }
    // A very long next word may fill the entire character budget alone.
    // Do not return the overlap as a duplicate chunk in that case.
    previousEnd = end;
    index = ends[end] - starts[next] > MAX_CHUNK_CHARS ? end : next;
  }
  return results;
}
