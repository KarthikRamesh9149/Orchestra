/** Separate ownership process: even SIGKILL of the engine closes its IPC pipe. */
import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {z} from 'zod';
import {supervisePostgres} from './postgres-lifecycle.js';
const config=z.object({executable:z.string().refine(isAbsolute),cluster:z.string().refine(isAbsolute),port:z.number().int().min(1024).max(65535)}).strict();
let stop:(()=>void)|undefined,started=false,closing=false;
function close(){
 if(closing)return;closing=true;
 if(stop)stop();else process.exit(0);
}
process.on('disconnect',close);process.on('SIGTERM',close);process.on('SIGINT',close);
process.on('message',message=>{
 if(started||closing)return;started=true;
 try{
  const value=config.parse(message);
  // Desktop is a single-user cluster. Recycle WAL sooner during large
  // imports and compress full-page images. This is a soft checkpoint
  // target. Never truncate logs or disable durability to meet a disk goal.
  const child=spawn(value.executable,['-D',value.cluster,'-h','127.0.0.1','-p',String(value.port),
    '-c','unix_socket_directories=','-c','max_wal_size=192MB','-c','min_wal_size=64MB',
    '-c','wal_compression=pglz'],{env:{PATH:'',LANG:'C',LC_ALL:'C',TMPDIR:process.env.TMPDIR??''},stdio:'ignore'});
  stop=supervisePostgres(child,value.cluster,ok=>process.exit(ok?0:1));
 }catch{process.exit(1);}
});
