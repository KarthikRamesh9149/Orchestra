import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,readdir,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadVault,needsVaultSetup,type CredentialProtection} from '../apps/desktop/src/vault.js';

const roots:string[]=[];
async function root(){const value=await mkdtemp(join(tmpdir(),'orchestra-vault-recovery-'));roots.push(value);return value;}
// Deliberately synthetic protection. Real app must use Electron safeStorage.
const protection:CredentialProtection={isEncryptionAvailable:()=>true,encryptString:value=>Buffer.from(value),decryptString:value=>value.toString()};
afterEach(async()=>{for(const path of roots.splice(0))await rm(path,{recursive:true,force:true});});
describe('installation credential durability',()=>{
 it('detects first use without creating a profile and never follows a redirected directory',async()=>{
  const path=await root(),next=join(path,'local-runtime');
  expect(await needsVaultSetup(next)).toBe(true);
  expect(await readdir(path)).toEqual([]);
  await mkdir(next,{mode:0o700});
  expect(await needsVaultSetup(next)).toBe(true);
  await loadVault(next,protection);
  expect(await needsVaultSetup(next)).toBe(false);
  await symlink(next,join(path,'redirect'));
  await expect(needsVaultSetup(join(path,'redirect'))).rejects.toThrow('Private application directory');
 });
 it.each(['postgres','postgres.pending','data/files','workspace-state.json','provider-settings.enc','.orchestra-initialized','other'])(
  'refuses to issue a new identity if only %s remains',async name=>{
   const path=await root();
   if(['postgres','postgres.pending','data/files'].includes(name))await mkdir(join(path,name),{recursive:true,mode:0o700});
   else await writeFile(join(path,name),'preserved',{mode:0o600});
   const before=await readdir(path);
   await expect(needsVaultSetup(path)).rejects.toThrow(/incomplete local profile/i);
   const encryptString=vi.fn(protection.encryptString);
   await expect(loadVault(path,{...protection,encryptString})).rejects.toThrow(/incomplete local profile/i);
   expect(encryptString).not.toHaveBeenCalled();
   expect(await readdir(path)).toEqual(before);
  });
 it('preserves a temporary vault left before publication but refuses a symlink in its place',async()=>{
  const path=await root(),tmp=join(path,'.vault-'+randomUUID());
  await writeFile(tmp,'partial',{mode:0o600});
  expect(await loadVault(path,protection)).toEqual(await loadVault(path,protection));
  expect(await readFile(tmp,'utf8')).toBe('partial');
  const next=await root();
  await symlink(tmp,join(next,'.vault-'+randomUUID()));
  await expect(loadVault(next,protection)).rejects.toThrow(/incomplete local profile/i);
 });
 it('checks for a restore that appeared while encrypting the envelope',async()=>{
  const path=await root();
  await expect(loadVault(path,{...protection,encryptString:value=>{
   mkdirSync(join(path,'postgres'),{mode:0o700});
   return protection.encryptString(value);
  }})).rejects.toThrow(/incomplete local profile/i);
  expect(await readdir(path)).toEqual(['postgres']);
 });
 it('does not interpret ENOENT from OS protection as a missing vault',async()=>{
  const path=await root(),original=await loadVault(path,protection);
  const encryptString=vi.fn(protection.encryptString);
  await expect(loadVault(path,{...protection,encryptString,decryptString:()=>{
   throw Object.assign(new Error('OS key unavailable'),{code:'ENOENT'});
  }})).rejects.toThrow('OS key unavailable');
  expect(encryptString).not.toHaveBeenCalled();
  expect(await loadVault(path,protection)).toEqual(original);
 });
 it('concurrent first starts publish only one identity and all callers reload it',async()=>{
  const path=await root();
  const values=await Promise.all(Array.from({length:12},()=>loadVault(path,protection)));
  const stored=await loadVault(path,protection);
  for(const value of values)expect(value).toEqual(stored);
  expect(await readdir(path)).toEqual(['credentials.enc']);
  expect((await stat(join(path,'credentials.enc'))).mode&0o777).toBe(0o600);
 });
 it('rejects an oversized encrypted envelope before publishing an unusable identity',async()=>{
  const path=await root();
  await expect(loadVault(path,{...protection,encryptString:()=>Buffer.alloc(16385)})).rejects.toThrow(/envelope/i);
  expect(await readdir(path)).toEqual([]);
 });
 it('credential encryption denial leaves no partial identity and later retry succeeds',async()=>{
  const path=await root();
  await expect(loadVault(path,{...protection,encryptString:()=>{throw new Error('Keychain denied');}})).rejects.toThrow('Keychain denied');
  expect(await readdir(path)).toEqual([]);
  const value=await loadVault(path,protection);
  expect(JSON.parse((await readFile(join(path,'credentials.enc'))).toString())).toEqual(value);
 });
});
