import {packager} from '@electron/packager';
import {sealDevelopmentResources} from './internal-seal.mjs';
import {access,readFile,writeFile,cp,rm,lstat,realpath} from 'node:fs/promises';
import {verifyNativeBundle} from '../src/integrity.ts';
import {normalizeRuntimeLinks} from './runtime-links.mjs';
import {resolve,join,relative,isAbsolute} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {assertNativePackagePins} from '../../../scripts/desktop/native-pins.mjs';
import {withNativeBuildLock} from '../../../scripts/desktop/native-build-inputs.mjs';
import {verifyNativeBuild} from '../../../scripts/desktop/native-stage.mjs';
import {electronPackageOptions} from '../../../scripts/desktop/electron-security.mjs';
import {verifyPackagedBackend} from '../../../scripts/desktop/verify-backend-emit.mjs';
import {createRuntimeDependencyCheck} from '../../../scripts/desktop/verify-runtime-dependencies.mjs';
import {ignoreDesktopInput,verifyPackagedApplication} from './verify-application.mjs';
import {ELECTRON_NOTICES,FIRST_PARTY_LICENSE_NAME,FIRST_PARTY_LICENSE_SHA256} from '../../../scripts/desktop/package-notices.mjs';
export {FIRST_PARTY_LICENSE_NAME};
export async function copyElectronNotices(buildPath,resources){
 const directory=await lstat(resources);
 if(!directory.isDirectory()||directory.isSymbolicLink())throw new Error('Electron notices require a regular directory');
 const relativeResources=relative(buildPath,resources);
 if(!relativeResources||relativeResources.startsWith('..')||isAbsolute(relativeResources)||
    await realpath(resources)!==join(await realpath(buildPath),relativeResources))
  throw new Error('Electron notices must stay inside the staged app');
 // Check both inputs before writing either. Never follow a linked input or
 // replace a destination created by the framework or another packaging hook.
 const copies=await Promise.all(Object.entries(ELECTRON_NOTICES).map(async ([name,target])=>{
  const source=join(buildPath,name);
  if(!(await lstat(source)).isFile())throw new Error('Electron notice must be a regular file');
  const bytes=await readFile(source);
  if(!bytes.toString('utf8').trim())throw new Error('Empty Electron notice: '+name);
  return {target,bytes};
 }));
 for(const {target,bytes} of copies)await writeFile(join(resources,target),bytes,{flag:'wx',mode:0o644});
}
function assertFirstPartyLicense(bytes){
 if(createHash('sha256').update(bytes).digest('hex')!==FIRST_PARTY_LICENSE_SHA256)throw new Error('Unexpected first-party license: reviewed Apache-2.0 text required');
}
export async function readFirstPartyLicense(path){
 const stat=await lstat(path);
 if(!stat.isFile()||stat.isSymbolicLink())throw new Error('First-party license must be a regular file');
 const bytes=await readFile(path);assertFirstPartyLicense(bytes);return bytes;
}
export async function writeFirstPartyLicense(directory,bytes){
 assertFirstPartyLicense(bytes);
 const stat=await lstat(directory);
 if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('First-party license destination must be a regular directory');
 // Never replace Electron's LICENSE, another notice, or a pre-existing link/file.
 await writeFile(join(directory,FIRST_PARTY_LICENSE_NAME),bytes,{flag:'wx',mode:0o644});
}
async function main(){
const root=resolve(import.meta.dirname,'../../..');
const firstPartyLicense=await readFirstPartyLicense(join(root,'LICENSE'));
const {version,devDependencies}=JSON.parse(await readFile(join(root,'apps/desktop/package.json'),'utf8'));
const lock=JSON.parse(await readFile(join(root,'apps/desktop/package-lock.json'),'utf8'));
const electronVersion=devDependencies?.electron;
if(!/^\d+\.\d+\.\d+$/.test(electronVersion)||electronVersion!==lock.packages?.['node_modules/electron']?.version)throw new Error('Electron must use the reviewed, exact locked version');
const electronInput=electronPackageOptions({electronVersion,platform:process.platform,arch:process.arch});
const runtime=join(root,'.desktop/runtime');
// Reject unsafe native links before the general dependency link normalizer runs.
await verifyNativeBundle(runtime);
const {buildProvenanceSha256}=await verifyNativeBuild(join(root,'.desktop/native/darwin-arm64'));
const manifestBytes=await readFile(join(runtime,'native-manifest.json'));
const manifest=JSON.parse(manifestBytes);
if(manifest.platform!==`${process.platform}-${process.arch}`)throw new Error('A matching native runtime is required; cross-platform qualification cannot be skipped');
assertNativePackagePins(manifest,buildProvenanceSha256);
await access(join(root,'apps/desktop/dist/main.cjs'));
// Normalization rewrites the Prisma client link. Compare the literal
// prepared target first, including when packager receives a reused stage.
const dependencies=await createRuntimeDependencyCheck(root);
const prepared=dependencies.verify(runtime);
let staged;
await normalizeRuntimeLinks(runtime);
const stagingRoot=join(root,'.desktop/packages',randomUUID());
const outputs=await packager({...electronInput,icon:join(root,'apps/desktop/assets/Orchestra.icns'),protocols:[{name:'Orchestra Desktop Slack authorization',schemes:['orchestra-desktop']}],dir:join(root,'apps/desktop'),name:'Orchestra Desktop Internal',appBundleId:'dev.orchestra.desktop.internal',appVersion:version,electronVersion,platform:process.platform,arch:process.arch,out:stagingRoot,overwrite:false,asar:true,prune:false,ignore:[ignoreDesktopInput],extraResource:[runtime],afterCopyExtraResources:[async ({buildPath})=>{
 // Packager's default fs.cp expands relative links into absolute paths back to
 // the build machine. Replace only its fresh staging copy, preserving links.
 const destination=join(await realpath(buildPath),'Orchestra Desktop Internal.app/Contents/Resources/runtime');
 await access(join(destination,'native-manifest.json'));
 await rm(destination,{recursive:true});
 await cp(runtime,destination,{recursive:true,verbatimSymlinks:true});
 await verifyNativeBundle(destination);
 staged=dependencies.verify(destination);
 await normalizeRuntimeLinks(destination);
 // afterCopyExtraResources runs before Mac integrity processing and signing.
 const resources=join(buildPath,'Orchestra Desktop Internal.app/Contents/Resources');
 await copyElectronNotices(buildPath,resources);
 await writeFirstPartyLicense(resources,firstPartyLicense);
}]});
if(outputs.length!==1||!staged||process.platform!=='darwin')throw new Error('Expected one verified internal Mac package');
for(const output of outputs){
 await writeFirstPartyLicense(output,firstPartyLicense);
 if(process.platform==='darwin'){
  await sealDevelopmentResources(output,stagingRoot);
  const packagedRuntime=join(output,'Orchestra Desktop Internal.app/Contents/Resources/runtime');
  await verifyNativeBundle(packagedRuntime);
  const packagedManifest=await readFile(join(packagedRuntime,'native-manifest.json'));
  if(!packagedManifest.equals(manifestBytes))throw new Error('Packaged native manifest differs from the verified runtime');
  console.log('Verified native build and package',JSON.stringify({buildProvenanceSha256,
    nativeManifestSha256:createHash('sha256').update(packagedManifest).digest('hex')}));
  const backend=await verifyPackagedBackend(root,join(packagedRuntime,'backend/dist'));
  const application=await verifyPackagedApplication(root,join(output,'Orchestra Desktop Internal.app/Contents/Resources'));
  console.log('Verified clean backend emit',JSON.stringify(backend));
  console.log('Verified application inputs',JSON.stringify(application));
  const packaged=dependencies.verify(packagedRuntime);
  const receipt=await dependencies.record(stagingRoot,{prepared,staged,packaged,artifacts:{
    buildProvenanceSha256,nativeManifestSha256:createHash('sha256').update(packagedManifest).digest('hex'),
    backendSha256:backend.sha256,desktopSha256:application.desktop.sha256,
    rendererSha256:application.renderer.sha256,prismaSha256:application.prisma.sha256
  }});
  console.log('Verified runtime dependencies',JSON.stringify(receipt));
 }
}
console.log(outputs.join('\n'));
await writeFile(join(root,'.desktop/latest-package.txt'),outputs[0]+'\n');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await withNativeBuildLock(resolve(import.meta.dirname,'../../../.desktop'),main);
