const supportedExtension = /\.(?:pdf|docx?|txt|md|markdown|csv|xlsx?|tsv)$/iu;

export function normalizeDocumentTitle(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}

// Read the user's obligations before querying the catalog. A withdrawn or
// never-imported title must not silently disappear from a comparison.
export function parseDocumentRequest(question: string) {
  let remainder = "";
  const requested = new Set<string>();
  let previousEnd = 0;
  let inList = false;
  for (const match of question.matchAll(/["“]([^"”]+)["”]/gu)) {
    const before = question.slice(previousEnd, match.index);
    inList = supportedExtension.test(match[1]!.trim()) || /\b(?:documents?|files?|pdfs?|specs?|specifications?)\s*(?:(?:named|called|titled)\s*)?:?\s*$/iu.test(before)
      || (inList && /^\s*(?:,|,?\s*(?:and|or|&|vs\.?|versus|with|against|to))\s*$/iu.test(before));
    if (inList) requested.add(match[1]!.normalize("NFC").trim());
    // Quoted file names cannot also name a second, shorter document by
    // accidental substring. Preserve all other text for implicit matching.
    remainder += before + (inList ? " " : match[0]);
    previousEnd = match.index + match[0].length;
  }
  return { requested: [...requested], remainder: remainder + question.slice(previousEnd) };
}

export function requestedTitleMatches(requested: string, title: string) {
  // Index normalization is deliberately loose. A user-supplied literal
  // is stricter. Separators and compatibility characters distinguish files.
  const name = (s: string) => s.normalize("NFC").toLowerCase().trim();
  const key = name(requested);
  const actual = name(title);
  return Boolean(key) && (key === actual ||
    (!supportedExtension.test(key) && key === actual.replace(supportedExtension, "")));
}

// Match each distinct name to a different accessible document. An omitted
// extension can match two documents, so reserve the more specific one when
// possible. No reader can deliver more than 25 separate evidence items.
export function coversRequestedTitles(
  requests: readonly string[], documents: readonly { id: string; title: string }[]
): boolean {
  if (!requests.length) return true;
  if (requests.length > 25 || requests.length > documents.length) return false;
  const byId = new Map<string, number>();
  const choices = requests.map(name => documents.filter(doc => requestedTitleMatches(name, doc.title)));
  function assign(index: number, seen: Set<string>): boolean {
    for (const { id } of choices[index]!) {
      if (seen.has(id)) continue;
      seen.add(id);
      const previous = byId.get(id);
      if (previous === undefined || assign(previous, seen)) {
        byId.set(id, index);
        return true;
      }
    }
    return false;
  }
  return requests.every((_, index) => assign(index, new Set()));
}
