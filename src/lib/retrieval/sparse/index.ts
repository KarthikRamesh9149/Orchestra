/**
 * Transient BM25 over a complete, pre-authorized collection. These functions
 * neither establish permissions nor read data. Callers must check current
 * authorization before building, at search, and again before using each hit.
 */
export interface SparseDocument {
  readonly id: string;
  readonly text: string;
  readonly title?: string;
}

export interface SparseScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly viewerId: string;
  readonly visibilityRevision: string;
}

export interface SparseHit {
  readonly id: string;
  readonly score: number;
}

export interface SparseIndex {
  search(query: string, current: SparseScope, limit?: number): SparseHit[];
  /** Require every supplied, whole compound key. No component fallback. */
  searchIdentifiers(identifiers: readonly string[], current: SparseScope, limit?: number): SparseHit[];
  dispose(): void;
}

export interface SparseOptions {
  /** Trusted, deterministic application code only. Never deserialize options from a request. */
  readonly tokenize?: (text: string) => string[];
  readonly titleWeight?: number;
  readonly k1?: number;
  readonly b?: number;
}

// Fail instead of silently clipping the authorized corpus or computing partial IDF.
const maxDocumentUnits = 65_536;
const maxQueryUnits = 8_192;
const maxTerms = 128;
const maxTokenUnits = 256;
const maxPostings = 2_000_000;
const maxVocabulary = 250_000;
const maxDocuments = 100_000;
const maxCorpusUnits = 32_000_000;

// Consume whole compounds in one pass. Keep separators as data, never syntax
// for SQL, tsquery, globbing or regular expressions. An '=' namespace cannot
// collide with any component, including a literal word such as "constructor".
const compound = /(?:--|#|@|[<>!=]=?)?[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:(?:::|[-_.:/@#])[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*(?:\+\+|#)?/gu;
const component = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

function checkLength(text: string, limit: number) {
  if (typeof text !== "string" || text.length > limit) throw new RangeError("Invalid sparse input length");
}

function canonical(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[\u2010\u2011\u2012\u2013\u2212]/gu, "-");
}

export function tokenizeSparse(text: string): string[] {
  checkLength(text, maxDocumentUnits);
  const tokens: string[] = [];
  const normalized = canonical(text);
  checkLength(normalized, maxDocumentUnits);
  for (const [key] of normalized.matchAll(compound)) {
    const parts = key.match(component)!;
    if (parts[0] !== key && key.length < maxTokenUnits) tokens.push("=" + key);
    for (const part of parts) if (part.length <= maxTokenUnits) tokens.push(part);
  }
  return tokens;
}

/** Optional lossy English recall channel. Keep complete compound keys intact. */
export function tokenizeSparsePrefix(text: string): string[] {
  return tokenizeSparse(text).map(key => /^[a-z]{6,}$/.test(key) ? key.slice(0, 5) : key);
}

/** Broad English recall while avoiding an extra IDF boost for e.g. "long-term". */
export function tokenizeSparseSelective(text: string): string[] {
  return tokenizeSparsePrefix(text).filter(key => !/^=[a-z]+(?:-[a-z]+)+$/.test(key));
}

type Tokenizer = (value: string) => string[];

/** Accept exactly one compound, with no wildcard, substring or operator interpretation. */
export function sparseIdentifierKey(value: string, tokenize: Tokenizer = tokenizeSparse): string {
  checkLength(value, maxTokenUnits - 1);
  const key = "=" + canonical(value);
  if (!tokenizeSparse(value).includes(key) || !tokenize(value).includes(key)) {
    throw new RangeError("Unsupported sparse identifier");
  }
  return key;
}

export function sparseQueryTerms(query: string, tokenize: Tokenizer = tokenizeSparse): string[] {
  checkLength(query, maxQueryUnits);
  const unique = [...new Set(tokenize(query))];
  return unique.filter(x => x.startsWith("=")).concat(unique.filter(x => !x.startsWith("="))).slice(0, maxTerms);
}

export function sparseTermCounts(text: string, tokenize: Tokenizer = tokenizeSparse) {
  checkLength(text, maxDocumentUnits);
  const tokens = tokenize(text);
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return { length: tokens.length, counts };
}

/** Score a title with extra term frequency while counting its length only once. */
export function sparseDocumentTerms(
  document: Pick<SparseDocument, "title" | "text">,
  { tokenize = tokenizeSparse, titleWeight = 1 }: Pick<SparseOptions, "tokenize" | "titleWeight"> = {}
) {
  const { title = "", text } = document;
  if (!(titleWeight >= 1 && titleWeight <= 10)) throw new RangeError("Invalid sparse title weight");
  if (title.length + text.length > maxDocumentUnits) throw new RangeError("Sparse document too large");
  const body = sparseTermCounts(text, tokenize);
  const heading = sparseTermCounts(title, tokenize);
  for (const [token, count] of heading.counts) {
    body.counts.set(token, (body.counts.get(token) ?? 0) + titleWeight * count);
  }
  return { length: body.length + heading.length, counts: body.counts };
}

/** df counts distinct visible documents, never chunks or occurrences. */
export function sparseIdf(documentCount: number, documentFrequency: number): number {
  if (!Number.isSafeInteger(documentCount) || !Number.isSafeInteger(documentFrequency)
    || documentFrequency < 1 || documentFrequency > documentCount) throw new RangeError("Invalid sparse statistics");
  return Math.log1p((documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
}

function checkParameters(k1: number, b: number) {
  if (!(k1 > 0 && k1 <= 10 && b >= 0 && b <= 1)) throw new RangeError("Invalid BM25 parameters");
}

export function sparseBm25Score(
  frequency: number, length: number, averageLength: number, idf: number, k1 = 1.2, b = 0.75
): number {
  checkParameters(k1, b);
  if (!(frequency >= 0 && length >= 0 && averageLength > 0 && idf > 0)
    || !Number.isFinite(frequency + length + averageLength + idf)) throw new RangeError("Invalid sparse score inputs");
  if (!frequency) return 0;
  const norm = 1 - b + b * length / averageLength;
  return idf * frequency * (k1 + 1) / (frequency + k1 * norm);
}

function scopeKey(scope: SparseScope): string {
  const parts = [scope?.tenantId, scope?.projectId, scope?.viewerId, scope?.visibilityRevision];
  if (!parts.every(x => typeof x === "string" && x.trim() && x.length <= 512)) {
    throw new Error("Missing sparse visibility scope");
  }
  return JSON.stringify(parts);
}

// Numeric IDs in numeric order, then other IDs in binary JS string order.
// Locale and input record order must never decide a tie.
function compareIds(a: string, b: string): number {
  const left = /^(0|[1-9][0-9]*)$/.test(a);
  const right = /^(0|[1-9][0-9]*)$/.test(b);
  if (left !== right) return left ? -1 : 1;
  if (left && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

// The root is the weakest retained result. Bound selection to O(matches log k)
// without sorting every document that contains a common word.
function selectTop(ids: string[], scores: Float64Array, matched: number[], limit: number): SparseHit[] {
  const order = (a: number, b: number) => scores[b] - scores[a] || compareIds(ids[a], ids[b]);
  const heap: number[] = [];
  for (const index of matched) {
    if (heap.length < limit) {
      let child = heap.push(index) - 1;
      while (child) {
        const parent = (child - 1) >> 1;
        if (order(heap[parent], index) >= 0) break;
        heap[child] = heap[parent];
        child = parent;
      }
      heap[child] = index;
    } else if (order(index, heap[0]) < 0) {
      let parent = 0;
      for (let child = 1; child < heap.length; child = 2 * parent + 1) {
        if (child + 1 < heap.length && order(heap[child], heap[child + 1]) < 0) child++;
        if (order(index, heap[child]) >= 0) break;
        heap[parent] = heap[child];
        parent = child;
      }
      heap[parent] = index;
    }
  }
  return heap.sort(order).map(i => ({ id: ids[i], score: scores[i] }));
}

function prepare(records: readonly SparseDocument[], tokenize: Tokenizer, titleWeight: number, k1: number, b: number) {
  const ids: string[] = [];
  const seen = new Set<string>();
  const lengths = new Uint32Array(records.length);
  const lists = new Map<string, number[]>();
  let units = 0, total = 0, postings = 0;
  for (const { id, text, title = "" } of records) {
    if (typeof id !== "string" || !id.trim() || id.length > 512 || seen.has(id)) {
      throw new Error("Invalid or duplicate sparse document ID");
    }
    seen.add(id);
    units += title.length + text.length;
    if (units > maxCorpusUnits) {
      throw new RangeError("Sparse corpus too large");
    }
    const row = ids.push(id) - 1;
    const { length, counts } = sparseDocumentTerms({ title, text }, { tokenize, titleWeight });
    lengths[row] = length;
    total += length;
    for (const [term, count] of counts) {
      let list = lists.get(term);
      if (!list) lists.set(term, list = []);
      list.push(row, count);
      if (++postings > maxPostings || lists.size > maxVocabulary) throw new RangeError("Sparse index too large");
    }
  }
  const spans = new Map<string, [number, number]>();
  const rows = new Uint32Array(postings);
  const weights = new Float64Array(postings);
  let cursor = 0;
  for (const [term, list] of lists) {
    const idf = sparseIdf(ids.length, list.length / 2);
    const start = cursor;
    for (let j = 0; j < list.length; j += 2) {
      const row = list[j];
      rows[cursor] = row;
      weights[cursor++] = sparseBm25Score(list[j + 1], lengths[row], total / ids.length, idf, k1, b);
    }
    spans.set(term, [start, cursor]);
  }
  return { ids, spans, rows, weights };
}

export function buildAuthorizedSparseIndex(
  records: readonly SparseDocument[], scope: SparseScope, options: SparseOptions = {}
): SparseIndex {
  const key = scopeKey(scope);
  const { tokenize = tokenizeSparse, titleWeight = 1, k1 = 1.2, b = 0.75 } = options;
  checkParameters(k1, b);
  if (!(titleWeight >= 1 && titleWeight <= 10) || records.length > maxDocuments) {
    throw new RangeError("Invalid sparse index settings");
  }
  let data: ReturnType<typeof prepare> | undefined = prepare(records, tokenize, titleWeight, k1, b);
  function checked(current: SparseScope, limit: number) {
    if (!data || scopeKey(current) !== key) throw new Error("Sparse visibility scope unavailable");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("Invalid sparse result limit");
    return data;
  }

  function rank(snapshot: ReturnType<typeof prepare>, terms: string[], limit: number, all: boolean) {
    const { ids, spans, rows, weights } = snapshot;
    const scores = new Float64Array(ids.length);
    const matched: number[] = [];
    const counts = all ? new Uint8Array(ids.length) : undefined;
    for (const term of terms) {
      const span = spans.get(term);
      if (!span) {
        if (all) return [];
        continue;
      }
      for (let i = span[0]; i < span[1]; i++) {
        const row = rows[i];
        if (!scores[row]) matched.push(row);
        scores[row] += weights[i];
        if (counts) counts[row]++;
      }
    }
    return selectTop(ids, scores, counts ? matched.filter(row => counts[row] === terms.length) : matched, limit);
  }

  return {
    search(query, current, limit = 48) {
      const snapshot = checked(current, limit);
      return rank(snapshot, sparseQueryTerms(query, tokenize), limit, false);
    },
    searchIdentifiers(identifiers, current, limit = 48) {
      const snapshot = checked(current, limit);
      if (!Array.isArray(identifiers) || !identifiers.length || identifiers.length > maxTerms) {
        throw new RangeError("Invalid sparse identifier count");
      }
      const keys = identifiers.map(value => sparseIdentifierKey(value, tokenize));
      return rank(snapshot, [...new Set(keys)], limit, true);
    },
    dispose() {
      data = undefined;
    }
  };
}
