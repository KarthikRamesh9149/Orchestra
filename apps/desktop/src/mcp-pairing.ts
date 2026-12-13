import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {pairingStatus} from './mcp-relay-policy.js';
import {localHttp} from './local-http.js';
import type {HostClient} from './host-client.js';
import {ProtectedSettingsStore,mcpPairingSchema} from './protected-settings.js';
export const pairInputSchema=z.object({projectId:z.string().guid(),packId:z.string().guid(),client:z.enum(['codex','claude','cursor','vscode'])}).strict();
export function pairingSetup(id:string,client:string,executable:string,userData:string){
 const name=`orchestra-desktop-${id.slice(0,8)}`,args=[`--orchestra-mcp=${id}`,`--user-data-dir=${userData}`];
 if(client==='codex')return `[mcp_servers.${name}]\ncommand = ${JSON.stringify(executable)}\nargs = ${JSON.stringify(args)}\n`;
 // VS Code's extension host inherits Node-mode flags. Its MCP env null values
 // remove those flags so the packaged Electron entry point starts as Electron.
 return JSON.stringify(client==='vscode'?{servers:{[name]:{type:'stdio',command:executable,args,env:{ELECTRON_RUN_AS_NODE:null,NODE_OPTIONS:null,VSCODE_INSPECTOR_OPTIONS:null}}}}:{mcpServers:{[name]:{command:executable,args}}},null,2);
}
const inspectInput = z.object({
 actorUserId:z.string().guid(),projectId:z.string().guid(),packId:z.string().guid().optional(),
 client:pairInputSchema.shape.client.optional()
}).strict().refine(input=>Boolean(input.packId)===Boolean(input.client));
const verification = z.object({version:z.literal(1),verified:z.array(z.string().guid()).max(8)}).strict();

export async function currentDesktopScope(host:HostClient){
 const result=await host.request({operation:'local.bootstrap'});
 if(!result.ok)throw new Error('Runtime unavailable');
 const owner=z.object({
  user:z.object({id:z.string().guid(),orgId:z.string().guid(),workspaceRoleDefault:z.enum(['manager','dev'])}),
  workspaces:z.array(z.object({projectId:z.string().guid(),organizationId:z.string().guid(),role:z.string(),current:z.boolean()}))
 }).parse(result.data);
 const current=owner.workspaces.filter(row=>row.current);
 if(current.length!==1||current[0]!.organizationId!==owner.user.orgId||!['manager','dev'].includes(current[0]!.role))
  throw new Error('No active project');
 return {actorUserId:owner.user.id,projectId:current[0]!.projectId};
}

export async function inspectDesktopPairings(input:unknown,host:HostClient,settings:ProtectedSettingsStore,executable:string,userData:string){
 const scope=inspectInput.parse(input);
 const current=await currentDesktopScope(host);
 if(current.actorUserId!==scope.actorUserId||current.projectId!==scope.projectId)throw new Error('Workspace changed');
 const rows=((await settings.read()).mcp??[]).filter(row=>row.projectId===scope.projectId);
 const matching=rows.filter(row=>row.packId===scope.packId&&row.client===scope.client&&pairingStatus(row)==='active');
 const verified=new Set<string>();
 if(matching.length&&scope.packId&&scope.client){
  // Inspect only the requested grant set over the private engine channel.
  // A missing or older verifier leaves the local record available for revocation.
  const result=await host.request({operation:'desktop.mcp.inspect',...current,packId:scope.packId,client:scope.client,
   grants:matching.map(row=>({tokenId:row.tokenId,expiresAt:row.expiresAt,tokenHash:createHash('sha256').update(row.token).digest('hex')}))
  }).catch(()=>null);
  const proof=verification.safeParse(result?.ok?result.data:null);
  if(proof.success)for(const id of proof.data.verified)verified.add(id);
  const latest=await currentDesktopScope(host);
  if(latest.actorUserId!==current.actorUserId||latest.projectId!==current.projectId)throw new Error('Workspace changed');
 }
 return {version:1,...current,pairings:rows.map(row=>{
  const {id,projectId,packId,client,expiresAt}=row;
  const local=pairingStatus(row);
  const status=local!=='active'?local:!matching.includes(row)?'stored':verified.has(row.tokenId)?'active':'unverified';
  return {id,projectId,packId,client,expiresAt,status,
   ...(status==='active'?{setup:pairingSetup(id,client,executable,userData)}:{})};
 })};
}

export async function createDesktopPairing(input:unknown,host:HostClient,settings:ProtectedSettingsStore){
 const parsed=pairInputSchema.parse(input);const current=await settings.read();
 if(parsed.projectId!==(await currentDesktopScope(host)).projectId)throw new Error('Workspace changed');
 // The protected store has a global eight-entry bound. A workspace may no
 // longer be accessible, but its expired grants must not block other projects.
 // Retain every unexpired record, including older revoke-only bindings. Only
 // commit the pruning in the same protected write as a successful pairing.
 const retained=(current.mcp??[]).filter(row=>pairingStatus(row)!=='expired');
 if(retained.length>=8)throw new Error('Remove an old pairing first');
 const pack=await localHttp(new Request(`orchestra://app/v1/projects/${parsed.projectId}/agent-context-packs/${parsed.packId}`),host);
 if(!pack.ok)throw new Error('Preflight unavailable');
 z.object({data:z.object({id:z.literal(parsed.packId)})}).parse(await pack.json());
 const expiresAt=new Date(Date.now()+7*86400000).toISOString();
 const created=await localHttp(new Request('orchestra://app/v1/mcp/tokens',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({label:`Desktop ${parsed.client} Preflight`,mode:'local_dev',projectIds:[parsed.projectId],contextPackId:parsed.packId,allowedTools:['orchestra.get_context_pack','orchestra.record_agent_run'],allowControlledWrites:true,expiresAt})}),host,true);
 if(!created.ok)throw new Error('Scoped token could not be created');
 const raw:unknown=await created.json();
 const {data:{tokenRecord:{id:tokenId}}}=z.object({data:z.object({tokenRecord:z.object({id:z.string().guid()})})}).parse(raw);
 try{
  // Never silently downgrade to an older server's project-wide token.
  const {data}=z.object({data:z.object({token:z.string(),tokenRecord:z.object({contextPackId:z.literal(parsed.packId)})})}).parse(raw);
  const pairing=mcpPairingSchema.parse({id:randomUUID(),...parsed,bindingVersion:1,token:data.token,tokenId,expiresAt});
  await settings.write({...current,mcp:[...retained,pairing]});
  return {id:pairing.id,projectId:pairing.projectId,packId:pairing.packId,client:pairing.client,expiresAt};
 }catch(error){
  const removed=await localHttp(new Request(`orchestra://app/v1/mcp/tokens/${tokenId}/revoke`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),host,true);
  if(!removed.ok)throw new Error('Pairing failed and token retirement could not be confirmed');
  throw error;
 }
}
export async function revokeDesktopPairing(id:unknown,host:HostClient,settings:ProtectedSettingsStore){
 const parsed=z.string().guid().parse(id),current=await settings.read();const pairing=current.mcp?.find(value=>value.id===parsed);
 if(!pairing||pairing.projectId!==(await currentDesktopScope(host)).projectId)throw new Error('Pairing unavailable');
 const result=await localHttp(new Request(`orchestra://app/v1/mcp/tokens/${pairing.tokenId}/revoke`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),host,true);
 if(!result.ok)throw new Error('Server revocation not confirmed');
 await settings.write({...current,mcp:current.mcp!.filter(value=>value.id!==parsed)});return {revoked:true};
}
