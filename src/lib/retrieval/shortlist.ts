/**
 * BM25 within a single authorized shortlist. Frequencies are local to this
 * request, so this does not require a durable index or cross-workspace counts.
 * Keep unmatched stem hits, and preserve the SQL order for equal scores.
 */
export function rankAuthorizedShortlist<T>(rows: T[], query: string, text: (row: T) => string): T[] {
  if (rows.length <= 8) return rows;
  const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set([...new Set(words(query))].slice(0, 32));
  if (!terms.size) return rows;
  const documentFrequency = new Map<string, number>();
  let totalLength = 0;
  const documents = rows.map(row => {
    const tokens = words(text(row).slice(0, 16_384));
    const counts = new Map<string, number>();
    for (const word of tokens) {
      if (terms.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    totalLength += tokens.length;
    for (const term of counts.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    return { row, counts, length: tokens.length };
  });
  if (!totalLength) return rows;
  const average = totalLength / rows.length;
  const scored = documents.map(({ row, counts, length }) => {
    const norm = 1.2 * (0.25 + 0.75 * length / average);
    let score = 0;
    for (const term of terms) {
      const frequency = counts.get(term);
      if (!frequency) continue;
      const n = documentFrequency.get(term)!;
      const idf = Math.log1p((rows.length - n + 0.5) / (n + 0.5));
      score += idf * (2.2 * frequency) / (frequency + norm);
    }
    return { row, score };
  });
  return scored.sort((a, b) => b.score - a.score).map(item => item.row);
}
