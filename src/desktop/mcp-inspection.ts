import { z } from "zod";

// Internal main-to-engine request. The renderer cannot supply token IDs,
// hashes, or the set of grants to verify.
export const desktopMcpInspectionSchema = z.object({
  operation: z.literal("desktop.mcp.inspect"),
  actorUserId: z.string().guid(),
  projectId: z.string().guid(),
  packId: z.string().guid(),
  client: z.enum(["codex", "claude", "cursor", "vscode"]),
  grants: z.array(z.object({
    tokenId: z.string().guid(),
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
    expiresAt: z.string().datetime()
  }).strict()).min(1).max(8)
}).strict();

export type DesktopMcpInspection = z.infer<typeof desktopMcpInspectionSchema>;
