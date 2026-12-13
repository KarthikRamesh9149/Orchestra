import {ipcRenderer} from 'electron';

// Deliver only the identifier for the retired preview to this window.
// Neither an Electron event nor a general channel selector reaches the page.
export function transferRetirements(channel:'orchestra:local-transfer:retired'|'orchestra:shared-transfer:retired'){
 return (notify:(previewId:string)=>void)=>{
  if(typeof notify!=='function')throw new Error('Invalid listener');
  const listener=(_event:Electron.IpcRendererEvent,value:unknown)=>{
   if(typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))notify(value);
  };
  ipcRenderer.on(channel,listener);
  return ()=>{ipcRenderer.removeListener(channel,listener);};
 };
}
