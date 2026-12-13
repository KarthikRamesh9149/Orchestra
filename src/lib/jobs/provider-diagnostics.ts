// Diagnostic columns predate the current error policy. Accept whole reviewed
// values only. Never interpolate historical text, provider bodies or codes.
const common = {
  source_access_changed: "Source access changed. Check access before retrying.",
  ai_request_budget_exceeded: "The AI request exceeds the available budget.",
  embedding_not_configured: "Configure embeddings before retrying.",
  ai_not_configured: "Configure AI before retrying.",
  ai_provider_failed: "The AI provider could not complete the request.",
  ai_busy: "AI is busy. Try again shortly.",
  ai_revoked: "AI access was removed.",
  credential_revoked: "Reconnect the provider before retrying."
};

const catalogs = {
  job: {
    ...common,
    background_dispatch_failed: "The background job could not be queued.",
    dispatch_failed: "The background job could not be queued.",
    dashboard_dispatch_failed: "The dashboard refresh could not be queued.",
    job_payload_invalid: "The background job request was invalid.",
    cancelled: "The background job was cancelled.",
    fallback: "The background job failed."
  },
  connector: {
    ...common,
    revoke_failed: "Provider-side revocation failed. The connector remains active until retry succeeds.",
    cleanup_failed: "Local credential cleanup failed. Disconnect must be retried.",
    cleanup_external: "The local credential was removed. Check access in the provider settings.",
    fallback: "Check the connection and try again."
  },
  sync: {
    ...common,
    stale: "Communication sync run became stale; retry is available.",
    fallback: "Sync failed. Check the connection and try again."
  },
  calendar: {
    calendar_oauth_exchange_failed: "Calendar authorization failed. Reconnect the calendar.",
    calendar_sync_failed: "Calendar sync failed. Check the connection and try again.",
    calendar_needs_reauth: "Reconnect your calendar to resume sync.",
    calendar_state_expired: "OAuth state expired",
    fallback: "Check the calendar connection and try again."
  },
  calendarWatch: {
    disabled: "Google Calendar webhooks disabled; manual sync remains available.",
    insecure: "Google Calendar webhook URL is not HTTPS; using manual sync/polling fallback.",
    unconfigured: "Google Calendar OAuth is not configured.",
    pending: "Webhook registration has not run yet; manual sync remains available.",
    fallback: "Google Calendar watch registration failed; manual sync remains available."
  },
  drive: {
    oauth_callback_failed: "Google Drive authorization failed. Reconnect Google Drive.",
    needs_reauth: "Google Drive must be reconnected before syncing.",
    google_drive_credentials_missing: "Google Drive must be reconnected before syncing.",
    sync_failed: "Google Drive sync failed. Check the connection and try again.",
    partial_sync: "Some Drive files could not be indexed. Review the failed files.",
    disconnected: "Google grant was already unavailable; the local credential was removed.",
    fallback: "Check the Google Drive connection and try again."
  },
  driveFile: {
    file_trashed: "The Drive file was moved to the trash.",
    unsupported_mime_type: "This Drive file type is not supported.",
    file_too_large: "This Drive file exceeds the size limit.",
    download_too_large: "The downloaded Drive file exceeds the size limit.",
    processing_failed: "Document processing failed",
    fallback: "Drive could not index this file. Check access and try again."
  }
};

export function diagnosticMessage(scope: keyof typeof catalogs, value: unknown) {
  if (value == null || value === "") return null;
  const catalog = catalogs[scope];
  for (const [code, message] of Object.entries(catalog)) {
    if (value === code || value === message) return message;
  }
  return catalog.fallback;
}
