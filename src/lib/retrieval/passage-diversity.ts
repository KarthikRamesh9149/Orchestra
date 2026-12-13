// Apply only to already authorized topical results. A repeated template
// across files should not consume every citation slot. Never change the
// original passage, discard a row or group documents by numbers or names.
export function diversifyPassages<T>(rows: T[], terms: string[], content: (row: T) => string): T[] {
  if (rows.length <= 8 || !terms.length) return rows;
  const seen = new Set<string>();
  const primary: T[] = [], deferred: T[] = [];
  for (const row of rows) {
    const body = content(row);
    // A bounded full-passage check avoids treating shared prefixes as copies.
    if (body.length > 16_384) {
      primary.push(row);
      continue;
    }
    const sentences = body.toLowerCase().split(/(?<=[.!?])\s+|\n+/u).map(line => line.trim()).filter(Boolean);
    const counts = new Map<string, number>();
    for (const line of sentences) counts.set(line, (counts.get(line) ?? 0) + 1);
    const dominant = sentences.find(line => {
      const count = counts.get(line)!;
      return count >= 3 && count * line.length > body.length * 0.6;
    });
    if (!dominant || !terms.some(term => dominant.includes(term)) ||
        sentences.some(line => line !== dominant && terms.some(term => line.includes(term)))) {
      primary.push(row);
    } else if (seen.has(dominant)) {
      deferred.push(row);
    } else {
      seen.add(dominant);
      primary.push(row);
    }
  }
  return primary.concat(deferred);
}
