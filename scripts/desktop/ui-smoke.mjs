// Synthetic packaged-Mac acceptance. No production accounts or external AI.
import {_electron} from '../../apps/beta-web/node_modules/playwright/index.mjs';
import {closeAcceptance,requestFirstUnlock,within} from './acceptance-process.mjs';
import {verifyProfile} from './measure-lifecycle.mjs';
import {createDesktopSmokePdf} from './pdf-fixtures.mjs';
import {readFile,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
const repo=resolve(import.meta.dirname,'../..');
const attended=process.argv[2]==='--attended';
const packageArg=process.argv[attended?3:2];
const packageRoot=packageArg?resolve(packageArg):(await readFile(join(repo,'.desktop/latest-package.txt'),'utf8')).trim();
const data=await mkdtemp('/private/tmp/orchestra-step4-acceptance-');
const pdf=await createDesktopSmokePdf();
const results={profile:data,packageRoot,passed:[],errors:[],httpFailures:[]};
const executablePath=join(packageRoot,'Orchestra Desktop Internal.app/Contents/MacOS/Orchestra Desktop Internal');
const launch=()=>_electron.launch({executablePath,args:['--user-data-dir='+data,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],env:{PATH:'',TMPDIR:process.env.TMPDIR??'',HOME:process.env.HOME},timeout:60000});
let app, page;
async function start(){
 app=await launch();
 page=await app.firstWindow({timeout:60_000});
 observe();
 const isolated=await app.evaluate(({app},profile)=>app.isPackaged&&app.getPath('userData')===profile&&
  !app.commandLine.hasSwitch('use-mock-keychain')&&app.commandLine.getSwitchValue('password-store')!=='basic',data);
 assert(isolated,'Expected a packaged application with an isolated profile and native credential protection');
 console.log('Waiting for local startup. Respond to any macOS Keychain prompt on the test Mac.');
}
async function stop(){
 const closing=app;
 app=undefined;
 if(!closing)return;
 const start=performance.now(),child=closing.process();
 await closeAcceptance(closing,data,executablePath);
 assert.equal(child.signalCode,null);
 assert.equal(child.exitCode,0);
 console.log('Clean process exit in',Math.round(performance.now()-start),'ms');
}
function observe(){page.on('pageerror',error=>results.errors.push(error.message));page.on('response',response=>{if(response.url().includes('/v1/')&&response.status()>=400)results.httpFailures.push({url:response.url(),status:response.status()});});}
const record=name=>{results.passed.push(name);console.log('PASS',name);};
try{
 await start();
 await requestFirstUnlock(page,{attended});
 await page.getByRole('checkbox').check({timeout:75_000});await page.getByRole('button',{name:'Continue locally',exact:true}).click({timeout:180000});
 await page.getByLabel('New workspace name').fill('Mac Acceptance Workspace');await page.getByRole('button',{name:'Create workspace',exact:true}).click();
 await page.waitForURL('**/memory',{timeout:30000});record('local onboarding and workspace creation');
 await page.getByRole('group',{name:'Memory view'}).getByRole('button',{name:'Source list',exact:true}).click();
 await page.locator('input[type=file]').first().setInputFiles({name:'Desktop-Pilot-Requirements.pdf',mimeType:'application/pdf',buffer:pdf});
 await page.getByRole('button',{name:'Upload',exact:true}).click();
 await page.getByRole('button',{name:'Open actions for Desktop-Pilot-Requirements',exact:true}).waitFor({timeout:60000});record('authorized PDF upload');
 await page.getByRole('button',{name:'Open actions for Desktop-Pilot-Requirements',exact:true}).click();await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.waitForURL('**/view');await page.getByText('The pilot launch date is 21 October 2026.',{exact:false}).first().waitFor();record('document viewer extracted content');
 const downloadPath=join(data,'downloaded-original.pdf');await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:path});},downloadPath);
 await page.getByRole('button',{name:'Download original',exact:true}).click();let downloaded;for(let attempt=0;attempt<100;attempt++){try{downloaded=await readFile(downloadPath);break;}catch{await new Promise(resolve=>setTimeout(resolve,100));}}assert.deepEqual(downloaded,pdf);record('native saved original matches uploaded bytes');
 await page.goto('orchestra://app/chat');const composer=page.getByPlaceholder('Ask Socrates anything about your project…');await composer.fill('When is the desktop pilot launch date?');await page.getByRole('button',{name:'Send message',exact:true}).click();
 await page.waitForURL(/\/chat\/[0-9a-f-]{36}/,{timeout:30000});const conversation=page.url();
 await page.getByText('Evidence-only fallback',{exact:true}).first().waitFor({timeout:60000});assert((await page.locator('body').innerText()).includes('21 October 2026'));record('honest evidence-only answer with document source');
 await composer.fill('Unsent restart acceptance draft');await page.getByRole('button',{name:'Project Memory',exact:true}).click();await page.getByRole('button',{name:'Socrates',exact:true}).click();await page.getByPlaceholder('Ask Socrates anything about your project…').waitFor();assert.equal(await page.getByPlaceholder('Ask Socrates anything about your project…').inputValue(),'Unsent restart acceptance draft');record('chat and unsent draft survive feature navigation');
 for(const route of ['/dashboard','/truth-inbox','/delivery','/timeline','/settings']){await page.goto('orchestra://app'+route);await page.waitForTimeout(1500);const text=await page.locator('body').innerText();assert(!text.includes('ACCESS UNAVAILABLE'),route);console.log(route,text.slice(0,250));}
 record('major local routes load without access rejection');
 await stop();page=undefined;await start();
 await page.waitForURL('**/memory',{timeout:180000});await page.getByRole('group',{name:'Memory view'}).getByRole('button',{name:'Source list',exact:true}).click();await page.getByRole('button',{name:'Open actions for Desktop-Pilot-Requirements',exact:true}).waitFor({timeout:30000});
 await page.goto(conversation);await page.getByPlaceholder('Ask Socrates anything about your project…').waitFor();assert.equal(await page.getByPlaceholder('Ask Socrates anything about your project…').inputValue(),'Unsent restart acceptance draft');record('workspace document chat and draft survive application restart');
 await page.goto('orchestra://app/settings');await page.locator('#workspace').getByRole('button',{name:'Edit',exact:true}).click();await page.locator('#workspace input').first().fill('Renamed Mac Workspace');await page.locator('#workspace').getByRole('button',{name:'Save',exact:true}).click();await page.locator('#workspace').getByText('Renamed Mac Workspace',{exact:true}).waitFor();await page.reload();await page.locator('#workspace').getByText('Renamed Mac Workspace',{exact:true}).waitFor();record('workspace rename survives reload');
 await page.goto('orchestra://app/dashboard');await page.getByRole('button',{name:'+ Add Subscription',exact:true}).click();await page.getByLabel('Service name',{exact:true}).fill('Synthetic Free Local Tool');await page.getByLabel('Cost',{exact:true}).fill('0');await page.getByRole('dialog').getByRole('button',{name:'Add Subscription',exact:true}).click();await page.getByRole('button',{name:'Edit Synthetic Free Local Tool'}).waitFor();await page.reload();await page.getByRole('button',{name:'Edit Synthetic Free Local Tool'}).waitFor();record('subscription record survives reload (no purchase)');
 await page.goto(conversation);await page.getByText('Evidence-only fallback',{exact:true}).first().waitFor();await page.getByRole('button',{name:'New chat',exact:true}).click();await page.waitForURL('orchestra://app/chat');await page.waitForFunction(()=>document.querySelector('textarea')?.value==='');await page.getByPlaceholder('Ask Socrates anything about your project…').fill('What is required for local acceptance?');await page.getByRole('button',{name:'Send message',exact:true}).click();await page.getByText('Evidence-only fallback',{exact:true}).first().waitFor({timeout:60000});assert.notEqual(page.url(),conversation);record('multiple independent chat sessions');
 await page.getByRole('button',{name:'Delete chat What is required for local acceptance?',exact:true}).click();await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click();await page.getByRole('alertdialog').waitFor({state:'hidden'});await page.reload();await page.getByRole('link',{name:'When is the desktop pilot launch date?',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Delete chat What is required for local acceptance?',exact:true}).count(),0);record('chat deletion confirmed after reload');
 assert.deepEqual(results.errors,[]);assert.deepEqual(results.httpFailures,[]);
 await page.screenshot({path:join(data,'chat.png')});
}catch(error){
 results.failure=String(error);
 if(page){
  console.log('FAILURE',page.url(),await within(()=>page.locator('body').innerText(),4000,'Read page').catch(()=>'(page unavailable)'));
  await within(()=>page.screenshot({path:join(data,'failure.png')}),4000,'Screenshot').catch(()=>{});
 }
 throw error;
}finally{
 const report=join(data,'result.json');
 const persist=()=>writeFile(report,JSON.stringify(results,null,2),{mode:0o600});
 results.shutdown='pending';
 await persist();
 console.log('Evidence',report);
 try{
  await stop();
  results.shutdown=results.failure?'cleanup after failure':'graceful';
 }catch(error){
  results.shutdown='failed';
  results.shutdownFailure=String(error);
  if(!results.failure)throw error;
 }finally{await persist();}
 // Late pagehide requests can fail between the last UI assertion and exit.
 // Validate the saved receipt, runtime lock and database only after close.
 if(!results.failure)await verifyProfile({packageRoot,profile:data});
}
