import { calendarBinding } from "../src/lib/retrieval/calendar-binding.js";

export const testCalendar = {
  id: "calendar-1", provider: "google_calendar", createdBy: "owner",
  accountLabel: "Integration fixture", configJson: { authorizationEpoch: "epoch-1", selectedCalendarIds: ["primary"] }
};
export const boundCalendarEvent = {
  providerCalendarId: "primary",
  externalCalendarRef: "primary:fixture",
  lineageJson: {
    __lineage: { v: 1, refs: [] },
    calendarBinding: calendarBinding(testCalendar, "primary", "primary:fixture")
  }
};
