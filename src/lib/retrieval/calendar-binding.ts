import { lineageDigest } from "./lineage-digest.js";

export type CalendarAuthority = {
  id:string; provider:string; createdBy:string; accountLabel:string; configJson:unknown;
};
function record(value:unknown): value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value);
}

// The provider's "primary" alias is meaningful only in the originating
// connection and authorization. Refreshing an access token keeps that identity.
export function calendarBinding(connection:CalendarAuthority, calendarId:string, externalRef:string) {
  const config = record(connection.configJson) ? connection.configJson : {};
  const { id, provider, createdBy, accountLabel } = connection;
  if (!id || !createdBy || !accountLabel || !calendarId || !externalRef) return null;
  if (provider === "google_calendar") {
    const selected = config.selectedCalendarIds ?? ["primary"];
    if (!Array.isArray(selected) || !selected.includes(calendarId) ||
        !externalRef.startsWith(calendarId+":") || externalRef.length <= calendarId.length+1) return null;
  } else if (provider !== "outlook_calendar" || calendarId !== id) return null;
  const hash = lineageDigest({id,provider,createdBy,accountLabel,calendarId,externalRef,epoch:config.authorizationEpoch ?? null});
  return { connectionId:id, calendarId, hash };
}

export function readCalendarBinding(value:unknown) {
  const binding = record(value) && value.calendarBinding;
  if (!record(binding) || typeof binding.connectionId !== "string" || typeof binding.calendarId !== "string" ||
      typeof binding.hash !== "string" || !/^[a-f0-9]{64}$/.test(binding.hash)) return null;
  return {connectionId:binding.connectionId,calendarId:binding.calendarId,hash:binding.hash};
}
