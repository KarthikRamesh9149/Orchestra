const warmedRoutes = new Map<string, Promise<void>>();

/**
 * Warms the route chunk and, where the data is safe to reuse briefly, its
 * read-only API payload when a user shows intent to navigate.
 */
export function prefetchPrimaryRoute(route: string, projectId: string, _canManage: boolean) {
  const routeKey = route.split("?")[0];
  const key = `${projectId}:${routeKey}`;
  const existing = warmedRoutes.get(key);
  if (existing) return existing;

  const request = prefetch(routeKey, projectId)
    .catch(() => {
      warmedRoutes.delete(key);
    })
    .finally(() => {
      // Suppress repeated hover/focus work without pinning it for the whole tab.
      window.setTimeout(() => warmedRoutes.delete(key), 20_000);
    });
  warmedRoutes.set(key, request);
  return request;
}

async function prefetch(route: string, projectId: string) {
  if (route === "/dashboard") {
    // The dashboard must recheck permissions at entry. Warm only its code.
    await import("../../pages/DashboardPage");
    return;
  }
  if (route === "/chat") {
    await import("../../pages/ChatPage");
    return;
  }
  if (route === "/memory") {
    // Opening a card, not focusing it, authorizes a new source list read.
    await import("../../pages/MemoryTimelinePage");
    return;
  }
  if (route === "/truth-inbox") {
    await import("../../pages/TruthInboxPage");
    return;
  }
  if (route === "/delivery") {
    // Each entry needs fresh evidence permissions. Warm only the module.
    await import("../../pages/DeliveryPage");
    return;
  }
  if (route === "/settings") {
    // Membership reads must be authorized at entry and are never reused.
    const [api] = await Promise.all([import("../api/settings"), import("../../pages/SettingsPage")]);
    await Promise.all([
      api.getIntegrationsList(projectId),
      api.getProfile(),
      api.getSessions(),
      api.getLinkedAccounts(),
      api.getAppearancePreference(),
    ]);
  }
}
