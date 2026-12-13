import { vi } from "vitest";

// Stub database rows for source lookups. Production graph traversal, peer
// matching, digest comparison and transitive authorization run unchanged.
export const activeAgentMember = (orgId: string) => ({
  findFirst: vi.fn(async (): Promise<{projectRole: string; project: {orgId: string}} | null> =>
    ({projectRole: "manager", project: {orgId}}))
});

export const currentAgentArtifacts = () => vi.fn(async ({where}: any) =>
  where.id.in.map((id: string) => ({id, status: "accepted", payloadJson: {__lineage: {v: 1, refs: []}}})));

export function connectedMessage<T extends {provider: string}>(row: T) {
  return {projectId: "project-1", isDeletedByProvider: false, connectorId: "connector-" + row.provider,
    connector: {projectId: "project-1", status: "connected", provider: row.provider},
    thread: {projectId: "project-1", provider: row.provider, connectorId: "connector-" + row.provider}, ...row};
}
