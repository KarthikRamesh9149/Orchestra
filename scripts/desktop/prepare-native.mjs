import {mkdir,writeFile,cp,mkdtemp,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {createNativeInventory,verifyNativeBundle} from '../../apps/desktop/src/integrity.ts';
import {normalizeRuntimeLinks} from '../../apps/desktop/scripts/runtime-links.mjs';
import {publishPreparedRuntime,withNativeBuildLock} from './native-build-inputs.mjs';
import {copyNativeInstall,verifyNativeBuild} from './native-stage.mjs';
import {relocateNativeInstall} from './native-relocation.mjs';
import {stageRuntimeDependencies} from './runtime-dependencies.mjs';
import {normalizeFontAttribution} from './font-attribution.mjs';
import {assertNativePackagePins,nativeVersions,nodeArchiveSha256} from './native-pins.mjs';
const root=resolve(import.meta.dirname,'../..');
if(process.platform!=='darwin'||process.arch!=='arm64')throw new Error('Native preparation requires a qualified target recipe; Windows remains blocked');
await withNativeBuildLock(join(root,'.desktop'),async()=>{
const native=join(root,'.desktop/native/darwin-arm64');
const runtime=await mkdtemp(join(root,'.desktop/runtime-build-'));
const {pg,buildProvenanceSha256}=await copyNativeInstall(native,runtime);
await relocateNativeInstall(pg);
if(execFileSync(join(pg,'bin/postgres'),['--version'],{encoding:'utf8'}).trim()!==`postgres (PostgreSQL) ${nativeVersions.postgres}`)throw new Error('Unexpected PostgreSQL executable version');
const stage=await mkdtemp(join(root,'.desktop/node-stage-'));
try{
const archive=join(stage,'node.tar.gz');
const response=await fetch(`https://nodejs.org/dist/v${nativeVersions.node}/node-v${nativeVersions.node}-darwin-arm64.tar.gz`);
if(!response.ok)throw new Error('Node download failed');
const bytes=Buffer.from(await response.arrayBuffer());
if(createHash('sha256').update(bytes).digest('hex')!==nodeArchiveSha256)throw new Error('Node checksum mismatch');
await writeFile(archive,bytes,{flag:'wx'});
execFileSync('/usr/bin/tar',['-xf',archive,'--strip-components=1','-C',stage]);
if(execFileSync(join(stage,'bin/node'),['--version'],{encoding:'utf8'}).trim()!==`v${nativeVersions.node}`)throw new Error('Unexpected standalone Node executable version');
await mkdir(join(runtime,'native/node/bin'),{recursive:true});
await cp(join(stage,'bin/node'),join(runtime,'native/node/bin/node'));
await cp(join(stage,'LICENSE'),join(runtime,'native/node/LICENSE'));
}finally{await rm(stage,{recursive:true,force:true});}
// Validate native links before any general dependency link normalization.
const inventory=await createNativeInventory(runtime);
await cp(join(root,'dist/src'),join(runtime,'backend/dist/src'),{recursive:true});
const runtimeDependencies=await stageRuntimeDependencies({sourceRoot:root,destination:join(runtime,'backend/node_modules')});
await writeFile(join(runtime,'runtime-dependencies.json'),JSON.stringify(runtimeDependencies,null,2)+'\n');
const fontAttribution=await normalizeFontAttribution({sourceModules:join(root,'node_modules'),stagedModules:join(runtime,'backend/node_modules'),specificationPath:join(root,'docs/desktop/third-party/pdf-standard-fonts-transform.json')});
await writeFile(join(runtime,'font-attribution-transform.json'),JSON.stringify(fontAttribution,null,2)+'\n');
// Only the deployment inputs used by the native host belong in the package.
await mkdir(join(runtime,'backend/prisma'));
await cp(join(root,'prisma/schema.prisma'),join(runtime,'backend/prisma/schema.prisma'));
await cp(join(root,'prisma/migrations'),join(runtime,'backend/prisma/migrations'),{recursive:true});
await writeFile(join(runtime,'backend/package.json'),JSON.stringify({private:true,type:'module'}));
await cp(join(root,'apps/beta-web/dist'),join(runtime,'ui'),{recursive:true});
// Preserve pinned supplemental upstream notices alongside the internal runtime.
await cp(join(root,'docs/desktop/third-party'),join(runtime,'third-party-notices'),{recursive:true});
await normalizeRuntimeLinks(runtime);
const manifest={platform:'darwin-arm64',...nativeVersions,internal:true,buildProvenanceSha256,nodeArchiveSha256,...inventory};
assertNativePackagePins(manifest,(await verifyNativeBuild(native)).buildProvenanceSha256);
const manifestBytes=JSON.stringify(manifest,null,2);
await writeFile(join(runtime,'native-manifest.json'),manifestBytes,{flag:'wx'});
await verifyNativeBundle(runtime);
await publishPreparedRuntime(join(root,'.desktop'),runtime);
console.log('Private Mac runtime assembled. No Windows or clean-machine certification implied.',JSON.stringify({
  buildProvenanceSha256,nativeManifestSha256:createHash('sha256').update(manifestBytes).digest('hex'),
}));
});
