export const JobNames = {
  parseDocument: "parse_document",
  chunkDocument: "chunk_document",
  embedDocumentChunks: "embed_document_chunks",
  generateSourcePackage: "generate_source_package",
  generateClarifiedBrief: "generate_clarified_brief",
  generateBrainGraph: "generate_brain_graph",
  generateProductBrain: "generate_product_brain",
  generateLiveDoc: "generate_live_doc",
  applyAcceptedChange: "apply_accepted_change",
  precomputeSocratesSuggestions: "precompute_socrates_suggestions",
  refreshDashboardSnapshot: "refresh_dashboard_snapshot",
  syncCommunicationConnector: "sync_communication_connector",
  ingestCommunicationBatch: "ingest_communication_batch",
  indexCommunicationMessage: "index_communication_message",
  indexProjectContextEntry: "index_project_context_entry",
  classifyMessageInsight: "classify_message_insight",
  classifyThreadInsight: "classify_thread_insight",
  generateChangeProposalFromInsight: "generate_change_proposal_from_insight",
  syncCalendarConnection: "sync_calendar_connection",
  syncGoogleDriveConnection: "sync_google_drive_connection",
  deepResearchRun: "deep_research_run"
} as const;

export type JobName = (typeof JobNames)[keyof typeof JobNames];

export type DecisionProjection = {
  idempotencyKey: string;
} & (
  | { name: typeof JobNames.applyAcceptedChange; payload: { projectId: string; proposalId: string } }
  | { name: typeof JobNames.generateLiveDoc; payload: {
      projectId: string; proposalId: string; actorUserId: string; reason: "accepted_change_applied";
    } }
);

// Issued by the SQL worker, never accepted as part of a broker payload.
type Attempt = { claim: { id: string; attemptCount: number } };
export type ApplyAttempt = Extract<DecisionProjection, { name: typeof JobNames.applyAcceptedChange }> & Attempt;
export type LiveDocAttempt = Extract<DecisionProjection, { name: typeof JobNames.generateLiveDoc }> &
  Attempt & { versionId: string };
export type DecisionAttempt = ApplyAttempt | LiveDocAttempt;

export type SourceRefresh = {
  name: typeof JobNames.generateSourcePackage;
  payload: { projectId: string };
  idempotencyKey: string;
};

export type BrainStage = {
  name: typeof JobNames.generateClarifiedBrief | typeof JobNames.generateBrainGraph | typeof JobNames.generateProductBrain
    | typeof JobNames.generateLiveDoc;
  payload: { projectId: string; actorUserId?: string | null; reason?: string };
  idempotencyKey: string;
};

export type BrainRefresh = SourceRefresh | BrainStage;
export type ClaimedRefresh = BrainRefresh & { claim?: { id: string; attemptCount: number } };

// Bound by the worker's ledger lookup, never parsed from the broker payload.
export type DocumentDelivery = {
  id: string;
  status: "pending" | "running" | "completed" | "failed";
  attemptCount: number;
  anotherAttempt: boolean;
};

export type DocumentStageDelivery = {
  name: typeof JobNames.parseDocument | typeof JobNames.chunkDocument | typeof JobNames.embedDocumentChunks;
  payload: { documentVersionId: string; parseRevision: number };
  idempotencyKey: string;
};

export interface JobDispatcher {
  /** The caller holds the unclaimed receipt lock through the send. */
  enqueueDocumentStage?(stage: DocumentStageDelivery, beforeMutation?: () => Promise<void>): Promise<"scheduled">;
  enqueueBrainStage?(refresh: BrainStage, retry?: boolean): Promise<"scheduled" | "completed">;
  enqueueSourceRefresh?(refresh: SourceRefresh, retry?: boolean): Promise<"scheduled" | "completed">;
  /** Only an explicit retry may rearm a retained failure after commit. */
  enqueueProjection?(projection: DecisionProjection, retry?: boolean,
    beforeMutation?: () => Promise<void>): Promise<"scheduled" | "completed">;
  enqueue<TPayload>(name: JobName, payload: TPayload, idempotencyKey: string): Promise<void>;
}
