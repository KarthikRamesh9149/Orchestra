// Keep only reviewed, non-sensitive codes. Error messages, causes, stacks,
// file paths, SQL and third-party response bodies can contain private data.
const failureCodes = new Set([
  "proposal_projection_mismatch", "proposal_projection_retry_unavailable",
  "source_refresh_mismatch", "job_payload_invalid", "source_access_changed",
  "ai_request_budget_exceeded", "embedding_not_configured", "ai_not_configured",
  "ai_provider_failed", "ai_busy", "ai_revoked", "credential_revoked",
  "handler_type_error", "handler_validation_error", "handler_failed"
]);

export function workerErrorCode(error: unknown): string {
  const value = error as { code?: unknown; name?: unknown } | null;
  if (typeof value?.code === "string" && failureCodes.has(value.code)) return value.code;
  if (error instanceof TypeError) return "handler_type_error";
  if (value?.name === "PrismaClientValidationError") return "handler_validation_error";
  return "handler_failed";
}
