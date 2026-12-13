import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../src/desktop/postgres-watchdog.ts',import.meta.url));
const parentOf = pid => {
  const rows = execFileSync('/bin/ps',['-axo','pid=,ppid='],{encoding:'utf8',timeout:3000})
    .trim().split('\n').map(row => row.trim().split(/\s+/).map(Number));
  return rows.find(([child])=>child===pid)?.[1];
};

// A real process receives signals. It never speaks SQL or opens a socket.
// Check process ancestry with ps. Never signal an identity from the marker.
for (const mode of ['delayed','failed','stale-marker','signal']) {
  test('native watchdog observes a '+mode+' postmaster exit', {skip:process.platform==='win32'}, async()=>{
    const root=mkdtempSync((process.platform==='darwin'?'/private/tmp/':'/tmp/')+'orch-owner-');
    const executable=join(root,'child'), marker=join(root,'postmaster.pid');
    const childSource=[
      '#!'+process.execPath,
      'const fs=require("node:fs"), root=process.argv[3], file=root+"/postmaster.pid";',
      'const mode='+JSON.stringify(mode)+';',
      'process.on("SIGINT",()=>setTimeout(()=>{',
      ' if(mode!=="stale-marker")fs.unlinkSync(file);',
      ' if(mode==="signal") process.kill(process.pid,"SIGKILL");',
      ' process.exit(mode==="failed"?23:0);',
      '},180));',
      'fs.writeFileSync(file+".pending",String(process.pid));',
      'fs.renameSync(file+".pending",file);',
      'setTimeout(()=>process.exit(3),6000);'
    ];
    writeFileSync(executable,childSource.join('\n'),{mode:0o700});
    const owner=spawn(process.execPath,['--import',import.meta.resolve('tsx'),script],{
      cwd:root,env:{PATH:'',LANG:'C',TMPDIR:root},stdio:['ignore','ignore','ignore','ipc']
    });
    const exit=once(owner,'exit');
    try {
      owner.send({cluster:root,executable,port:32456});
      for(let n=0;n<100&&!existsSync(marker)&&owner.exitCode===null;n++)await delay(30);
      const pid=Number(readFileSync(marker,'utf8'));
      assert.equal(parentOf(pid),owner.pid);
      const start=performance.now();
      owner.disconnect();
      const [code,signal]=await exit;
      assert.equal(code,mode==='delayed'?0:1);
      assert.equal(signal,null);
      assert(performance.now()-start>=150,'Owner exited without waiting for the child');
      assert.equal(parentOf(pid),undefined);
      assert.equal(existsSync(marker),mode==='stale-marker');
    } finally {
      if(owner.connected)owner.disconnect();
      await exit;
      rmSync(root,{recursive:true,force:true});
    }
  });
}
