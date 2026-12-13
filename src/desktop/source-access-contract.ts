import { z } from "zod";

// Private native IPC. A renderer cannot turn a provider error into authority
// to alter another project's bindings. No OAuth material crosses this boundary.
const operation = z.literal("desktop.source.access");
const action = z.enum(["retain", "withdraw"]);
export const desktopSourceAccessSchema = z.discriminatedUnion("provider", [
  z.object({ operation, provider: z.literal("slack"), action,
    visibleResourceIds: z.array(z.string().regex(/^C[A-Z0-9]{1,31}$/)).max(2000).optional(),
    teamId: z.string().regex(/^T[A-Z0-9]+$/), resourceId: z.string().regex(/^C[A-Z0-9]+$/).optional() }).strict(),
  z.object({ operation, provider: z.literal("drive"), action: z.enum(["retain", "withdraw", "trash"]),
    resourceId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional() }).strict(),
  z.object({ operation, provider: z.literal("github"), action,
    visibleResourceIds: z.array(z.string().regex(/^[1-9]\d{0,15}$/)).max(1000).optional(),
    resourceId: z.string().regex(/^[1-9]\d{0,15}$/).optional() }).strict()
]).refine(value => (value.action !== "retain" || !value.resourceId) && (value.action !== "trash" || !!value.resourceId) &&
  (value.provider === "drive" || !value.visibleResourceIds || (value.action === "withdraw" && !value.resourceId &&
    new Set(value.visibleResourceIds).size === value.visibleResourceIds.length)),
  "Invalid source access scope");

export type DesktopSourceAccess = z.infer<typeof desktopSourceAccessSchema>;
