// The branch view loads both pending and resolved proposals as paginated queues.
export const emptyInbox = {
  items: [], members: [], countsByCategory: {}, countsByStatus: {}, sourceStates: {},
  summary: { active: 0, critical: 0, awaitingDecision: 0, assignedToMe: 0 },
  page: { limit: 12, hasMore: false, nextCursor: null },
  generatedAt: "2026-08-20T00:00:00.000Z", cached: false, limitations: [],
};

export const emptyResearchPage = {
  data: [], meta: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 }, error: null,
};
