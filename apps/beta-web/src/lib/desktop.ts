type DesktopResult={ok:boolean;data?:unknown;error?:{code:string;message:string}};
export type DesktopAiProvider='openai'|'anthropic'|'google'|'openai-compatible';
export type DesktopAiPreferences={provider?:DesktopAiProvider;baseUrl?:string;generationModel:string;embeddingProvider?:'none'|'openai'|'openai-compatible';embeddingBaseUrl?:string;embeddingModel:string;embeddingDimensions:1536;maxRequestsPerDay:number;maxOutputTokens:number};
export type DesktopAiState={configured:boolean;preferences:DesktopAiPreferences|null;semanticSearchAvailable?:boolean|null;semanticSearchReason?:'not_configured'|'embedding_reindex_required'|'runtime_unavailable'|null};
type DesktopAiBridge={inspect:()=>Promise<DesktopResult>;importKey:(input:{target:'generation'|'embedding';preferences:DesktopAiPreferences})=>Promise<DesktopResult>;test:(preferences:DesktopAiPreferences)=>Promise<DesktopResult>;discardDraft:(target?:'generation'|'embedding')=>Promise<DesktopResult>;configure:(preferences:DesktopAiPreferences)=>Promise<DesktopResult>;revoke:()=>Promise<DesktopResult>};
export type SharedServer={id:string;name:string;origin:string;serverId:string};
export type CredentialRecovery = "mac-keychain" | "system-credentials";
export type KeychainPhase = 'request' | 'waiting' | 'retry' | 'quitting';
type DesktopRuntimeStatus = { state: string; message: string; recovery?: CredentialRecovery; keychain?: KeychainPhase };
export class DesktopCredentialError extends Error {
  constructor(readonly recovery: CredentialRecovery, readonly keychain?: KeychainPhase) {
    super("Orchestra could not unlock its protected credentials.");
  }
}
declare global {interface Window {
 orchestraShared?:{connection:SharedServer;close:()=>Promise<void>;copyText:(text:string)=>Promise<DesktopResult>;isOffline?:()=>boolean;onOfflineChange?:(notify:()=>void)=>()=>void};
 orchestra?:{shared?:{list:()=>Promise<DesktopResult>;connect:(input:{name:string;origin:string})=>Promise<DesktopResult>;open:(id:string)=>Promise<DesktopResult>;remove:(id:string)=>Promise<DesktopResult>};mcp?:{inspect:(input:{projectId:string;actorUserId:string;packId?:string;client?:string})=>Promise<DesktopResult>;pair:(input:unknown)=>Promise<DesktopResult>;revoke:(id:string)=>Promise<DesktopResult>};ai?:DesktopAiBridge;status:()=>Promise<DesktopRuntimeStatus>;unlockKeychain?:()=>Promise<void>;waitForRuntime?:()=>Promise<DesktopRuntimeStatus>;bootstrap:()=>Promise<DesktopResult>;completeOnboarding:()=>Promise<DesktopResult>;downloadDocument?:(projectId:string,documentId:string,versionId:string)=>Promise<DesktopResult>}
}}
export class DesktopDocumentUnavailableError extends Error {
  readonly code = "source_access_changed";
  constructor() { super("Cannot verify access. Reopen the source and try again."); }
}
export async function saveDesktopDocument(projectId: string, documentId: string, versionId: string) {
  const operation = window.orchestra?.downloadDocument;
  if (!operation || !versionId) throw new DesktopDocumentUnavailableError();
  let result: DesktopResult;
  try { result = await operation(projectId, documentId, versionId); }
  catch { throw new DesktopDocumentUnavailableError(); }
  // Older bridges used download_failed for both denial and disk failure.
  // Keep the document visible only for an explicit local outcome.
  if (result?.ok === false && result.error?.code === "download_destination_failed") {
    throw new Error("The original could not be saved. Check the destination and try again.");
  }
  if (result?.ok === false && result.error?.code === "download_busy") {
    throw new Error("Finish the current download first.");
  }
  const data = result?.data as { cancelled?: unknown } | undefined;
  if (result?.ok !== true || typeof data?.cancelled !== "boolean") throw new DesktopDocumentUnavailableError();
  return { cancelled: data.cancelled };
}
export function isDesktop(){return typeof window!=='undefined'&&!!window.orchestra;}
export function isSharedDesktop(){return typeof window!=='undefined'&&!!window.orchestraShared;}
export async function desktopBootstrap<T>(): Promise<T> {
  const bridge = window.orchestra;
  if (!bridge) throw new Error('Desktop bridge unavailable');
  const deadline = Date.now() + 180_000;
  const timeout = () => new Error('Local engine startup timed out. Reopen Orchestra to retry.');
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(timeout()); }, 180_000);
  });
  const start = async (): Promise<T> => {
    while (!expired && Date.now() < deadline) {
      const status = await (bridge.waitForRuntime?.() ?? bridge.status());
      if (expired || Date.now() >= deadline) throw timeout();
      if (status.state === 'ready') {
        const result = await bridge.bootstrap();
        if (!result.ok) throw new Error(result.error?.message ?? 'Local bootstrap failed');
        return result.data as T;
      }
      if (status.keychain) throw new DesktopCredentialError('mac-keychain', status.keychain);
      if (status.state === 'failed' && (status.recovery === 'mac-keychain' || status.recovery === 'system-credentials')) {
        throw new DesktopCredentialError(status.recovery);
      }
      if (status.state === 'failed' || status.state === 'stopping') throw new Error(status.message);
      // Compatibility with previous immediate-status bridges. A current host
      // only returns a starting state here after a bounded five-second wait.
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw timeout();
  };
  try { return await Promise.race([start(), bounded]); }
  finally { clearTimeout(timer); }
}
