import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { authorizeActiveProject, type ActiveOrganizationAuthorization } from "../lib/auth/authorization.js";
import { withAuthenticatedRequest } from "../lib/auth/request-context.js";
import type { DocumentService } from "../modules/documents/service.js";
import { driveIdentity } from "./drive-ingest.js";

const upload = z.object({
  operation: z.literal("evidence.upload"), projectId: z.string().guid(), selectionId: z.string().guid()
}).strict();
const selectedFile = z.object({
  fileName: z.string().max(255), contentType: z.string().max(150), base64: z.string().max(70 * 1024 * 1024),
  sourceKey: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();

export async function uploadNativeEvidence(
  prisma: PrismaClient,
  owner: ActiveOrganizationAuthorization,
  value: unknown,
  selection: unknown,
  documents: Pick<DocumentService, "uploadFile">
) {
  const { projectId } = upload.parse(value);
  const file = selectedFile.parse(selection);
  const buffer = Buffer.from(file.base64, "base64");
  if (buffer.length > 50 * 1024 * 1024) throw new Error("File too large");
  await authorizeActiveProject(prisma, { projectId, userId: owner.userId, orgId: owner.orgId });
  // Only the native host supplies this identity. Bind the membership observed
  // at command entry so the upload's final transaction locks and rechecks it.
  // A local installation has no HTTP refresh session.
  return withAuthenticatedRequest(owner, () => documents.uploadFile({
    projectId, actorUserId: owner.userId,
    ...(file.sourceKey ? { sourceDocumentId: driveIdentity("local-source", projectId, file.sourceKey) } : {}),
    kind: "reference", title: file.fileName, visibility: "internal", fileName: file.fileName,
    contentType: file.contentType, buffer
  }));
}
