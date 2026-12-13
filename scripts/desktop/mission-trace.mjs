// Reconcile source locations, including controls in inactive components.
// This maps implementation sites to risk families. Runtime coverage is checked separately.
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const read = file => readFileSync(file, 'utf8');
const matrix = JSON.parse(read('docs/desktop/feature-parity.json'));
const local = JSON.parse(read('src/desktop/local-routes.json'));
const families = [
  ['connectors', /drive|github|slack|communication|integration|connector|sync|calendar/i],
  ['sources', /DesktopSources|source.folder|repository.import/i],
  ['agents', /agent|mcp|preflight|postflight|editor|coding.requirement/i],
  ['identity', /auth|login|member|invitation|client.workspace|\/me\//i],
  ['sharing', /shared|transfer|backup|server|client.view/i],
  ['research', /research|memorycontext/i],
  ['chat', /chat|socrates|suggestion/i],
  ['ai', /desktopai|:ai-|embedding|model/i],
  ['delivery', /delivery|fde|watchtower|engineering.evidence|release.readiness/i],
  ['truth', /truth|change|proposal|decision|product.brain|brain.graph|live.?doc/i],
  ['timeline', /timeline|event/i],
  ['dashboard', /dashboard|subscription/i],
  ['memory', /memory|document|upload|evidence|diagram|context|chunk|source.package|brief/i],
  ['settings', /setting|preference|avatar|appearance/i],
  ['shell', /onboarding|workspace|navrail|apps\/beta-web|shell|project/i]
];
const family = (text, fallback) => families.find(([,pattern]) => pattern.test(text))?.[0] ?? fallback;
const records = [];
function add(kind, name, source, line, scope, owner) {
  assert(existsSync(source),source);
  assert(matrix.families.some(f=>f.id===owner), owner);
  const safe = String(name).replace(/[\t\r\n]/g,' ');
  records.push([kind,safe,source,line,scope,owner].join('\t'));
}
function scan(file, pattern, callback) {
  const source = read(file);
  for (const match of source.matchAll(pattern)) callback(match,source.slice(0,match.index).split('\n').length);
}
for (const action of matrix.actions) {
  add('UI',action.id+' '+action.label,action.source,action.line,'binding',family(action.source,'shell'));
}
scan('apps/beta-web/src/App.tsx',/<Route\s+path=["']([^"']+)/g, ([,path],line)=>
  add('route',path,'apps/beta-web/src/App.tsx',line,'declared',family(path,'shell')));
const http = new Map();
function routes(file,prefix) {
  scan(file,/\bapp\.(get|post|patch|delete|put|head|options)\(\s*['"`]([^'"`]+)['"`]/gi,([,method,path],line)=>{
    const key = method.toUpperCase()+' '+prefix+path;
    http.set(key,{file,line});
  });
}
const app='src/app/build-app.ts';
const imports = new Map([...read(app).matchAll(/import \{ (register\w+Routes) \} from "([^"]+)";/g)].map(([,name,rel])=>[name,join('src/app',rel.replace(/\.js$/,'.ts'))]));
scan(app,/app\.register\((register\w+Routes), \{ prefix: "([^"]+)"/g,([,name,prefix])=>routes(imports.get(name),prefix));
routes('src/desktop/transfer-routes.ts','/v1/desktop');
routes(app,'');
const allowed = new Set(local.map(item=>item.method+' '+item.path));
for(const r of local) {
  const key = r.method+' '+r.path;
  if (!http.has(key)) http.set(key,{file:r.source,line:''});
}
for(const [operation,{file,line}] of http) add('HTTP',operation,file,line,
  allowed.has(operation)?'local allowlist':'server declaration',family(operation+' '+file,'runtime'));
// Project transfer registers a channel family from two separate preloads.
// Parse the actual action declaration so additions cannot disappear silently.
const actionList = read('apps/desktop/src/project-transfer-ui.ts').match(/for\s*\(const action of \[([^\]]+)\] as const\)ipcMain\.handle/);
assert(actionList, 'Review transfer IPC action enumeration');
const actions = [...actionList[1].matchAll(/['"]([a-z-]+)['"]/g)].map(match=>match[1]);
assert(actions.length && new Set(actions).size===actions.length, 'Invalid transfer IPC action list');
for(const entry of readdirSync('apps/desktop/src',{recursive:true}).filter(x=>x.endsWith('.ts')).sort()){
  const file=join('apps/desktop/src',entry);
  scan(file,/registerProjectTransferUI\(\s*['"]([^'"]+)/g,([,channel],line)=>{
    for(const action of actions) add('IPC',channel+':'+action,file,line,'native transfer','sharing');
  });
  scan(file,/ipcMain\.(?:handle|on)\(\s*['"]([^'"]+)/g,([,name],line)=>add('IPC',name,file,line,'desktop',family(name,'native')));
}
scan('src/desktop/native-host.ts',/case\s+['"]([^'"]+)['"]:/g,([,name],line)=>
  add('native',name,'src/desktop/native-host.ts',line,'worker',family(name,'native')));
scan('src/desktop/native-host.ts',/event\.type\s*===\s*['"]([^'"]+)['"]/g,([,name],line)=>
  add('supervisor',name,'src/desktop/native-host.ts',line,'main process only',
    name==='source-access'?'connectors':name==='revoke-ai'?'ai':'native'));
scan('src/lib/jobs/types.ts',/\w+: "([a-z_]+)"/g,([,job],line)=>
  add('job',job,'src/lib/jobs/types.ts',line,'see handlers.ts',family(job,'runtime')));
const file='docs/mission/trace.tsv';
const result = ['kind\tidentifier\timplementation\tline\tdeclared scope\trisk family',...records].join('\n')+'\n';
if(process.argv.includes('--check')) assert.equal(read(file),result);
else writeFileSync(file,result);
console.log(Object.fromEntries([...new Set(records.map(r=>r.split('\t')[0]))].map(kind=>[kind,records.filter(r=>r.startsWith(kind+'\t')).length])));
console.log('Local HTTP allowlist',allowed.size);
