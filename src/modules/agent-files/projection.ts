import type { LineageRef } from "../../lib/retrieval/lineage.js";
import { parseAgentFileZones, sha256 } from "./sync.js";

const SECRET_VALUE_REDACTION_PATTERN =
  /\b(sk-[A-Za-z0-9_-]{12,}|xox[abprs]-[A-Za-z0-9-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|mcp_[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{20,}|(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|FIREFLIES_API_KEY|JWT_ACCESS_SECRET|JWT_REFRESH_SECRET|CLIENT_SHARE_TOKEN_SECRET|DATABASE_URL)\s*=|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----)/gi;

export function redactText(value: string) {
  return value.replace(SECRET_VALUE_REDACTION_PATTERN, "[redacted]");
}

export function sourceExcerpt(body: string) {
  const safe = redactText(body);
  return safe.length > 400 ? safe.slice(0, 397) + "..." : safe;
}

type Approved = { title: string; body: string };

function approvedSection(title: string, items: Approved[]) {
  const lines = items.map(item => `- ${item.title}: ${item.body}`.trim());
  return [`## ${title}`, "", ...(lines.length ? lines : ["No current evidence available."])].join("\n");
}

export function approvalSections(changes: Approved[], decisions: Approved[]) {
  return [approvedSection("Accepted Changes", changes), approvedSection("Accepted Decisions", decisions)].join("\n\n");
}

// Older versions pinned the right row while printing its description as the
// decision. Verify references and the exact generated sections against the
// same rows loaded for lineage, including indirect reads and preserved notes.
export function observedFileText(row: { contentMarkdown: string; contentHash: string; fileSetId: string;
    file: { fileSetId: string; fileKind: string } }, sources: readonly unknown[], parents: LineageRef[]) {
  if (!row.file || !row.fileSetId || row.file.fileSetId !== row.fileSetId ||
      typeof row.contentMarkdown !== "string" || sha256(row.contentMarkdown) !== row.contentHash) return null;
  const generated = row.file.fileKind === "product_brain" ? parseAgentFileZones(row.contentMarkdown).generatedZone : null;
  if (row.file.fileKind === "product_brain" && !generated) return null;
  const pinned = new Set(parents.filter(pin => pin.hash).map(pin => pin.kind + ":" + pin.id));
  // A seal also carries transitive dependencies. Only direct source rows
  // represent visible claims. The graph still checks every other dependency.
  const visible: Array<{ key: string; proposal: boolean; title: string; summary: string }> = [];
  for (const value of sources) {
    if (!value || typeof value !== "object") return null;
    const source = value as Record<string, unknown>;
    const proposal = source.sourceRefType === "change_proposal";
    if (!proposal && source.sourceRefType !== "decision_record") continue;
    if (typeof source.sourceRefId !== "string") return null;
    const key = (proposal ? "change_proposal:" : "decision_record:") + source.sourceRefId;
    if (!pinned.delete(key) || source.sourceType !== (proposal ? "accepted_change" : "accepted_decision") ||
        typeof source.title !== "string" || typeof source.summary !== "string") return null;
    visible.push({ key, proposal, title: source.title, summary: source.summary });
  }

  return (lookup: (key: string) => Approved | undefined) => {
    const changes: Approved[] = [], decisions: Approved[] = [];
    for (const source of visible) {
      const approved = lookup(source.key);
      if (!approved || source.title !== redactText(approved.title) || source.summary !== sourceExcerpt(approved.body)) return false;
      (source.proposal ? changes : decisions).push(approved);
    }
    if (!generated) return true;
    const start = "\n\n## Accepted Changes\n\n";
    const offset = generated.indexOf(start);
    if (offset < 0) return false;
    const exact = "\n\n" + redactText(approvalSections(changes, decisions)) + "\n\n## Provenance Summary\n\n";
    if (!generated.startsWith(exact, offset)) return false;
    const duplicate = /^## Accepted (?:Changes|Decisions)\s*$/m;
    return !duplicate.test(generated.slice(0, offset)) && !duplicate.test(generated.slice(offset + exact.length));
  };
}
