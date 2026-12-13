import { z } from "zod";

// ─── Share config ────────────────────────────────────────────────────────────

// PATCH must distinguish "not supplied" from "clear the allowlist".
// In particular, partial() on defaulted fields can install their defaults.
export const storedClientShareConfigSchema = z.strictObject({
  showPreview: z.boolean(),
  showBrain: z.boolean(),
  showGraph: z.boolean(),
  showDocuments: z.boolean(),
  enableSocrates: z.boolean(),
  allowedDocumentIds: z.array(z.string().guid()),
  showAcceptedChangeSummaries: z.boolean(),
  showAcceptedDecisionSummaries: z.boolean(),
  showCommunicationEvidence: z.boolean()
});
export const clientShareConfigSchema = storedClientShareConfigSchema.partial().transform(value => storedClientShareConfigSchema.parse({
  showPreview: true, showBrain: true, showGraph: true, showDocuments: true, enableSocrates: false,
  allowedDocumentIds: [] as string[], showAcceptedChangeSummaries: false, showAcceptedDecisionSummaries: false,
  showCommunicationEvidence: false, ...value
}));

export type ClientShareConfig = z.infer<typeof clientShareConfigSchema>;

export const defaultClientShareConfig: ClientShareConfig = clientShareConfigSchema.parse({});

// ─── Manager: create share ───────────────────────────────────────────────────

export const createClientShareBodySchema = z.strictObject({
  name: z.string().min(1).max(200),
  expiresAt: z.string().datetime().optional(),
  config: clientShareConfigSchema.optional()
});

export const updateClientShareBodySchema = z.strictObject({
  name: z.string().min(1).max(200).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  config: storedClientShareConfigSchema.partial().optional()
});

// ─── Manager route params ────────────────────────────────────────────────────

export const managerShareParamsSchema = z.object({
  projectId: z.string().guid()
});

export const managerShareIdParamsSchema = z.object({
  projectId: z.string().guid(),
  shareId: z.string().guid()
});

// ─── Public client route params ──────────────────────────────────────────────

export const clientShareTokenParamSchema = z
  .string()
  .regex(/^cs_[A-Za-z0-9_-]{43}$/, "Invalid client share token format");

export const clientTokenParamsSchema = z.object({
  token: clientShareTokenParamSchema
});

export const clientDocumentParamsSchema = z.object({
  token: clientShareTokenParamSchema,
  documentId: z.string().guid()
});

export const clientAnchorParamsSchema = z.object({
  token: clientShareTokenParamSchema,
  documentId: z.string().guid(),
  anchorId: z.string().min(1)
});

export const clientDocumentSearchQuerySchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(50).default(20)
});

// ─── Client-safe Socrates ────────────────────────────────────────────────────

export const clientSessionParamsSchema = z.object({
  token: clientShareTokenParamSchema,
  sessionId: z.string().guid()
});

export const clientCreateSessionBodySchema = z.object({
  pageContext: z.literal("client_view").optional()
});

export const clientStreamBodySchema = z.object({
  content: z.string().min(1).max(4000)
});
