import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,unlink,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {assertNativePostgresDistribution,requiredPostgresDistributionFiles} from '../scripts/desktop/native-distribution.mjs';
import {assertNativeBuildPins,assertNativePackagePins,nativeBuildRecipe,nativeSources,nativeVersions,nodeArchiveSha256} from '../scripts/desktop/native-pins.mjs';

async function fixture(run){
  const root=await mkdtemp(join(tmpdir(),'orchestra-native-distribution-test-'));
  try{
    for(const path of requiredPostgresDistributionFiles){await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),'synthetic');}
    await writeFile(join(root,'share/postgres.bki'),'# PostgreSQL 17\nsynthetic');
    await writeFile(join(root,'share/extension/vector.control'),`default_version = '${nativeVersions.pgvector}'\n`);
    await run(root);
  }finally{await rm(root,{recursive:true,force:true});}
}

test('complete pinned distribution passes without executing native tools',async()=>fixture(async root=>{
  assert.equal((await assertNativePostgresDistribution(root)).files,requiredPostgresDistributionFiles.length);
}));

test('executable-only cache cannot be repackaged as a complete distribution',async()=>fixture(async root=>{
  for(const path of ['share/postgres.bki','share/extension/vector.control','PGVECTOR-LICENSE'])await unlink(join(root,path));
  await assert.rejects(assertNativePostgresDistribution(root),error=>['share/postgres.bki','share/extension/vector.control','PGVECTOR-LICENSE'].every(path=>error.message.includes(path)));
}));

test('rejects empty files, symlinked dependencies, and wrong-version data',async()=>fixture(async root=>{
  const path=join(root,'share/postgres.bki');
  await writeFile(path,'');await assert.rejects(assertNativePostgresDistribution(root),/postgres.bki/);
  await unlink(path);await symlink(join(root,'share/system_views.sql'),path);await assert.rejects(assertNativePostgresDistribution(root),/postgres.bki/);
  await unlink(path);await writeFile(path,'# PostgreSQL 16\n');await assert.rejects(assertNativePostgresDistribution(root),/version/);
}));

test('old pgvector control file cannot be shipped with the new binaries',async()=>fixture(async root=>{
  await writeFile(join(root,'share/extension/vector.control'),"default_version = '0.8.6'\n");
  await assert.rejects(assertNativePostgresDistribution(root),/distribution version/);
}));

test('assembly checks source before downloads and checks staged copy before publication',async()=>{
  const source=await readFile(new URL('../scripts/desktop/prepare-native.mjs',import.meta.url),'utf8');
  const first=source.indexOf('await copyNativeInstall(native,runtime)');
  assert(first>0&&first<source.indexOf('await fetch('));
  const staged=source.indexOf('await relocateNativeInstall(pg)');
  assert(staged>first&&staged<source.indexOf("await writeFile(join(runtime,'native-manifest.json')"));
  const stage=await readFile(new URL('../scripts/desktop/native-stage.mjs',import.meta.url),'utf8');
  assert.match(stage,/assertNativeBuildPins\(provenance\)[\s\S]*await verifyInstall\(join\(native, 'pgsql'\)/);
  assert.match(stage,/await verifyNativeBuild\(native\)[\s\S]*await cp\([\s\S]*await verifyInstall\(pg, inventory\)/);
});

test('assembly checks native aliases before normalization, relocation and promotion',async()=>{
  const prepare=await readFile(new URL('../scripts/desktop/prepare-native.mjs',import.meta.url),'utf8');
  const pack=await readFile(new URL('../apps/desktop/scripts/package.mjs',import.meta.url),'utf8');
  const relocate=await readFile(new URL('../scripts/desktop/native-relocation.mjs',import.meta.url),'utf8');
  function inOrder(source,steps) {
    let cursor=-1;
    for(const step of steps){
      const next=source.indexOf(step,cursor+1);
      assert(next>cursor,`Expected assembly step in order: ${step}`);
      cursor=next;
    }
  }
  inOrder(relocate,['await inspectPostgresTree(pg)','loadCommands(file, execute)',"'/usr/bin/install_name_tool'",
    "'/usr/bin/codesign'",'loadCommands(file, execute)','await assertNativePostgresDistribution(pg)']);
  inOrder(prepare,['await copyNativeInstall(native,runtime)','await relocateNativeInstall(pg)','await fetch(',
    'await createNativeInventory(runtime)','await normalizeRuntimeLinks(runtime)','await verifyNativeBuild(native)',"await writeFile(join(runtime,'native-manifest.json')",
    'await verifyNativeBundle(runtime)',"await publishPreparedRuntime(join(root,'.desktop'),runtime)"]);
  inOrder(pack,['await verifyNativeBundle(runtime)','await verifyNativeBuild(','assertNativePackagePins(manifest,buildProvenanceSha256)',
    'await normalizeRuntimeLinks(runtime)','await packager(','await cp(runtime,destination,{recursive:true,verbatimSymlinks:true})',
    'await verifyNativeBundle(destination)','await normalizeRuntimeLinks(destination)','await sealDevelopmentResources(',
    'await verifyNativeBundle(packagedRuntime)','packagedManifest.equals(manifestBytes)']);
});

test('native assembly and packaging reject earlier builds and mismatched source pins',()=>{
  const valid={platform:'darwin-arm64',...nativeVersions,inputPolicy:'fresh-extraction-no-built-cache',sources:nativeSources,
    stage:'native-install-before-relocation',recipe:nativeBuildRecipe(),inventory:[{path:'bin/postgres',mode:0o755,sha256:'1'.repeat(64)}],
    nodeArchiveSha256,buildProvenanceSha256:'2'.repeat(64)};
  assert.doesNotThrow(()=>assertNativeBuildPins(valid));
  assert.doesNotThrow(()=>assertNativePackagePins(valid));
  assert.throws(()=>assertNativeBuildPins({...valid,postgres:'17.11'}),/provenance/);
  assert.throws(()=>assertNativeBuildPins({...valid,sources:valid.sources.map((pin,index)=>index?pin:{...pin,sha256:'0'.repeat(64)})}),/provenance/);
  assert.throws(()=>assertNativePackagePins({...valid,node:'24.19.0'}),/runtime does not match/);
  assert.throws(()=>assertNativePackagePins({...valid,openssl:undefined}),/runtime does not match/);
});
