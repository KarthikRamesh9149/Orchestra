import { useSyncExternalStore } from "react";

const query = "(prefers-reduced-motion: reduce)";
const reduced = () => window.matchMedia(query).matches;

function subscribe(listener: () => void) {
  const preference = window.matchMedia(query);
  preference.addEventListener("change", listener);
  return () => preference.removeEventListener("change", listener);
}

// Read synchronously on the first render so a dialog never starts
// off-screen for a user who has already disabled motion.
export function useMotionPreference() {
  return useSyncExternalStore(subscribe, reduced, () => true);
}
