import { tokenizeSparse } from "./index.js";

type TopicRow = {
  content: string;
  documentVersionId: string;
  documentVersion: { document: { id: string; title: string } };
};

const framing = new Set(["this", "that", "how", "who", "why", "which", "where", "when", "please", "our", "are",
  "can", "could", "would", "look", "locate", "search", "information", "mention", "mentions", "contains", "containing"]);

/** Only compact, single-topic requests can narrow the lexical candidate set.
 * Preserve the original query for comparisons, compounds and other scripts. */
export function narrowTopicTerms(query: string, terms: string[]): string[] {
  if (/[^\x00-\x7F]|[\d,;:/@#_+<>]|[a-z][-.][a-z]|\b(and|or|versus|vs|compare|between|both|related|also|against)\b/i.test(query)) return [];
  const topics = terms.filter(word => !framing.has(word));
  return topics.length && topics.length <= 4 && topics.every(word => /^[a-z]{3,}$/.test(word)) ? topics : [];
}

/**
 * The caller already resolved access. Count distinct source documents in
 * this shortlist so repeated chunks from one file cannot turn a rare query
 * word into a common one. If nothing exact matches, preserve stem recall.
 */
export function preferExactTopics<T extends TopicRow>(rows: T[], topics: string[]): T[] {
  if (!topics.length || rows.length < 2) return rows;
  const sources = new Set<string>();
  const df = new Map(topics.map(term => [term, new Set<string>()]));
  const matches = rows.map(row => {
    const doc = row.documentVersion.document;
    const source = doc.id ?? row.documentVersionId;
    sources.add(source);
    const words = new Set([...tokenizeSparse(doc.title), ...tokenizeSparse(row.content)]);
    const support = topics.filter(term => words.has(term));
    for (const term of support) df.get(term)!.add(source);
    return support;
  });
  const specific = topics.filter(term => {
    const count = df.get(term)!.size;
    return count > 0 && (topics.length === 1 || count * 2 < sources.size);
  });
  return specific.length ? rows.filter((_, i) => matches[i].some(term => specific.includes(term))) : rows;
}
