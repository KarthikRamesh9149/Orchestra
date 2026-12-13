import {Prisma,type PrismaClient} from '@prisma/client';
import {desktopSlackBatchSchema} from './slack-contract.js';
import {lockDesktopImport} from './source-access.js';
import {authorizeActiveProject,requireAuthorizedProjectRole} from '../lib/auth/authorization.js';
import {MessageIngestionService} from '../modules/communications/message-ingestion.service.js';
import {MessageNormalizerService} from '../modules/communications/message-normalizer.service.js';
import {PostgresJobDispatcher} from '../lib/jobs/postgres.js';
import {JobNames} from '../lib/jobs/types.js';
import {jobKeys} from '../lib/jobs/keys.js';

/** Called only from the private native-parent IPC, not a renderer/API route. */
export async function ingestDesktopSlack(prisma:PrismaClient,actor:{id:string;orgId:string},value:unknown){
 const input=desktopSlackBatchSchema.parse(value);
 requireAuthorizedProjectRole(await authorizeActiveProject(prisma,{userId:actor.id,orgId:actor.orgId,projectId:input.projectId}),['manager']);
 return prisma.$transaction(async tx=>{
  // Serialize this connector's create/upsert and all its evidence effects.
  await lockDesktopImport(tx,actor,'slack',input.projectId);
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`desktop-slack:${input.projectId}`},0))::text`;
  const existing=await tx.communicationConnector.findUnique({where:{projectId_provider:{projectId:input.projectId,provider:'slack'}}});
  const config=existing?.configJson as {desktop?:boolean;teamId?:string;channelIds?:string[];desktopActiveChannels?:string[];snapshotCutoffs?:Record<string,number>;
   snapshotProgress?:Record<string,{timestamp:number;lastIndex:number}>}|null;
  if(existing&&(!config?.desktop||config.teamId!==input.teamId||existing.createdBy!==actor.id||existing.credentialsRef))throw new Error('Different Slack connector already belongs to this project');
  const previousCutoff=config?.snapshotCutoffs?.[input.channel.id]??0;
  const active=config?.snapshotProgress?.[input.channel.id];
  const window=input.snapshot,batch=window?.batch;
  if(existing&&window&&(window.latestMs<=previousCutoff||active&&
   (window.latestMs<active.timestamp||(window.latestMs===active.timestamp&&!!batch&&batch.index<=active.lastIndex)))){
   return {connectorId:existing.id,channelId:input.channel.id,messageCount:0,deletedMessageCount:0,superseded:true};
  }
  if(batch&&batch.index>0&&(!active||active.timestamp!==window!.latestMs||active.lastIndex!==batch.index-1)){
   throw new Error('Slack continuation does not follow its last saved batch');
  }
  const revokedWithoutRetention=existing?.status==='revoked'&&
   (existing.providerCursorJson as {desktopRetained?:boolean}|null)?.desktopRetained!==true;
  if(revokedWithoutRetention){
   await tx.$executeRaw`UPDATE communication_messages SET raw_metadata_json=COALESCE(raw_metadata_json,'{}'::jsonb)
    || '{"desktopWithdrawn":true}'::jsonb WHERE connector_id=${existing.id}::uuid AND project_id=${input.projectId}::uuid`;
  }
  const channelIds=[...new Set([...(revokedWithoutRetention?[]:config?.channelIds??[]),input.channel.id])];
  const snapshotCutoffs={...config?.snapshotCutoffs,...(window&&(!batch||batch.final)?{[input.channel.id]:window.latestMs}:{})};
  const snapshotProgress={...config?.snapshotProgress};
  if(window){if(batch&&!batch.final)snapshotProgress[input.channel.id]={timestamp:window.latestMs,lastIndex:batch.index};else delete snapshotProgress[input.channel.id];}
  const previousLive=existing?.status==='revoked'?[]:config?.desktopActiveChannels??config?.channelIds??[];
  const desktopActiveChannels=[...new Set([...previousLive,input.channel.id])];
  const configJson={desktop:true,teamId:input.teamId,channelIds,desktopActiveChannels,snapshotCutoffs,snapshotProgress};
  const connector=await tx.communicationConnector.upsert({where:{projectId_provider:{projectId:input.projectId,provider:'slack'}},
   create:{projectId:input.projectId,provider:'slack',accountLabel:input.teamName,status:'connected',createdBy:actor.id,configJson},
   update:{configJson,status:'connected',providerCursorJson:{}}});
  const permalink=(ts:string)=>`https://app.slack.com/client/${input.teamId}/${input.channel.id}/p${ts.replace('.','')}`;
  const iso=(ts:string)=>new Date(Number(ts)*1000).toISOString();
  const deletedTimestamps=new Set(input.deletedTimestamps);
  const messages=input.messages.filter(message=>!deletedTimestamps.has(message.ts));
  const providerId=(ts:string)=>`${input.channel.id}:${ts}`;
  const liveIds=messages.map(message=>providerId(message.ts));
  const threads=[...new Set(messages.map(message=>message.threadTs))].map(ts=>({providerThreadId:providerId(ts),subject:`#${input.channel.name}`,participants:[],startedAt:iso(ts),threadUrl:permalink(ts),rawMetadata:{teamId:input.teamId,channelId:input.channel.id}}));
  const messageScope={projectId:input.projectId,connectorId:connector.id,provider:'slack' as const};
  if(liveIds.length){
   await tx.communicationMessage.updateMany({where:{...messageScope,providerMessageId:{in:liveIds},isDeletedByProvider:true},data:{isDeletedByProvider:false}});
  }
  let result:unknown={createdMessageCount:0};
  if(messages.length){const batch=new MessageNormalizerService().normalizeBatch({projectId:input.projectId,connectorId:connector.id,provider:'slack',threads,messages:messages.map(message=>({providerThreadId:providerId(message.threadTs),providerMessageId:providerId(message.ts),senderLabel:message.user,senderExternalRef:message.user,sentAt:iso(message.ts),bodyText:message.text,messageType:'user',providerPermalink:permalink(message.ts),rawMetadata:{teamId:input.teamId,channelId:input.channel.id,providerTs:message.ts},replyToProviderMessageId:message.threadTs===message.ts?null:providerId(message.threadTs)}))});
   // Existing ingestion enqueues durable indexing, without approving truth.
   result=await new MessageIngestionService(tx as unknown as PrismaClient,new PostgresJobDispatcher(tx as unknown as PrismaClient)).ingestNormalizedBatch(batch);
  }
  const withdrawn:Prisma.CommunicationMessageWhereInput[]=[];
  if(deletedTimestamps.size)withdrawn.push({providerMessageId:{in:[...deletedTimestamps].map(providerId)}});
  // Retain positive sightings across crash/restart without storing source
  // text or a growing manifest of IDs in the encrypted settings.
  const multiBatch=!!batch&&(batch.index>0||!batch.final);
  if(multiBatch&&liveIds.length){
   await tx.$executeRaw(Prisma.sql`UPDATE communication_messages
    SET raw_metadata_json=COALESCE(raw_metadata_json,'{}'::jsonb)||jsonb_build_object('desktopSnapshotMs',${String(window!.latestMs)})
    WHERE project_id=${input.projectId}::uuid AND connector_id=${connector.id}::uuid AND provider_message_id IN (${Prisma.join(liveIds)})`);
  }
  if(window?.complete&&!multiBatch){
   // Replies to older roots were not enumerated. An absence is authoritative
   // only inside the fully fetched channel window (including the thread root).
   const dates={gte:new Date(window.oldestMs),lte:new Date(window.latestMs)};
   withdrawn.push({sentAt:dates,providerMessageId:{startsWith:`${input.channel.id}:`,notIn:liveIds},
    thread:{startedAt:dates}});
  }
  let deletedMessageCount=withdrawn.length
   ? (await tx.communicationMessage.updateMany({where:{...messageScope,isDeletedByProvider:false,OR:withdrawn},data:{isDeletedByProvider:true}})).count
   : 0;
  if(window?.complete&&multiBatch){
   const previous=new Date(window.oldestMs),latest=new Date(window.latestMs);
   deletedMessageCount+=await tx.$executeRaw`UPDATE communication_messages m SET is_deleted_by_provider=true
    FROM communication_threads t WHERE m.thread_id=t.id AND m.project_id=${input.projectId}::uuid
    AND m.connector_id=${connector.id}::uuid AND m.provider='slack' AND NOT m.is_deleted_by_provider
    AND starts_with(m.provider_message_id,${input.channel.id+':'}) AND m.sent_at BETWEEN ${previous} AND ${latest}
    AND t.started_at BETWEEN ${previous} AND ${latest}
    AND m.raw_metadata_json->>'desktopSnapshotMs' IS DISTINCT FROM ${String(window.latestMs)}`;
  }
  await tx.communicationConnector.update({where:{id:connector.id},data:{...(!batch||batch.final?{lastSyncedAt:new Date()}:{}),lastError:null}});
  // A positive sighting can restore the same revision after withdrawal. Its
  // chunks were retired, but its original durable job may still be complete.
  const saved=await tx.communicationMessage.findMany({where:{...messageScope,providerMessageId:{in:liveIds},isDeletedByProvider:false},select:{id:true,bodyHash:true}});
  for(const message of saved){const key=jobKeys.indexCommunicationMessage(message.id,message.bodyHash);
   const payload=JSON.stringify({messageId:message.id,idempotencyKey:key});
   await tx.$executeRaw`WITH repaired AS (
    INSERT INTO desktop_jobs(name,idempotency_key,payload)
    SELECT ${JobNames.indexCommunicationMessage},${key},${payload}::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM communication_message_chunks
      WHERE message_id=${message.id}::uuid AND metadata_json->>'sourceBodyHash'=${message.bodyHash})
    ON CONFLICT(name,idempotency_key) DO UPDATE SET status='queued',
      attempts=CASE WHEN desktop_jobs.status='completed' OR desktop_jobs.failure_code='ai_revoked' THEN 0 ELSE desktop_jobs.attempts END,
      failure_code=NULL,available_at=now(),updated_at=now()
    WHERE desktop_jobs.payload=EXCLUDED.payload AND (desktop_jobs.status='completed' OR
      (desktop_jobs.status='failed' AND (desktop_jobs.attempts<desktop_jobs.max_attempts OR desktop_jobs.failure_code='ai_revoked')))
    RETURNING name,idempotency_key
   ) UPDATE job_runs r SET status='pending',last_error=NULL,finished_at=NULL
       FROM repaired f WHERE r.job_type=f.name AND r.idempotency_key=f.idempotency_key`;
  }
  return {connectorId:connector.id,channelId:input.channel.id,messageCount:messages.length,deletedMessageCount,result};
 },{timeout:30000});
}
