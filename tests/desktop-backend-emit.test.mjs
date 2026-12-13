import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {packagedBackendDigest,verifyPackagedBackend} from '../scripts/desktop/verify-backend-emit.mjs';

test('fresh emit rejects stale, missing, orphan and linked backend files and removes its temporary directory',async t=>{
  const root=await mkdtemp(join(tmpdir(),'orchestra-clean-emit-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const dist=join(root,'packaged'),target=join(dist,'src','one.js');
  await mkdir(join(root,'src'));
  await mkdir(join(dist,'src'),{recursive:true});
  await writeFile(join(root,'tsconfig.json'),JSON.stringify({
    compilerOptions:{target:'ES2022',module:'ESNext',outDir:'dist',rootDir:'.',types:[],skipLibCheck:true},
    include:['src/**/*.ts','scripts/**/*.ts']
  }));
  await mkdir(join(root,'scripts'));
  await writeFile(join(root,'scripts/test-tool.ts'),'export const tool = 2;\n');
  await writeFile(join(root,'src/one.ts'),'export const one: number = 1;\n');
  await assert.rejects(verifyPackagedBackend(root,dist),/inventory/);
  await writeFile(target,'export const one = 1;\n');
  const verified=await verifyPackagedBackend(root,dist);
  assert.deepEqual(await packagedBackendDigest(dist),verified);
  assert.equal(verified.files,1);
  assert.match(verified.sha256,/^[a-f0-9]{64}$/);
  await assert.rejects(readFile(join(root,'dist/src/one.js')),{code:'ENOENT'});
  await mkdir(join(dist,'scripts'));
  await writeFile(join(dist,'scripts/test-tool.js'),'export const tool = 2;');
  await assert.rejects(verifyPackagedBackend(root,dist),/inventory/);
  await rm(join(dist,'scripts'),{recursive:true});
  await writeFile(join(dist,'src','orphan.js'),'stale');
  await assert.rejects(verifyPackagedBackend(root,dist),/inventory/);
  await rm(join(dist,'src','orphan.js'));
  await writeFile(target,'export const one = 2;\n');
  assert.notEqual((await packagedBackendDigest(dist)).sha256,verified.sha256);
  await assert.rejects(verifyPackagedBackend(root,dist),/inventory/);
  await rm(target);
  await writeFile(join(root,'outside'),'export const one = 1;\n');
  await symlink(join(root,'outside'),target);
  await assert.rejects(packagedBackendDigest(dist),/link/);
  await assert.rejects(verifyPackagedBackend(root,dist),/link/);
  assert.deepEqual((await readdir(root)).filter(name=>name.startsWith('.orchestra-emit.')),[]);
});

test('the final signed package must be checked before writing the latest output pointer',async()=>{
  const source=await readFile(new URL('../apps/desktop/scripts/package.mjs',import.meta.url),'utf8');
  const check=source.indexOf('await verifyPackagedBackend(root,');
  assert.ok(check>source.indexOf('await sealDevelopmentResources(')&&check<source.indexOf('.desktop/latest-package.txt'));
});
