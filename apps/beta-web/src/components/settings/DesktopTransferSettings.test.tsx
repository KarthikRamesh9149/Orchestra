import {act,render,screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {it,expect,vi,afterEach} from 'vitest';
import DesktopTransferSettings from './DesktopTransferSettings';
const auth=vi.hoisted(()=>({user:{id:'one',orgId:'current',workspaceRoleDefault:'manager'},activeProject:{id:'target',name:'Target',projectRole:'manager'}}));
vi.mock('../../context/AuthContext',()=>({useAuth:()=>auth}));
afterEach(()=>{delete (window as any).orchestra;auth.user.id='one';auth.user.orgId='current';auth.activeProject.projectRole='manager';});
it('requires explicit identity mapping and acknowledgement before import',async()=>{
 const commit=vi.fn().mockResolvedValue({ok:true,data:{projectId:'target'}});
 (window as any).orchestra={transfer:{preview:vi.fn().mockResolvedValue({ok:true,data:{previewId:'review',source:{name:'Source'},actors:[{id:'old',displayName:'Author'}],targetIdentities:[{id:'new',displayName:'Member'}],counts:{Document:1}}}),commit}};
 render(<DesktopTransferSettings/>);await userEvent.click(screen.getByText('Choose archive to review'));
 const button=await screen.findByRole('button',{name:'Import reviewed core'});expect(button).toBeDisabled();expect(commit).not.toHaveBeenCalled();
 await userEvent.selectOptions(screen.getByRole('combobox'), 'new');expect(button).toBeDisabled();await userEvent.click(screen.getByRole('checkbox'));await userEvent.click(button);
 expect(commit).toHaveBeenCalledWith({projectId:'target',previewId:'review',identityMap:{old:'new'},acknowledgeHistoricalTruth:true});expect(await screen.findByText(/Core import confirmed/)).toBeInTheDocument();
});
it('requires fresh acknowledgement for every remap and replacement preview',async()=>{
 const commit=vi.fn();
 (window as any).orchestra={transfer:{preview:async()=>({ok:true,data:{previewId:'review',source:{name:'Source'},
   actors:[{id:'old',displayName:'Author'}],targetIdentities:[{id:'one',displayName:'First'},{id:'two',displayName:'Second'}],counts:{Document:1}}}),commit}};
 render(<DesktopTransferSettings/>);
 const preview=screen.getByText('Choose archive to review');
 await userEvent.click(preview);
 const select=await screen.findByRole('combobox');
 const submit=screen.getByRole('button',{name:'Import reviewed core'});
 await userEvent.selectOptions(select,'one');
 await userEvent.click(screen.getByRole('checkbox'));
 expect(submit).toBeEnabled();
 await userEvent.selectOptions(select,'two');
 expect(screen.getByRole('checkbox')).not.toBeChecked();
 expect(submit).toBeDisabled();
 await userEvent.click(screen.getByRole('checkbox'));
 expect(submit).toBeEnabled();
 await userEvent.click(preview);
 expect(await screen.findByRole('checkbox')).not.toBeChecked();
 expect(screen.getByRole('combobox')).toHaveValue('');
 expect(commit).not.toHaveBeenCalled();
});
it('does not claim a cancelled export was saved',async()=>{
 (window as any).orchestra={transfer:{export:vi.fn().mockResolvedValue({ok:true,data:{cancelled:true}})}};render(<DesktopTransferSettings/>);
 await userEvent.click(screen.getByText('Export project core'));expect(screen.queryByText(/Encrypted archive saved/)).not.toBeInTheDocument();
});

it("shows withheld record counts before the user can acknowledge a transfer", async () => {
  const commit = vi.fn();
  (window as any).orchestra = {transfer: {preview: async () => ({ok:true, data:{
    previewId:"review", source:{name:"Cedar"}, actors:[], targetIdentities:[], counts:{Document:1},
    exclusions:["credentials", "3 restricted records withheld"],
  }}), commit}};
  render(<DesktopTransferSettings/>);
  await userEvent.click(screen.getByText("Choose archive to review"));
  expect(await screen.findByRole("heading", {name:"Excluded from this transfer"})).toBeVisible();
  expect(screen.getByText("1 Document")).toBeVisible();
  expect(screen.getByText("3 restricted records withheld")).toBeVisible();
  expect(screen.getByText("credentials")).toBeVisible();
  expect(screen.getByRole("button", {name:"Import reviewed core"})).toBeDisabled();
  expect(commit).not.toHaveBeenCalled();
});

it('distinguishes an already imported archive from a new import', async () => {
  (window as any).orchestra = {transfer: {
    preview: async () => ({ok:true, data:{
      previewId:'review', source:{name:'Source'}, actors:[], targetIdentities:[], counts:{Document:1}
    }}),
    commit: async () => ({ok:true, data:{projectId:'target', replayed:true}})
  }};
  render(<DesktopTransferSettings/>);
  await userEvent.click(screen.getByText('Choose archive to review'));
  await userEvent.click(await screen.findByRole('checkbox'));
  await userEvent.click(screen.getByRole('button', {name:'Import reviewed core'}));
  expect(await screen.findByText(/already imported with these member mappings/)).toBeVisible();
  expect(screen.queryByText(/Core import confirmed/)).not.toBeInTheDocument();
});

it.each(['user','workspace','role','expired','denied'] as const)('discards a visible review after a session or access change (%s)',async change=>{
 let expire: (preview:string)=>void = ()=>{};
 const unsubscribe=vi.fn(),commit=vi.fn(async()=>({ok:false,error:{message:'Transfer access changed.'}}));
 const bridge={onRetired:(fn:typeof expire)=>{expire=fn;return unsubscribe;},
  preview:async()=>({ok:true,data:{previewId:'first',source:{name:'Restricted source'},actors:[],targetIdentities:[],counts:{Document:1}}}),commit};
 (window as any).orchestra={transfer:bridge};
 const view=render(<DesktopTransferSettings/>);
 await userEvent.click(screen.getByText('Choose archive to review'));
 await userEvent.click(await screen.findByRole('checkbox'));
 act(()=>expire('stale-id'));
 expect(screen.getByText(/Restricted source/)).toBeVisible();
 if(change==='expired')act(()=>expire('first'));
 else if(change==='denied')await userEvent.click(screen.getByRole('button',{name:'Import reviewed core'}));
 else{
  if(change==='user')auth.user.id='two';
  if(change==='workspace')auth.user.orgId='other';
  if(change==='role')auth.activeProject.projectRole='dev';
  view.rerender(<DesktopTransferSettings/>);
 }
 expect(screen.queryByText(/Restricted source/)).not.toBeInTheDocument();
 expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
 expect(commit).toHaveBeenCalledTimes(change==='denied'?1:0);
 view.unmount();expect(unsubscribe).toHaveBeenCalled();
});
it('ignores an old manager’s delayed review even when that identity immediately becomes active again',async()=>{
 let resolve!:(data:unknown)=>void;
 const opened=new Promise(done=>{resolve=done;});
 (window as any).orchestra={transfer:{preview:()=>opened}};
 const view=render(<DesktopTransferSettings/>);
 await userEvent.click(screen.getByText('Choose archive to review'));
 auth.user.id='two';view.rerender(<DesktopTransferSettings/>);
 auth.user.id='one';view.rerender(<DesktopTransferSettings/>);
 await act(async()=>{
  resolve({ok:true,data:{previewId:'old',source:{name:'Restricted source'},actors:[],targetIdentities:[],counts:{}}});
  await opened;
 });
 expect(screen.queryByText(/Restricted source/)).not.toBeInTheDocument();
 expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
});
