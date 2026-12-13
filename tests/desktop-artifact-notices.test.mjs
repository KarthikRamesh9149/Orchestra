import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,link,cp} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {aggregateArtifactNotices,renderArtifactNotices} from '../scripts/desktop/artifact-notices.mjs';
import {NOTICE_MANIFEST,NOTICE_TEXT,renderBuildNotices,sha256} from '../scripts/desktop/build-notices.mjs';
import {normalizeFontAttribution} from '../scripts/desktop/font-attribution.mjs';
const require=createRequire(new URL('../apps/desktop/package.json',import.meta.url));
const {createPackage}=await import(pathToFileURL(require.resolve('@electron/asar')).href);

async function fixture(){
 const temp=await mkdtemp(join(tmpdir(),'orch-artifact-notices-')),root=join(temp,'package');
 const resources=join(root,'Fixture.app/Contents/Resources'),runtime=join(resources,'runtime');
 async function put(path,text){await mkdir(join(path,'..'),{recursive:true});await writeFile(path,text);}
 const report={formatVersion:1,complete:false,outputs:[{path:'index.js',sha256:sha256('fixture();'),bytes:10}],packages:[],missingNoticeLocations:[],componentReviewRequired:[]};
 for(const dir of [join(temp,'asar/dist'),join(runtime,'ui')]){
  await put(join(dir,'index.js'),'fixture();');await put(join(dir,NOTICE_MANIFEST),JSON.stringify(report));await put(join(dir,NOTICE_TEXT),renderBuildNotices(report));
 }
 const native=[];for(const path of ['native/node/LICENSE','native/pgsql/POSTGRESQL-LICENSE','native/pgsql/PGVECTOR-LICENSE','native/pgsql/OPENSSL-LICENSE']){
  await put(join(runtime,path),'fixture native notice');native.push({path,sha256:sha256('fixture native notice')});
 }
 await put(join(runtime,'native-manifest.json'),JSON.stringify({platform:'darwin-arm64',node:'fixture',postgres:'fixture',pgvector:'fixture',files:native}));
 await put(join(runtime,'backend/node_modules/dep/package.json'),JSON.stringify({name:'dep',version:'1',license:'MIT'}));
 await put(join(runtime,'third-party-notices/dep.txt'),'fixture recovered license');
 await put(join(runtime,'third-party-notices/manifest.json'),JSON.stringify([{package:'dep',version:'1',file:'dep.txt',sha256:sha256('fixture recovered license')} ]));
 await put(join(runtime,'third-party-notices/recovered-notices.json'),JSON.stringify({notices:[],unresolved:[]}));
 await put(join(root,'LICENSE'),'fixture Electron notice');await put(join(root,'LICENSES.chromium.html'),'<p>fixture Chromium notice</p>');
 for(const [outside,inside] of [['LICENSE','ELECTRON-LICENSE.txt'],['LICENSES.chromium.html','CHROMIUM-LICENSES.html']])
  await cp(join(root,outside),join(resources,inside));
 for(const target of [root,resources])
  await cp(fileURLToPath(new URL('../LICENSE',import.meta.url)),join(target,'ORCHESTRA-LICENSE.txt'));
 await createPackage(join(temp,'asar'),join(resources,'app.asar'));
 return {temp,root,runtime};
}
test('exact artifact aggregates backend supplements, Electron, native and flattened build evidence',async()=>{
 const {temp,root}=await fixture();
 try{const report=await aggregateArtifactNotices(root,{includeText:true});
  assert.equal(report.complete,false);assert.equal(report.builds.length,2);assert.deepEqual(report.gaps,[]);assert.deepEqual(report.integrityErrors,[]);
  assert.equal(report.backend.unresolvedAfterSupplementalNotices.length,0);assert.equal(report.native.notices.length,4);assert.equal(report.electron.length,2);
  assert.equal(report.standaloneElectron.length,2);assert.equal(report.firstParty.length,2);
  assert.deepEqual(report.standaloneElectron.map(item=>item.sha256),report.electron.map(item=>item.sha256));
  assert.match(renderArtifactNotices(report),/fixture recovered license/);assert.match(renderArtifactNotices(report),/fixture Chromium notice/);
 }finally{await rm(temp,{recursive:true,force:true});}
});
test('stale UI output and supplemental hashes are failures, never evidence of closure',async()=>{
 const {temp,root,runtime}=await fixture();
 try{await writeFile(join(runtime,'ui/index.js'),'changed();');await writeFile(join(runtime,'third-party-notices/dep.txt'),'changed notice');
  const report=await aggregateArtifactNotices(root);
  assert(report.integrityErrors.some(e=>e.includes('Stale frontend')));assert(report.integrityErrors.some(e=>e.includes('Hash mismatch')));
  assert.equal(report.backend.unresolvedAfterSupplementalNotices.length,1);
 }finally{await rm(temp,{recursive:true,force:true});}
});
test('old packages retain explicit build gaps and cannot be silently backfilled',async()=>{
 const {temp,root,runtime}=await fixture();
 try{await rm(join(runtime,'ui',NOTICE_MANIFEST));const report=await aggregateArtifactNotices(root);
  assert.equal(report.builds.length,1);assert(report.gaps.some(g=>g.includes('frontend')));
  const cli=fileURLToPath(new URL('../scripts/desktop/artifact-notices.mjs',import.meta.url));
  for(const mode of [[],['--text']]){
   const result=spawnSync(process.execPath,[cli,root,...mode],{encoding:'utf8'});
   assert.equal(result.status,1);assert.match(result.stdout,/Missing frontend build notice manifest/);
  }
 }finally{await rm(temp,{recursive:true,force:true});}
});
test('missing and changed flattened notices fail even with a matching rendered summary',async()=>{
 const {temp,root,runtime}=await fixture();
 try{
  const path=join(runtime,'ui',NOTICE_MANIFEST),report=JSON.parse(await readFile(path));
  report.packages=[{name:'dep',version:'1',path:'node_modules/dep',notices:[],references:[]}];
  async function save(){
   await writeFile(path,JSON.stringify(report));
   await writeFile(join(runtime,'ui',NOTICE_TEXT),renderBuildNotices(report));
   return aggregateArtifactNotices(root);
  }
  const missing=await save();
  assert.deepEqual(missing.builds[1].missingNoticeLocations,['dep@1']);
  assert(missing.gaps.includes('Missing frontend build notice: dep@1'));
  report.packages[0].notices.push({file:'LICENSE',text:'changed',bytes:7,sha256:sha256('initial')});
  assert((await save()).integrityErrors.some(error=>error.includes('Invalid frontend build notice digest')));
  report.packages[0].notices[0].sha256=sha256('changed');
  assert.deepEqual((await save()).integrityErrors,[]);
 }finally{await rm(temp,{recursive:true,force:true});}
});
test('missing backend supplements and empty Electron notices surface in the aggregate gaps',async()=>{
 const {temp,root,runtime}=await fixture();
 try{
  await writeFile(join(root,'LICENSE'),'   ');
  await writeFile(join(runtime,'third-party-notices/manifest.json'),'[]');
  const report=await aggregateArtifactNotices(root);
  assert(report.gaps.includes('Empty notice: LICENSE'));
  assert(report.gaps.includes('Missing backend notice: dep@1'));
 }finally{await rm(temp,{recursive:true,force:true});}
});
test('rejects path traversal in artifact-owned notice and build manifests',async()=>{
 const {temp,root,runtime}=await fixture();
 try{const path=join(runtime,'third-party-notices/manifest.json'),report=JSON.parse(await readFile(path));report[0].file='../outside.txt';
  await writeFile(path,JSON.stringify(report));await assert.rejects(aggregateArtifactNotices(root),/Unsafe notice path/);
 }finally{await rm(temp,{recursive:true,force:true});}
});
test('does not follow a package metadata symlink outside the exact artifact',async()=>{
 const {temp,root,runtime}=await fixture();
 try{const dir=join(runtime,'backend/node_modules/linked');await mkdir(dir);await writeFile(join(temp,'external.json'),JSON.stringify({name:'external',version:'1'}));await symlink(join(temp,'external.json'),join(dir,'package.json'));
  const report=await aggregateArtifactNotices(root);assert.deepEqual(report.backend.packages.map(p=>p.name),['dep']);
 }finally{await rm(temp,{recursive:true,force:true});}
});

test('PDF font transforms and component notices are validated from the artifact, while removed historical blockers stay distinct',async()=>{
 const {temp,root,runtime}=await fixture();
 try {
  const source=fileURLToPath(new URL('../',import.meta.url)),modules=join(runtime,'backend/node_modules');
  const supplement=join(runtime,'third-party-notices'),specificationPath=join(supplement,'pdf-standard-fonts-transform.json');
  for(const name of ['pdf-lib','@pdf-lib/standard-fonts','@pdf-lib/upng','pako'])await cp(join(source,'node_modules',name),join(modules,name),{recursive:true});
  const packet=JSON.parse(await readFile(join(source,'docs/desktop/third-party/pdf-notices.json')));
  for(const name of ['pdf-notices.json','pdf-standard-fonts-transform.json',...packet.notices.map(n=>n.file)])await cp(join(source,'docs/desktop/third-party',name),join(supplement,name));
  const transformed=await normalizeFontAttribution({sourceModules:join(source,'node_modules'),stagedModules:modules,specificationPath});
  const transformPath=join(runtime,'font-attribution-transform.json');await writeFile(transformPath,JSON.stringify(transformed));
  await writeFile(join(supplement,'recovered-notices.json'),JSON.stringify({notices:[],unresolved:['dep@1','stackback@0.0.2']}));
  const report=await aggregateArtifactNotices(root);
  assert.deepEqual(report.integrityErrors,[]);assert.equal(report.fontAttribution.verified,true);
  assert.equal(report.fontAttribution.metricCopies,28);assert.equal(report.pdfComponentNotices.length,10);
  assert.deepEqual(report.declaredUnresolved,['dep@1']);assert.deepEqual(report.historicalUnresolvedNotBundled,['stackback@0.0.2']);
  assert(report.gaps.includes('Unresolved bundled notice: dep@1'));assert(!report.gaps.some(item=>item.includes('stackback')));
  await writeFile(transformPath,JSON.stringify({...transformed,omittedFiles:transformed.omittedFiles.slice(1)}));
  assert((await aggregateArtifactNotices(root)).integrityErrors.some(e=>e.includes('Invalid bundle omission record')));
  await rm(transformPath);
  assert((await aggregateArtifactNotices(root)).integrityErrors.some(e=>e.includes('Font attribution validation failed')));
  await writeFile(transformPath,JSON.stringify(transformed));
  await writeFile(join(supplement,packet.notices[0].file),'altered permission');
  assert((await aggregateArtifactNotices(root)).integrityErrors.some(e=>e.includes('Hash mismatch')));
 }finally{await rm(temp,{recursive:true,force:true});}
});


test('each missing standalone or outer notice prevents mechanical closure',async()=>{
 const {temp,root}=await fixture();
 try{
  for(const [outer,inner] of [['LICENSE','ELECTRON-LICENSE.txt'],['LICENSES.chromium.html','CHROMIUM-LICENSES.html'],
      ['ORCHESTRA-LICENSE.txt','ORCHESTRA-LICENSE.txt']]){
   for(const path of [outer,'Fixture.app/Contents/Resources/'+inner]){
    const file=join(root,path),bytes=await readFile(file);
    await rm(file);
    assert((await aggregateArtifactNotices(root)).gaps.some(item=>item.includes(path)),path);
    await writeFile(file,bytes);
   }
  }
 }finally{await rm(temp,{recursive:true,force:true});}
});

test('detects divergent Electron copies and matching but unapproved first-party text',async()=>{
 const {temp,root}=await fixture();
 try{
  const res=join(root,'Fixture.app/Contents/Resources');
  await writeFile(join(res,'ELECTRON-LICENSE.txt'),'substituted');
  await writeFile(join(root,'LICENSES.chromium.html'),'changed Chromium');
  for(const dir of [root,res])await writeFile(join(dir,'ORCHESTRA-LICENSE.txt'),'not the reviewed Apache text');
  const report=await aggregateArtifactNotices(root);
  assert.equal(report.complete,false);
  for(const name of ['ELECTRON-LICENSE.txt','CHROMIUM-LICENSES.html','ORCHESTRA-LICENSE.txt'])
   assert(report.integrityErrors.some(item=>item.includes(name)),name);
  assert.equal(report.integrityErrors.filter(item=>item.includes('ORCHESTRA-LICENSE.txt')).length,2);
 }finally{await rm(temp,{recursive:true,force:true});}
});

test('a link to a package-root notice cannot stand in for an app-owned copy',async()=>{
 const {temp,root}=await fixture();
 try{
  const standalone=join(root,'Fixture.app/Contents/Resources/ELECTRON-LICENSE.txt');
  await rm(standalone);await symlink(join(root,'LICENSE'),standalone);
  await assert.rejects(aggregateArtifactNotices(root),/regular file/);
 }finally{await rm(temp,{recursive:true,force:true});}
});


test('the app contains independent files, not hardlinks to the outer notices',async()=>{
 const {temp,root}=await fixture();
 try{
  const inner=join(root,'Fixture.app/Contents/Resources/CHROMIUM-LICENSES.html');
  await rm(inner);await link(join(root,'LICENSES.chromium.html'),inner);
  const report=await aggregateArtifactNotices(root);
  assert(report.integrityErrors.some(item=>item.includes('Expected independent notice copy')));
  assert.equal(report.complete,false);
 }finally{await rm(temp,{recursive:true,force:true});}
});
