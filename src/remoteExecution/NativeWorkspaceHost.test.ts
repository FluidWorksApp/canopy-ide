import { afterEach, expect, it, vi } from 'vitest';
import type { Host, HostEvent } from '../host/contract';
import { NativeWorkspaceHost } from './NativeWorkspaceHost';
import { renderHook } from '@testing-library/react';
import { connectionKey, useConnectionState } from './connectionState';
afterEach(() => vi.unstubAllGlobals());
it('runs brain calls and the ledger on the viewing computer, streaming the brain\'s output back',async()=>{
 const {host,desktop,fetcher}=setup();
 const native={onmessage:(_:unknown)=>{}};
 vi.mocked(desktop.channel).mockReturnValue(native as never);
 vi.mocked(desktop.invoke).mockResolvedValue(undefined);
 const seen:unknown[]=[];
 const onData=host.channel<unknown>();onData.onmessage=m=>seen.push(m);
 await host.invoke('brain_call',{callId:'c1',command:'brain',args:['-p'],cwd:'',onData});
 expect(desktop.invoke).toHaveBeenCalledWith('brain_call',{callId:'c1',command:'brain',args:['-p'],cwd:'',onData:native});
 native.onmessage({kind:'line',text:'{"type":"result"}'});
 expect(seen).toEqual([{kind:'line',text:'{"type":"result"}'}]);
 for(const command of ['brain_kill','ledger_append','ledger_query','ledger_root','ledger_update_status'])await host.invoke(command,{});
 expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('runs the companion CLI on the viewing computer and streams its output back through a native channel',async()=>{
 const {host,desktop,fetcher}=setup();
 const native={onmessage:(_:unknown)=>{}};
 vi.mocked(desktop.channel).mockReturnValue(native as never);
 vi.mocked(desktop.invoke).mockResolvedValue(undefined);
 const seen:unknown[]=[];
 const onData=host.channel<unknown>();onData.onmessage=m=>seen.push(m);
 await host.invoke('companion_spawn',{command:'codex',args:['exec'],keepStdin:false,onData});
 expect(desktop.invoke).toHaveBeenCalledWith('companion_spawn',{command:'codex',args:['exec'],keepStdin:false,onData:native});
 native.onmessage({kind:'line',text:'{"type":"thread.started"}'});
 expect(seen).toEqual([{kind:'line',text:'{"type":"thread.started"}'}]);
 const rest=['companion_write','companion_kill','companion_status','companion_save_attachment','companion_dispatch_origin','companion_open_requests','context_publish','context_remove','context_tools','browser_result','webview_snapshot','canopy_account_request','send_crash'];
 for(const command of rest)await host.invoke(command,{});
 expect(vi.mocked(desktop.invoke).mock.calls.map(([command])=>command)).toEqual(['companion_spawn',...rest]);
 expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('hears the desktop context bridge, which answers the companion\'s tools',async()=>{
 const {host,desktop}=setup();
 const release=vi.fn();vi.mocked(desktop.listen).mockResolvedValue(release);
 for(const event of ['agent:ui','agent:action','agent:browser','companion:reply'])await host.listen(event,()=>{});
 expect(vi.mocked(desktop.listen).mock.calls.map(([event])=>event)).toEqual(['agent:ui','agent:action','agent:browser','companion:reply']);
 await host.listen('pty:exit',()=>{});
 expect(desktop.listen).toHaveBeenCalledTimes(4);
 host.dispose();expect(release).toHaveBeenCalledTimes(4);
});
it('keeps local Desk state and frames on the viewing computer',async()=>{
 const {host,desktop,fetcher}=setup();
 const release=vi.fn();vi.mocked(desktop.listen).mockResolvedValue(release);
 await host.listen('desk:state',()=>{});
 await host.listen('relay:desk',()=>{});
 expect(vi.mocked(desktop.listen).mock.calls.map(([event])=>event)).toEqual(['desk:state','relay:desk']);
 expect(fetcher).not.toHaveBeenCalled();
 host.dispose();expect(release).toHaveBeenCalledTimes(2);
});
it('drops a desktop terminal\'s ops, whose pty ids would alias workspace sessions',async()=>{
 const {host,desktop}=setup();
 let fire:((event:HostEvent<unknown>)=>void)|undefined;
 vi.mocked(desktop.listen).mockImplementation(async(_event,handler)=>{fire=handler as never;return()=>{};});
 const got:unknown[]=[];await host.listen('agent:action',event=>got.push(event.payload));
 fire!({event:'agent:action',id:1,payload:{kind:'close_session',ptyId:3}});
 fire!({event:'agent:action',id:2,payload:{kind:'open_file',path:'/workspace/a.ts',ptyId:null}});
 expect(got).toEqual([{kind:'open_file',path:'/workspace/a.ts',ptyId:null}]);host.dispose();
});
it('keeps workspace channels on the workspace: a desktop channel is only made for desktop commands',async()=>{
 const {host,desktop}=setup();
 await host.invoke('pty_spawn',{cwd:'/workspace',onData:host.channel()}).catch(()=>{});
 expect(desktop.channel).not.toHaveBeenCalled();host.dispose();
});
it('asks the viewing computer when a desktop-level feature says so',async()=>{
 const {host,desktop,fetcher}=setup();
 vi.mocked(desktop.invoke).mockResolvedValue({codex:true});
 expect(await host.invokeDesktop('which_check',{commands:['codex']})).toEqual({codex:true});
 expect(desktop.invoke).toHaveBeenCalledWith('which_check',{commands:['codex']});
 expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('loads public sites through the desktop proxy with no tunnel',async()=>{
 const {host,desktop,fetcher}=setup();
 vi.mocked(desktop.invoke).mockResolvedValue({host:'p.localhost',port:9000,origin:'https://github.com'});
 const args={projectId:'p_1',target:'https://github.com'};
 await host.invoke('preview_start',args);
 expect(desktop.invoke).toHaveBeenCalledWith('preview_start',args);
 expect(desktop.invoke).not.toHaveBeenCalledWith('workspace_forward_open',expect.anything());
 expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('forwards a workspace server and answers each tunnel attempt with a fresh ticket',async()=>{
 const {host,desktop,fetcher}=setup();let ask:((event:{payload:{key:string}})=>void)|undefined;
 vi.mocked(desktop.listen).mockImplementation(async(event:string,handler:unknown)=>{if(event==='workspace-forward:ticket')ask=handler as typeof ask;return ()=>{};});
 vi.mocked(desktop.invoke).mockImplementation(async(command:string)=>(command==='workspace_forward_open'?3000:undefined) as never);
 fetcher.mockImplementation(async()=>({ok:true,json:async()=>({ticket:'one-use'})}));
 await host.invoke('preview_start',{projectId:'p_1',target:'http://localhost:3000/app'});
 const open=vi.mocked(desktop.invoke).mock.calls.find(([command])=>command==='workspace_forward_open')!;
 const key=(open[1] as {key:string}).key;expect((open[1] as {port:number}).port).toBe(3000);
 expect(desktop.invoke).toHaveBeenCalledWith('preview_allow_ports',{ports:[3000]});
 expect(desktop.invoke).toHaveBeenCalledWith('preview_start',{projectId:'p_1',target:'http://localhost:3000/app',forwardedPort:3000});
 ask!({payload:{key:'another-workspace'}});expect(fetcher).not.toHaveBeenCalled();
 ask!({payload:{key}});
 await vi.waitFor(()=>expect(desktop.invoke).toHaveBeenCalledWith('workspace_forward_ticket',{key,url:expect.stringContaining('/v1/stream?ticket=one-use')}));
 expect(JSON.parse(fetcher.mock.calls.at(-1)![1].body as string).stream).toBe('/forward');
 host.dispose();expect(desktop.invoke).toHaveBeenCalledWith('workspace_forward_close',{key});
});
it('carries a device port on its own local port, offered to no page and starting no server forwarding',async()=>{
 const {host,desktop,fetcher}=setup();let ask:((event:{payload:{key:string}})=>void)|undefined;
 vi.mocked(desktop.listen).mockImplementation(async(event:string,handler:unknown)=>{if(event==='workspace-forward:ticket')ask=handler as typeof ask;return ()=>{};});
 vi.mocked(desktop.invoke).mockImplementation(async(command:string)=>(command==='workspace_forward_open'?52011:undefined) as never);
 fetcher.mockImplementation(async()=>({ok:true,json:async()=>({ticket:'one-use'})}));
 expect(await host.forwardDevicePort(5555,52011)).toBe(52011);
 const open=vi.mocked(desktop.invoke).mock.calls.find(([command])=>command==='workspace_forward_open')!;
 expect(open[1]).toMatchObject({port:5555,local:52011});
 expect(desktop.invoke).not.toHaveBeenCalledWith('preview_allow_ports',expect.anything());
 expect(host.forwardedLoopbackPorts()).toEqual([]);
 // Its tunnel still gets fresh tickets.
 ask!({payload:{key:(open[1] as {key:string}).key}});
 await vi.waitFor(()=>expect(desktop.invoke).toHaveBeenCalledWith('workspace_forward_ticket',expect.objectContaining({url:expect.stringContaining('ticket=one-use')})));
 // Detected dev servers are forwarded only once a preview asked for the tunnel.
 (host as unknown as {forwardDetected:(stats:unknown)=>void}).forwardDetected([{ports:[3000]}]);
 expect(vi.mocked(desktop.invoke).mock.calls.filter(([command])=>command==='workspace_forward_open')).toHaveLength(1);
 host.dispose();
});
it('allows only ports that kept their number on this computer',async()=>{
 const {host,desktop}=setup();
 vi.mocked(desktop.listen).mockResolvedValue(()=>{});
 vi.mocked(desktop.invoke).mockImplementation(async(command:string)=>(command==='workspace_forward_open'?51000:undefined) as never);
 await host.invoke('preview_start',{projectId:'p_1',target:'http://localhost:3000'});
 expect(desktop.invoke).toHaveBeenCalledWith('preview_allow_ports',{ports:[]});
 expect(desktop.invoke).toHaveBeenCalledWith('preview_start',expect.objectContaining({forwardedPort:51000}));host.dispose();
});
it('keeps the scratchpad on the viewing computer, but attaches workspace files through the workspace',async()=>{
 const {host,desktop,fetcher}=setup();
 vi.mocked(desktop.invoke).mockResolvedValue({id:'n1'});
 const note={projectId:'p_1',title:'Number Vandurucha'};
 expect(await host.invoke('notes_create',note)).toEqual({id:'n1'});
 await host.invoke('notes_list',{projectId:'p_1',status:null,limit:50});
 expect(desktop.invoke).toHaveBeenCalledWith('notes_create',note);
 expect(desktop.invoke).toHaveBeenCalledWith('notes_list',{projectId:'p_1',status:null,limit:50});
 expect(fetcher).not.toHaveBeenCalled();
 fetcher.mockImplementation(async()=>({ok:true,json:async()=>({result:{b64:btoa('hi'),size:2}})}));
 await host.invoke('notes_attach_file',{projectId:'p_1',id:'n1',path:'/workspace/a.txt'});
 expect(desktop.invoke).not.toHaveBeenCalledWith('notes_attach_file',expect.anything());
 expect(fetcher.mock.calls.at(-1)![0]).toContain('/workspaces/alice/native');
 expect(desktop.invoke).toHaveBeenCalledWith('notes_add_attachment',{projectId:'p_1',id:'n1',kind:'artifact',title:'a',data:'hi',ext:'txt'});
 host.dispose();
});
const connection = {endpoint:'http://127.0.0.1:8787',token:'synthetic-token',workspaceId:'alice',workspaceName:'Alice'};
function setup() {
  const desktop = {kind:'native',invoke:vi.fn(),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
  const host = new NativeWorkspaceHost(connection, desktop);
  const fetcher = vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body || '{}'));
    return {ok:true,json:async()=>url.endsWith('/sessions')?{id:7,title:'shell',cols:120,rows:40,exitCode:null,accountId:null}:{result:body.command==='fs_read_file'?[65]:null}};
  });
  vi.stubGlobal('fetch', fetcher);
  return {host, desktop, fetcher};
}
it('routes files to the selected VM without invoking local filesystem commands', async () => {
  const {host,desktop,fetcher}=setup();
  expect(await host.invoke('fs_read_file',{path:'/workspace/a.txt'})).toEqual([65]);
  expect(fetcher.mock.calls[0][0]).toContain('/workspaces/alice/native');
  expect(desktop.invoke).not.toHaveBeenCalled();
  host.dispose();
});
it('loads launch directories on the first All workspaces stats read without registering a renderer',async()=>{
 const {host,fetcher,desktop}=setup();
 let reads=0;
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  const {command}=JSON.parse(String(options.body||'{}'));
  if(url.endsWith('/sessions'))return {ok:true,json:async()=>[{id:7,exitCode:null}]};
  if(command==='pty_metadata_get') {
   reads++;
   return {ok:true,json:async()=>({result:{7:{cwd:'/workspace/api',title:'agent'}}})};
  }
  return {ok:true,json:async()=>({result:[{id:7,cwd:'/workspace'}]})};
 });
 expect(await host.invoke('pty_stats')).toMatchObject([{id:7,cwd:'/workspace/api',title:'agent'}]);
 await host.invoke('pty_stats');
 expect(reads).toBe(1);
 expect(desktop.invoke).not.toHaveBeenCalled();
 host.dispose();
});
it('supplies remote foreground-agent evidence to the existing agent grouping',async()=>{
 const {host,fetcher,desktop}=setup();
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  const body=JSON.parse(String(options.body||'{}'));
  return {ok:true,json:async()=>url.endsWith('/sessions')?[{id:7,title:'shell',cols:120,rows:40,exitCode:null}]:{result:body.command==='session_process_stats'?[{id:7,title:'shell',cwd:'/workspace',agent_hint:{bin:'claude',pkg:null,path:'/usr/bin/claude',interactive:true},procs:[]}]:null}};
 });
 const stats=await host.invoke<Array<{agent_hint:{bin:string}}>>('pty_stats');
 expect(stats[0].agent_hint.bin).toBe('claude');expect(desktop.invoke).not.toHaveBeenCalled();host.dispose();
});
it('publishes foreground-agent stats through the subscribed remote polling event',async()=>{
 vi.useFakeTimers();
 const {host,fetcher}=setup();const handler=vi.fn();
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  const body=JSON.parse(String(options.body||'{}'));
  return {ok:true,json:async()=>url.endsWith('/sessions')?[{id:7,title:'shell',cols:120,rows:40,exitCode:null}]:{result:body.command==='session_process_stats'?[{id:7,agent_hint:{bin:'claude'},procs:[]}]:null}};
 });
 try {
  await host.listen('pty:stats',handler);await vi.advanceTimersByTimeAsync(3000);
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({payload:[expect.objectContaining({id:7,agent_hint:{bin:'claude'}})]}));
 }finally{host.dispose();vi.useRealTimers();}
});
it('remote failures never execute an agent locally', async () => {
  const {host,desktop,fetcher}=setup();
  fetcher.mockRejectedValue(new Error('Disconnected'));
  await expect(host.invoke('pty_spawn_detached',{cwd:'/workspace',command:'codex'})).rejects.toThrow('Disconnected');
  expect(desktop.invoke).not.toHaveBeenCalled();
  host.dispose();
});
it('spawns shells in the selected workspace and quotes argv and environment', async () => {
  const {host,fetcher}=setup();
  await host.invoke('pty_spawn_argv',{cwd:'/workspace/repo',projectId:'trusted-project',argv:['codex',"a'b"],env:[['KEY','a b'],['CANOPY_ACCOUNT_POOL','team']]});
  const body=JSON.parse(fetcher.mock.calls[0][1].body);
  expect(body.command).toContain("cd '/workspace/repo'");
  expect(body.command).toContain("'KEY=a b'");
  expect(body.command).toContain("'a'\\''b'");
  expect(body.command).not.toContain('CANOPY_ACCOUNT_POOL');
  expect(body.accountId).toBe('team');
  expect(body.projectId).toBe('trusted-project');
  expect(body.requestId).toBeTruthy();
  host.dispose();
});
it('only explicit desktop UI commands stay native', async () => {
  const {host,desktop}=setup();
  await host.invoke('watchdog_ack',{generation:1});
  expect(desktop.invoke).toHaveBeenCalledWith('watchdog_ack',{generation:1});
  await expect(host.invoke('pty_spawn',{cwd:'/Users/local'})).rejects.toThrow('remote workspace');
  host.dispose();
});
it('keeps clipboard and microphone operations and events on the display computer',async()=>{
 const {host,desktop,fetcher}=setup();
 await host.invoke('clipboard_image_png');
 await host.invoke('clipboard_read',{id:1});await host.invoke('dictation_start',{modelId:'test'});
 await host.listen('clipboard:changed',()=>{});await host.listen('dictation:partial',()=>{});
 expect(desktop.invoke).toHaveBeenCalledWith('clipboard_image_png',{});
 expect(desktop.invoke).toHaveBeenCalledWith('clipboard_read',{id:1});expect(desktop.invoke).toHaveBeenCalledWith('dictation_start',{modelId:'test'});
 expect(desktop.listen).toHaveBeenCalledWith('clipboard:changed',expect.any(Function));expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('batches terminal keystrokes in order instead of racing HTTP input', async () => {
  const {host,fetcher}=setup();
  await Promise.all(['p','w','d','\r'].map(data=>host.invoke('pty_write',{id:7,data})));
  const inputs=fetcher.mock.calls.filter(([url])=>url.endsWith('/input')).map(([,options])=>JSON.parse(options.body).data);
  expect(inputs.join('')).toBe('pwd\r');
  expect(inputs.length).toBe(1);
  host.dispose();
});

it('orders terminal parsing with acknowledgements and rejects obsolete detaches', async()=>{
 const {host,fetcher}=setup();
 class Socket {
  static all:Socket[]=[];onmessage?: (event:{data:string})=>void;onclose?:()=>void;closed=false;
  constructor(){Socket.all.push(this);}close(){this.closed=true;}sendFrame(value:unknown){this.onmessage?.({data:JSON.stringify(value)});}
 }
 vi.stubGlobal('WebSocket',Socket);
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')&&options.method==='GET'?[{id:7,title:'shell',cols:40,rows:10,exitCode:null}]:url.endsWith('/sessions')?{id:7,title:'shell',cols:40,rows:10,exitCode:null}:{result:null}}));
 const channel={onmessage:vi.fn()};
 const spawned=await host.invoke<{generation:number}>('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:channel});
 const socket=Socket.all[0];
 socket.sendFrame({t:'snapshot',b64:btoa('screen'),start:100,end:100,reset:true,cols:40,rows:10});
 socket.sendFrame({t:'data',b64:btoa('next'),start:100,end:104,cols:20,rows:5});
 expect(channel.onmessage).toHaveBeenCalledTimes(1);
 await host.invoke('pty_ack',{id:7,generation:spawned.generation-1,bytes:6});expect(channel.onmessage).toHaveBeenCalledTimes(1);
 await host.invoke('pty_ack',{id:7,generation:spawned.generation,bytes:6});expect(channel.onmessage).toHaveBeenCalledTimes(2);
 const {decodePtyChunk}=await import('../ipc');
 const frame=decodePtyChunk(channel.onmessage.mock.calls[0][0]);expect(frame).toMatchObject({reset:true,start:100,end:100,cols:40,rows:10,gap:false});
 const attached=await host.invoke<{generation:number}>('pty_attach_desktop',{id:7});
 await host.invoke('pty_detach_desktop',{id:7,generation:spawned.generation});
 expect(Socket.all[1].closed).toBe(false);expect(attached.generation).not.toBe(spawned.generation);
 host.dispose();
});

it('download picks its save folder on the desktop and binds to this workspace',async()=>{
 const {host,desktop,fetcher}=setup();
 await host.invoke('execution_remote_download',{id:'job',source:'/workspace/data',kind:'folder',workspaceId:'wrong'});
 expect(desktop.invoke).toHaveBeenCalledWith('execution_remote_download',{id:'job',source:'/workspace/data',kind:'folder',workspaceId:'alice',endpoint:connection.endpoint});
 await host.listen('remote:download-progress',()=>{});expect(desktop.listen).toHaveBeenCalledWith('remote:download-progress',expect.any(Function));
 expect(fetcher).not.toHaveBeenCalled();host.dispose();
});

it('local disk upload chooser stays on the desktop and binds to this workspace',async()=>{
 const {host,desktop,fetcher}=setup();
 await host.invoke('execution_remote_upload',{id:'test-job',destination:'/workspace/data',kind:'files',workspaceId:'wrong'});
 expect(desktop.invoke).toHaveBeenCalledWith('execution_remote_upload',{id:'test-job',destination:'/workspace/data',kind:'files',workspaceId:'alice',endpoint:connection.endpoint});
 await host.listen('remote:upload-progress',()=>{});expect(desktop.listen).toHaveBeenCalledWith('remote:upload-progress',expect.any(Function));
 await host.invoke('execution_remote_upload_cancel',{id:'test-job'});expect(fetcher).not.toHaveBeenCalled();host.dispose();
});

it('preserves a fast-exiting run when its initial resize reaches an already closed PTY',async()=>{
 const {host,fetcher}=setup();
 vi.stubGlobal('WebSocket',class {close(){} });
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  if(url.endsWith('/resize'))return {ok:false,json:async()=>({error:'Terminal resize failed'})};
  const completed={id:7,title:'synthetic',cols:120,rows:40,exitCode:127,accountId:null,kind:'build'};
  return {ok:true,json:async()=>url.endsWith('/sessions')?(options.method==='GET'?[completed]:{...completed,exitCode:null}):url.endsWith('/ticket')?{ticket:'synthetic'}:{result:null}};
 });
 try {
  const spawned=await host.invoke<{id:number;generation:number;run:boolean}>('pty_spawn',{cwd:'/workspace',runCommand:'synthetic',cols:80,rows:24,onData:{onmessage:vi.fn()}});
  expect(spawned.id).toBe(7);expect(spawned.generation).toBeGreaterThan(0);expect(spawned.run).toBe(true);
  expect(fetcher.mock.calls.filter(([url,opts])=>url.endsWith('/sessions')&&opts.method==='POST')).toHaveLength(1);
 }finally{host.dispose();}
});
it('still reports genuine resize failures for a running remote process',async()=>{
 const {host,fetcher}=setup();
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>url.endsWith('/resize')?{ok:false,json:async()=>({error:'Terminal resize failed'})}:{ok:true,json:async()=>url.endsWith('/sessions')?(options.method==='GET'?[{id:7,exitCode:null}]:{id:7,exitCode:null}):{result:null}});
 try{await expect(host.invoke('pty_spawn',{cwd:'/workspace',cols:80,rows:24})).rejects.toThrow('Terminal resize failed');}finally{host.dispose();}
});

it('delivers the final output before reporting an already-completed run',async()=>{
 const {host,fetcher}=setup();const exited=vi.fn();await host.listen('pty:exit',exited);
 class Socket {static all:Socket[]=[];onmessage?:(e:{data:string})=>void;constructor(){Socket.all.push(this);}close(){} }
 vi.stubGlobal('WebSocket',Socket);
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  if(url.endsWith('/resize'))return {ok:false,json:async()=>({error:'Terminal resize failed'})};
  const session={id:7,title:'synthetic',cols:120,rows:40,exitCode:127,accountId:null,kind:'build'};
  return {ok:true,json:async()=>url.endsWith('/sessions')?(options.method==='GET'?[session]:{...session,exitCode:null}):url.endsWith('/ticket')?{ticket:'synthetic'}:{result:null}};
 });
 try{
  const channel={onmessage:vi.fn()};const spawned=await host.invoke<{generation:number}>('pty_spawn',{cwd:'/workspace',runCommand:'synthetic',cols:80,rows:24,onData:channel});
  Socket.all[0].onmessage?.({data:JSON.stringify({t:'snapshot',b64:btoa('actual command error'),start:0,end:20,reset:true,cols:120,rows:40})});
  expect(channel.onmessage).toHaveBeenCalledOnce();expect(exited).not.toHaveBeenCalled();
  await host.invoke('pty_ack',{id:7,generation:spawned.generation,bytes:20});
  expect(exited).toHaveBeenCalledWith(expect.objectContaining({payload:expect.objectContaining({id:7,exit_code:127})}));
 }finally{host.dispose();}
});

it('uploads dropped files (not only images) through the desktop into the bound remote workspace',async()=>{
 const {host,desktop,fetcher}=setup();
 vi.mocked(desktop.invoke).mockResolvedValue(['/workspace/.canopy/attachments/image.png']);
 const paths=['/tmp/local-screenshot.png','/tmp/report.pdf'];
 expect(await host.invoke('spot_stage_drop_images',{dir:'/workspace',paths,progressId:'drop-1'})).toEqual(['/workspace/.canopy/attachments/image.png']);
 expect(desktop.invoke).toHaveBeenCalledWith('execution_remote_stage_images',{dir:'/workspace',paths,progressId:'drop-1',workspaceId:'alice',endpoint:connection.endpoint});
 expect(fetcher.mock.calls[0][0]).toContain('/resources');host.dispose();
});

it('does not announce desktop-owned spawns as new external terminals', async () => {
 const {host}=setup();
 const discovered=vi.fn();
 await host.listen('pty:spawned',discovered);
 const result=await host.invoke<{id:number}>('pty_spawn_argv',{cwd:'/workspace',argv:['bash']});
 expect(result.id).toBe(7);
 expect(discovered).not.toHaveBeenCalled();
 host.dispose();
});

it('renews managed access without terminal listeners and stops heartbeats while idle or disposed',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000000);
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev'};
 const invoke=vi.fn().mockImplementation(async(command:string)=>command==='canopy_account_request'?{connection:{...managed,token:`renewed-${Date.now()}`},expiresAt:new Date(Date.now()+120000).toISOString()}:undefined);
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>({})});vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 const renewals=()=>invoke.mock.calls.filter(([command])=>command==='canopy_account_request');
 try{
  await vi.advanceTimersByTimeAsync(150000);
  expect(renewals()).toHaveLength(3);expect(fetcher).toHaveBeenCalledTimes(5);
  expect(fetcher.mock.calls.every(([url])=>url.endsWith('/open'))).toBe(true);
  host.setProjectIdle(true);await vi.advanceTimersByTimeAsync(150000);
  expect(fetcher).toHaveBeenCalledTimes(5);
  host.setProjectIdle(false);await vi.advanceTimersByTimeAsync(30000);
  expect(renewals()).toHaveLength(4);
  host.dispose();await vi.advanceTimersByTimeAsync(150000);expect(fetcher).toHaveBeenCalledTimes(6);
 }finally{host.dispose();vi.useRealTimers();}
});
it('rejects invalid renewed credentials before sending requests or persisting them',async()=>{
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev'};
 const invoke=vi.fn().mockResolvedValue({connection:{...managed,token:'invalid'},expiresAt:'not-a-date'});
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);const host=new NativeWorkspaceHost(managed,desktop);
 try{
  await expect(host.invoke('fs_read_file',{path:'/workspace/test'})).rejects.toThrow('invalid credential');
  expect(fetcher).not.toHaveBeenCalled();expect(invoke).toHaveBeenCalledTimes(1);
 }finally{host.dispose();}
});
it('delivers remote hook events and advances a per-IDE cursor, stopping on disposal',async()=>{
 vi.useFakeTimers();const {host,fetcher}=setup();const handler=vi.fn();const cursors:unknown[]=[];
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  const body=JSON.parse(String(options.body||'{}'));
  if(body.command==='agent_events_poll'){
   cursors.push(body.args.cursor);
   return {ok:true,json:async()=>({result:{cursor:'11:80',lines:cursors.length===1?['{"agent":"claude","hook_event_name":"Stop"}']:[]}})};
  }
  return {ok:true,json:async()=>url.endsWith('/sessions')?[]:{result:null}};
 });
 try{
  await host.listen('agent:events',handler);
  await vi.advanceTimersByTimeAsync(6000);
  expect(cursors).toEqual([null,'11:80']);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({payload:['{"agent":"claude","hook_event_name":"Stop"}']}));
  host.dispose();await vi.advanceTimersByTimeAsync(6000);expect(cursors).toHaveLength(2);
 }finally{host.dispose();vi.useRealTimers();}
});
it('Canopy account changes invalidate managed credentials before a later refresh or native request',async()=>{
 const desktop={kind:'native',invoke:vi.fn().mockResolvedValue({connection:{endpoint:'https://workspace.workspaces.canopyide.dev',workspaceId:'workspace',workspaceName:'Workspace',token:'new-account'},expiresAt:new Date(Date.now()+300000).toISOString()}),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn().mockResolvedValue(Response.json({result:'safe'}));vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost({endpoint:'https://workspace.workspaces.canopyide.dev',workspaceId:'workspace',workspaceName:'Workspace',token:'old-account'},desktop);
 try{
  await host.invoke('fs_read_file',{path:'/workspace/app.ts'});expect(fetcher).toHaveBeenCalledTimes(1);vi.mocked(desktop.invoke).mockClear();
  window.dispatchEvent(new Event('canopy:account-changed'));
  await expect(host.invoke('fs_read_file',{path:'/workspace/secret'})).rejects.toThrow('disconnected');await expect(host.client.workspace('workspace','/sessions')).rejects.toThrow('disconnected');await expect(host.invoke('clipboard_read')).rejects.toThrow('disconnected');
  expect(fetcher).toHaveBeenCalledTimes(1);expect(desktop.invoke).not.toHaveBeenCalled();
 }finally{host.dispose();}
});
it('disposed adapters do not release a late remote result to the next account',async()=>{
 const {host}=setup();let resolve!:(value:Response)=>void;vi.stubGlobal('fetch',vi.fn(()=>new Promise<Response>(r=>{resolve=r;})));
 const pending=host.invoke('fs_read_file',{path:'/workspace/private'});await Promise.resolve();await Promise.resolve();host.dispose();resolve(Response.json({result:'old-account-data'}));await expect(pending).rejects.toThrow('disconnected');
});
it('disposed adapters suppress native event callbacks and release their subscriptions',async()=>{
 const {host,desktop}=setup();let forward!:(event:HostEvent<unknown>)=>void;const release=vi.fn();vi.mocked(desktop.listen).mockImplementation(async(_event,handler)=>{forward=handler;return release;});const handler=vi.fn();
 await host.listen('clipboard:changed',handler);forward({event:'clipboard:changed',id:1,payload:'before'});expect(handler).toHaveBeenCalledTimes(1);host.dispose();forward({event:'clipboard:changed',id:2,payload:'after'});expect(handler).toHaveBeenCalledTimes(1);expect(release).toHaveBeenCalledTimes(1);await expect(host.listen('clipboard:changed',handler)).rejects.toThrow('disconnected');
});
it('native UI results arriving after disposal are not returned to the old workspace',async()=>{
 const {host,desktop}=setup();let resolve!:(value:unknown)=>void;vi.mocked(desktop.invoke).mockImplementation(()=>new Promise(r=>{resolve=r;}));const pending=host.invoke('clipboard_read');host.dispose();resolve('next-account-private-data');await expect(pending).rejects.toThrow('disconnected');
});

it('viewer host browses files but rejects terminal, uploads and mutations before native or HTTP execution',async()=>{
 const desktop={kind:'native',invoke:vi.fn(),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const viewer=new NativeWorkspaceHost({...connection,scope:'view'},desktop),fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>({result:[65]})});vi.stubGlobal('fetch',fetcher);
 expect(viewer.readOnly).toBe(true);expect(await viewer.invoke('fs_read_file',{path:'/workspace/projects/app/readme.md'})).toEqual([65]);
 fetcher.mockClear();for(const command of ['pty_spawn','fs_write_file','profile_import_credentials','cli_update','execution_remote_upload','spot_save_context_image'])await expect(viewer.invoke(command,{})).rejects.toThrow('read-only');
 expect(fetcher).not.toHaveBeenCalled();expect(desktop.invoke).not.toHaveBeenCalled();viewer.dispose();
});

it('view-only workspace cannot start or request interactive remote browser tickets',async()=>{
 const desktop={kind:'native',invoke:vi.fn(),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const host=new NativeWorkspaceHost({...connection,scope:'view'},desktop);const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
 await expect(host.invoke('preview_start',{projectId:'p_1',target:'http://localhost:3000'})).rejects.toThrow('read-only');expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('parks terminal reconnects and heartbeats while the workspace is intentionally stopping',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000000);
 const {connectionKey,reportWorkspaceLifecycle}=await import('./connectionState');
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev'},key=connectionKey(managed.endpoint,'alice');
 const invoke=vi.fn().mockImplementation(async(command:string)=>command==='canopy_account_request'?{connection:{...managed,token:'renewed'},expiresAt:new Date(Date.now()+3600000).toISOString()}:undefined);
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 class Socket {static CONNECTING=0;static all:Socket[]=[];readyState=0;onopen?:()=>void;onclose?:()=>void;onmessage?:()=>void;onerror?:()=>void;constructor(){Socket.all.push(this);}close(){this.onclose?.();}}
 vi.stubGlobal('WebSocket',Socket);
 const fetcher=vi.fn().mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')&&options.method!=='GET'?{id:7,title:'shell',cols:40,rows:10,exitCode:null}:{result:null}}));
 vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 try{
  await host.invoke('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:{onmessage:vi.fn()}});
  expect(Socket.all).toHaveLength(1);
  reportWorkspaceLifecycle(key,'stopping');
  const requests=fetcher.mock.calls.length;
  Socket.all[0].close();
  await vi.advanceTimersByTimeAsync(120000);
  // No ticket requests, sockets or heartbeats against compute that is stopping.
  expect(Socket.all).toHaveLength(1);expect(fetcher.mock.calls.length).toBe(requests);
  // Waking the workspace clears the lifecycle and the terminal reconnects.
  reportWorkspaceLifecycle(key,null);
  await vi.advanceTimersByTimeAsync(2500);
  expect(Socket.all).toHaveLength(2);
 }finally{host.dispose();reportWorkspaceLifecycle(key,null);vi.useRealTimers();}
});

it('reconnects a waiting terminal as soon as the workspace answers, not after its backoff',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000000);vi.spyOn(Math,'random').mockReturnValue(0.5);// the retry delay is jittered; pin it so the waits below are exact
 const invoke=vi.fn().mockImplementation(async(command:string)=>command==='canopy_account_request'?{connection,expiresAt:new Date(Date.now()+3600000).toISOString()}:undefined);
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 class Socket {static CONNECTING=0;static all:Socket[]=[];readyState=0;onopen?:()=>void;onclose?:()=>void;onmessage?:()=>void;onerror?:()=>void;constructor(){Socket.all.push(this);}close(){this.onclose?.();}}
 vi.stubGlobal('WebSocket',Socket);
 const shell={id:7,title:'shell',cols:40,rows:10,exitCode:null};
 const fetcher=vi.fn().mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')?(options.method==='POST'?shell:[shell]):{result:null}}));
 vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(connection,desktop);
 try{
  await host.invoke('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:{onmessage:vi.fn()}});
  // Four failed attempts push the backoff past 8s.
  for(const wait of [1600,2600,4600]){Socket.all.at(-1)!.close();await vi.advanceTimersByTimeAsync(wait);}
  Socket.all.at(-1)!.close();
  const before=Socket.all.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(Socket.all).toHaveLength(before);
  // The session poll gets an answer: the terminal reconnects now.
  await host.invoke('pty_renderer_sessions');await vi.advanceTimersByTimeAsync(0);
  expect(Socket.all).toHaveLength(before+1);
  // A refusal right after does not turn the poll into a 3s retry loop.
  Socket.all.at(-1)!.close();
  await host.invoke('pty_renderer_sessions');await vi.advanceTimersByTimeAsync(0);
  expect(Socket.all).toHaveLength(before+1);
 }finally{host.dispose();vi.useRealTimers();vi.restoreAllMocks();}
});

it('keeps backing off when the host closes a stream right after its snapshot, instead of retrying every second',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000000);vi.spyOn(Math,'random').mockReturnValue(0.5);
 const invoke=vi.fn().mockImplementation(async(command:string)=>command==='canopy_account_request'?{connection,expiresAt:new Date(Date.now()+3600000).toISOString()}:undefined);
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 class Socket {static CONNECTING=0;static all:Socket[]=[];readyState=0;onopen?:()=>void;onclose?:()=>void;onmessage?:(event:{data:string})=>void;onerror?:()=>void;constructor(){Socket.all.push(this);}close(){this.onclose?.();}}
 vi.stubGlobal('WebSocket',Socket);
 const shell={id:7,title:'shell',cols:40,rows:10,exitCode:null};
 const fetcher=vi.fn().mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')?(options.method==='POST'?shell:[shell]):{result:null}}));
 vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(connection,desktop);
 // What the host does to a slow consumer: a full snapshot, then a close.
 const snapshotThenClose=()=>{const socket=Socket.all.at(-1)!;socket.onopen?.();socket.onmessage?.({data:JSON.stringify({t:'snapshot',b64:''})});socket.close();};
 const reconnectsAfter=async(ms:number)=>{const before=Socket.all.length;await vi.advanceTimersByTimeAsync(ms);return Socket.all.length-before;};
 try{
  await host.invoke('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:{onmessage:vi.fn()}});
  snapshotThenClose();expect(await reconnectsAfter(900)).toBe(0);expect(await reconnectsAfter(200)).toBe(1);// 1s
  snapshotThenClose();expect(await reconnectsAfter(1500)).toBe(0);expect(await reconnectsAfter(600)).toBe(1);// 2s, not 1s again
  snapshotThenClose();expect(await reconnectsAfter(3500)).toBe(0);expect(await reconnectsAfter(700)).toBe(1);// 4s
 }finally{host.dispose();vi.useRealTimers();vi.restoreAllMocks();}
});
it('forgets earlier failures once a stream has stayed up',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000000);vi.spyOn(Math,'random').mockReturnValue(0.5);
 const invoke=vi.fn().mockImplementation(async(command:string)=>command==='canopy_account_request'?{connection,expiresAt:new Date(Date.now()+3600000).toISOString()}:undefined);
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 class Socket {static CONNECTING=0;static all:Socket[]=[];readyState=0;onopen?:()=>void;onclose?:()=>void;onmessage?:(event:{data:string})=>void;onerror?:()=>void;constructor(){Socket.all.push(this);}close(){this.onclose?.();}}
 vi.stubGlobal('WebSocket',Socket);
 const shell={id:7,title:'shell',cols:40,rows:10,exitCode:null};
 vi.stubGlobal('fetch',vi.fn().mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')?(options.method==='POST'?shell:[shell]):{result:null}})));
 const host=new NativeWorkspaceHost(connection,desktop);
 const snapshot=()=>{const socket=Socket.all.at(-1)!;socket.onopen?.();socket.onmessage?.({data:JSON.stringify({t:'snapshot',b64:''})});return socket;};
 const reconnectsAfter=async(ms:number)=>{const before=Socket.all.length;await vi.advanceTimersByTimeAsync(ms);return Socket.all.length-before;};
 try{
  await host.invoke('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:{onmessage:vi.fn()}});
  snapshot().close();await reconnectsAfter(1100);snapshot().close();await reconnectsAfter(2100);// two quick failures: next wait would be 4s
  const healthy=snapshot();await vi.advanceTimersByTimeAsync(10_500);// then it stays up
  healthy.close();expect(await reconnectsAfter(1100)).toBe(1);// back to 1s
 }finally{host.dispose();vi.useRealTimers();vi.restoreAllMocks();}
});
it('sends keystrokes over the stream socket once the gateway offers it and falls back to HTTP across a reconnect',async()=>{
 const {host,fetcher}=setup();
 class Socket {
  static all:Socket[]=[];readyState=1;sent:Array<{t:string;id:string;seq:number;data:string}>=[];onmessage?:(event:{data:string})=>void;onclose?:()=>void;onopen?:()=>void;
  constructor(){Socket.all.push(this);}close(){this.readyState=3;this.onclose?.();}send(text:string){this.sent.push(JSON.parse(text));}frame(value:unknown){this.onmessage?.({data:JSON.stringify(value)});}
 }
 vi.stubGlobal('WebSocket',Socket);
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')&&options.method==='GET'?[{id:7,title:'shell',cols:40,rows:10,exitCode:null}]:url.endsWith('/sessions')?{id:7,title:'shell',cols:40,rows:10,exitCode:null}:url.endsWith('/input')?{ok:true}:{result:null}}));
 await host.invoke('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:{onmessage:vi.fn()}});
 const socket=Socket.all[0];socket.frame({t:'hello',input:1});
 const inputs=()=>fetcher.mock.calls.filter(([url])=>String(url).endsWith('/input'));
 const typed=host.invoke('pty_write',{id:7,data:'l'});await new Promise(r=>setTimeout(r,0));
 const second=host.invoke('pty_write',{id:7,data:'s'});await new Promise(r=>setTimeout(r,0));
 expect(socket.sent.map(f=>[f.seq,f.data])).toEqual([[1,'l'],[2,'s']]);expect(inputs()).toHaveLength(0);
 socket.frame({t:'input-ack',id:socket.sent[0].id,seq:1});await typed;
 // The socket drops before acknowledging 's': it is resent once over HTTP with its identity.
 socket.close();await second;
 expect(inputs().map(([,options])=>JSON.parse(String((options as RequestInit).body)))).toEqual([{data:'s',id:socket.sent[0].id,seq:2}]);
 host.dispose();
});


it('reuses saved managed credentials on return only for the same account and before the renewal margin',async()=>{
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev',expiresAt:new Date(Date.now()+300000).toISOString(),credentialAccountKey:'account-a',clientId:'same-lease'};
 const invoke=vi.fn().mockResolvedValue('account-a');
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>({result:null})});vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 try{
  await host.invoke('fs_read_file',{path:'/workspace/file'});
  await host.invoke('fs_stat',{path:'/workspace/file'});
  expect(invoke).toHaveBeenCalledTimes(1);expect(invoke).toHaveBeenCalledWith('canopy_account_cache_key');
  expect(host.connectionClientId).toBe('same-lease');
 }finally{host.dispose();}
});
it.each(['different-account','expired'])('refreshes a saved connection with %s and persists server-issued freshness',async scenario=>{
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev',expiresAt:new Date(Date.now()+(scenario==='expired'?30000:300000)).toISOString(),credentialAccountKey:'account-a'};
 const expiration=new Date(Date.now()+300000).toISOString();
 const invoke=vi.fn().mockImplementation(async(command:string)=>command==='canopy_account_cache_key'?'account-b':command==='canopy_account_request'?{connection:{...managed,token:'renewed'},expiresAt:expiration}:undefined);
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>({result:null})});vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 try{
  await host.invoke('fs_read_file',{path:'/workspace/file'});
  expect(invoke).toHaveBeenCalledWith('canopy_account_request',expect.anything());
  expect(invoke).toHaveBeenCalledWith('execution_remote_set',{connection:expect.objectContaining({token:'renewed',expiresAt:expiration,credentialAccountKey:'account-b',clientId:expect.any(String)})});
  expect(fetcher.mock.calls[0][1].headers.authorization).toBe('Bearer renewed');
 }finally{host.dispose();}
});

function deferredFetch(){
 const pending:Array<{url:string;command?:string;resolve:()=>void}>=[];
 const fetcher=vi.fn().mockImplementation((url:string,options:RequestInit)=>{
  const command=JSON.parse(String(options.body||'{}')).command as string|undefined;
  const body=url.endsWith('/ticket')?{ticket:'t-'+pending.length}:url.endsWith('/sessions')?[{id:7,title:'agent',cols:80,rows:24,exitCode:null}]:{result:command==='instance_id'?'remote-alice':command==='pty_metadata_get'?{'7':{cwd:'/workspace/app',name:'Where are we at?'}}:null};
  return new Promise(resolve=>pending.push({url,command,resolve:()=>resolve({ok:true,json:async()=>body})}));
 });
 vi.stubGlobal('fetch',fetcher);
 const settle=async()=>{for(let i=0;i<10;i++)await Promise.resolve();};
 return {pending,fetcher,settle};
}
it('asks for metadata, sessions and the instance together on the boot handshake',async()=>{
 const desktop={kind:'native',invoke:vi.fn().mockResolvedValue({generation:3}),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const host=new NativeWorkspaceHost(connection,desktop);
 const {pending,fetcher,settle}=deferredFetch();
 const registration=host.invoke<{generation:number;instance?:string;sessions:Array<{id:number;cwd:string}>}>('pty_renderer_register');
 await settle();
 expect(pending.map(p=>p.command??p.url.split('/').at(-1)).sort()).toEqual(['instance_id','pty_metadata_get','sessions']);
 pending.forEach(p=>p.resolve());
 const result=await registration;
 expect(result).toMatchObject({generation:3,instance:'remote-alice',sessions:[{id:7,cwd:'/workspace/app'}]});
 const calls=fetcher.mock.calls.length;
 expect(await host.invoke('instance_id')).toBe('remote-alice');
 expect(fetcher.mock.calls.length).toBe(calls);
 host.dispose();
});
it('attaches remote terminals in parallel and joins a retry onto the pending ticket',async()=>{
 const {host}=setup();
 const {pending,settle}=deferredFetch();
 vi.stubGlobal('WebSocket',class {close(){}});
 const first=host.invoke('pty_attach_desktop',{id:7});
 const other=host.invoke('pty_attach_desktop',{id:8});
 await settle();
 expect(pending.filter(p=>p.url.endsWith('/ticket'))).toHaveLength(2);
 const retry=host.invoke('pty_attach_desktop',{id:7});
 await settle();
 expect(pending.filter(p=>p.url.endsWith('/ticket'))).toHaveLength(2);
 for(let i=0;i<5;i++){pending.forEach(p=>p.resolve());await settle();}
 await Promise.allSettled([first,other,retry]);
 host.dispose();
});
it('completes the boot handshake while a poll backlog is being turned away',async()=>{
 const {requestQueue}=await import('./requestQueue');
 const endpoint='http://127.0.0.1:8799',queue=requestQueue(endpoint),releases:Array<()=>void>=[];
 const stalled=Array.from({length:4},()=>queue.run(1,()=>new Promise<void>(r=>releases.push(r))));
 await Promise.resolve();
 const polls=Array.from({length:24},()=>queue.run(0,async()=>'poll'));
 const desktop={kind:'native',invoke:vi.fn().mockResolvedValue({generation:3}),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const host=new NativeWorkspaceHost({...connection,endpoint},desktop);
 const {pending,settle}=deferredFetch();
 const registration=host.invoke<{instance?:string}>('pty_renderer_register');
 await settle();
 releases.forEach(r=>r());
 for(let i=0;i<5;i++){pending.forEach(p=>p.resolve());await settle();}
 await expect(registration).resolves.toMatchObject({instance:'remote-alice'});
 await Promise.all([...stalled,...polls]);
 host.dispose();
});
it('announces an agent the host resumed after a workspace restart, and nothing else it did not spawn',async()=>{
 vi.useFakeTimers();const {host,fetcher}=setup();const spawned=vi.fn();
 let sessions:Array<{id:number;title:string;cols:number;rows:number;exitCode:number|null;accountId:null}>=[{id:4,title:'bash',cols:120,rows:40,exitCode:null,accountId:null}];
 const metadata:Record<string,unknown>={4:{cwd:'/workspace/app',projectId:'p1',title:'✳ Fix checkout',command:'/bin/bash'}};
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>{
  const body=JSON.parse(String(options.body||'{}'));
  if(url.endsWith('/sessions'))return {ok:true,json:async()=>sessions};
  return {ok:true,json:async()=>({result:body.command==='pty_metadata_get'?metadata:null})};
 });
 try{
  await host.listen('pty:spawned',spawned);
  await vi.advanceTimersByTimeAsync(3000);
  expect(spawned).not.toHaveBeenCalled();
  sessions=[{...sessions[0],exitCode:-1},{id:9,title:'cd',cols:120,rows:40,exitCode:null,accountId:null},{id:10,title:'cd',cols:120,rows:40,exitCode:null,accountId:null}];
  metadata[9]={cwd:'/workspace/app',projectId:'p1',title:'✳ Fix checkout',command:'claude --resume 0fc2faf8-f255-43bf-8927-fcb18a615f3d',resumedFrom:4};
  metadata[10]={cwd:'/workspace',projectId:'p1',title:'other',command:'/bin/bash'};
  await vi.advanceTimersByTimeAsync(3000);
  expect(spawned).toHaveBeenCalledOnce();
  expect(spawned.mock.calls[0][0].payload).toEqual(expect.objectContaining({id:9,session_generation:9,cwd:'/workspace/app',project_id:'p1',title:'✳ Fix checkout',command:'claude --resume 0fc2faf8-f255-43bf-8927-fcb18a615f3d',resumed_from:4}));
  await vi.advanceTimersByTimeAsync(3000);
  expect(spawned).toHaveBeenCalledOnce();
 }finally{host.dispose();vi.useRealTimers();}
});
it('retrying an idle member connection renews its expired credential instead of resending it',async()=>{
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev',token:'expired'};
 const invoke=vi.fn().mockResolvedValue({connection:{...managed,token:'renewed'},expiresAt:new Date(Date.now()+120000).toISOString()});
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn().mockImplementation(async()=>Response.json({}));vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 try{
  host.setProjectIdle(true);
  await host.client.workspace('alice','/sessions');
  expect(fetcher.mock.calls[0][1].headers.authorization).toBe('Bearer expired');
  await host.reconnect();
  expect(invoke).toHaveBeenCalledWith('canopy_account_request',expect.objectContaining({route:'/api/operations'}));
  expect(fetcher.mock.calls[1][0]).toMatch(/\/open$/);expect(fetcher.mock.calls[1][1].headers.authorization).toBe('Bearer renewed');
 }finally{host.dispose();}
});
it('a failed saved-credential check is retried rather than failing every later request',async()=>{
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev',credentialAccountKey:'account',expiresAt:new Date(Date.now()+120000).toISOString()};
 const invoke=vi.fn().mockRejectedValueOnce(Error('Keychain unavailable')).mockResolvedValue('account');
 const desktop={kind:'native',invoke,listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn().mockImplementation(async()=>Response.json({}));vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 try{
  await expect(host.client.workspace('alice','/sessions')).rejects.toThrow('Keychain unavailable');
  await host.client.workspace('alice','/sessions');
  expect(fetcher).toHaveBeenCalledTimes(1);expect(fetcher.mock.calls[0][1].headers.authorization).toBe('Bearer synthetic-token');
 }finally{host.dispose();}
});
it('a workspace disconnected by an account change asks for sign-in and its retry reopens the workspace',async()=>{
 const reload=vi.fn();vi.stubGlobal('location',{...window.location,reload});
 const managed={...connection,endpoint:'https://alice.workspaces.canopyide.dev'};
 const desktop={kind:'native',invoke:vi.fn(),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
 const host=new NativeWorkspaceHost(managed,desktop);
 const {result}=renderHook(()=>useConnectionState(connectionKey(managed.endpoint,'alice')));
 try{
  window.dispatchEvent(new Event('canopy:account-changed'));
  await expect(host.client.workspace('alice','/sessions')).rejects.toThrow('disconnected');
  expect(result.current.phase).toBe('authentication-error');
  await host.reconnect();
  expect(reload).toHaveBeenCalledTimes(1);expect(fetcher).not.toHaveBeenCalled();
 }finally{host.dispose();}
});
it('ends a restored tab whose session the workspace no longer has, instead of reconnecting forever',async()=>{
 const {host,fetcher}=setup();
 const sockets:Array<{closed:boolean}>=[];
 vi.stubGlobal('WebSocket',class {closed=false;constructor(){sockets.push(this);}close(){this.closed=true;}});
 let live=[{id:7,title:'shell',cols:80,rows:24,exitCode:null}];
 fetcher.mockImplementation(async(url:string)=>Response.json(url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')?live:{result:null}));
 const key=connectionKey(connection.endpoint,connection.workspaceId);
 const {result}=renderHook(()=>useConnectionState(key));
 const exited=vi.fn();await host.listen('pty:exit',event=>exited(event.payload));
 await expect(host.invoke('pty_attach_desktop',{id:9})).rejects.toThrow('no pty session 9');
 expect(sockets[0].closed).toBe(true);
 await host.invoke('pty_renderer_sessions');
 expect(result.current.phase).toBe('connected');
 // A runtime recreated under an attached tab drops its session from the list.
 await host.invoke('pty_attach_desktop',{id:7});
 live=[];
 await host.invoke('pty_renderer_sessions');
 expect(sockets[1].closed).toBe(true);
 expect(exited).toHaveBeenCalledWith({id:7,session_generation:7,exit_code:null});
 expect(result.current.phase).toBe('connected');
 host.dispose();
});

it('asks the workspace for a Claude IDE server as a request field, never as child env', async () => {
  const {host,fetcher}=setup();
  const {CLAUDE_IDE_MARKER:shared}=await import('../claudeIde');
  const {CLAUDE_IDE_MARKER}=await import('./NativeWorkspaceHost');
  expect(CLAUDE_IDE_MARKER).toBe(shared);
  await host.invoke('pty_spawn',{cwd:'/workspace/projects/app',env:[['CANOPY_CLAUDE_IDE','/workspace/projects/app'],['CLAUDE_CONFIG_DIR','/home/agent/.canopy/profiles/work/.claude']]});
  const body=JSON.parse(fetcher.mock.calls.find(([url])=>String(url).endsWith('/sessions'))![1].body);
  expect(body.claudeIde).toEqual({root:'/workspace/projects/app',configDir:'/home/agent/.canopy/profiles/work/.claude'});
  expect(body.command).not.toContain('CANOPY_CLAUDE_IDE');
  expect(body.command).toContain("'CLAUDE_CONFIG_DIR=/home/agent/.canopy/profiles/work/.claude'");
  fetcher.mockClear();
  await host.invoke('pty_spawn',{cwd:'/workspace',env:[['KEY','v']]});
  expect(JSON.parse(fetcher.mock.calls.find(([url])=>String(url).endsWith('/sessions'))![1].body)).not.toHaveProperty('claudeIde');
  host.dispose();
});

it('hands Claude IDE events from a terminal stream to the window, keyed by that terminal', async()=>{
 const {host,fetcher}=setup();
 class Socket {
  static all:Socket[]=[];onmessage?: (event:{data:string})=>void;onclose?:()=>void;closed=false;
  constructor(){Socket.all.push(this);}close(){this.closed=true;}sendFrame(value:unknown){this.onmessage?.({data:JSON.stringify(value)});}
 }
 vi.stubGlobal('WebSocket',Socket);
 fetcher.mockImplementation(async(url:string,options:RequestInit)=>({ok:true,json:async()=>url.endsWith('/ticket')?{ticket:'synthetic-ticket'}:url.endsWith('/sessions')&&options.method==='GET'?[{id:7,title:'shell',cols:40,rows:10,exitCode:null}]:url.endsWith('/sessions')?{id:7,title:'shell',cols:40,rows:10,exitCode:null}:{result:3}}));
 const seen:unknown[]=[];await host.listen('claude-ide',event=>seen.push(event.payload));
 const channel={onmessage:vi.fn()};
 await host.invoke('pty_spawn_attached_argv',{cwd:'/workspace',argv:['bash'],onData:channel});
 const socket=Socket.all[0];
 socket.sendFrame({t:'snapshot',b64:btoa('screen'),start:0,end:0,reset:true,cols:40,rows:10});
 socket.sendFrame({t:'ide',event:{kind:'diff',ptyId:99,tabName:'tab',path:'/workspace/a.py',contents:'x'}});
 socket.sendFrame({t:'ide',event:{kind:'connection',ptyId:7,root:'/workspace',connected:true}});
 socket.sendFrame({t:'ide',event:null});
 expect(seen).toEqual([{kind:'diff',ptyId:7,tabName:'tab',path:'/workspace/a.py',contents:'x'},{kind:'connection',ptyId:7,root:'/workspace',connected:true}]);
 // IDE frames are not terminal output.
 expect(channel.onmessage).toHaveBeenCalledTimes(1);
 // The window's answers go to the VM's native commands.
 expect(await host.invoke('claude_ide_selection',{path:'/workspace/a.py',params:{text:''}})).toBe(3);
 const native=fetcher.mock.calls.filter(([url])=>String(url).endsWith('/native')).map(([,options])=>JSON.parse(String(options.body)));
 expect(native.at(-1)).toEqual({command:'claude_ide_selection',args:{path:'/workspace/a.py',params:{text:''}}});
 host.dispose();
});
it('tells an older workspace host apart from a missing feature, and says so once',async()=>{
 const {host,fetcher}=setup();
 fetcher.mockImplementation(async(_url:string,options:RequestInit)=>{const {command}=JSON.parse(String(options.body||'{}'));return {ok:false,status:400,json:async()=>({error:`The Linux workspace does not support ${command} yet`})};});
 const seen:string[]=[];const heard=(event:Event)=>seen.push((event as CustomEvent<{message:string}>).detail.message);
 window.addEventListener('canopy:workspace-host-outdated',heard);
 await expect(host.invoke('git_status',{repo:'/workspace'})).rejects.toThrow('This workspace is running an older Canopy host. Restart or update the workspace to use this Git action.');
 await expect(host.invoke('host_capabilities')).rejects.toThrow(/older Canopy host/);
 // A command no current host serves keeps the host's own answer.
 await expect(host.invoke('frobnicate')).rejects.toThrow('The Linux workspace does not support frobnicate yet');
 expect(seen).toEqual(['This workspace is running an older Canopy host. Restart or update the workspace to use this Git action.']);
 window.removeEventListener('canopy:workspace-host-outdated',heard);host.dispose();
});
it('never names a background probe as the feature that needs the update',async()=>{
 const {host,fetcher}=setup();
 fetcher.mockImplementation(async(_url:string,options:RequestInit)=>{const {command}=JSON.parse(String(options.body||'{}'));return {ok:false,status:400,json:async()=>({error:`The Linux workspace does not support ${command} yet`})};});
 const seen:unknown[]=[];const heard=(event:Event)=>seen.push((event as CustomEvent).detail);
 window.addEventListener('canopy:workspace-host-outdated',heard);
 await expect(host.invoke('git_sync_probe',{repo:'/workspace',fetch:false,base:null})).rejects.toThrow('This workspace is running an older Canopy host. Restart or update the workspace to use everything in this version of Canopy.');
 expect(seen).toEqual([expect.objectContaining({state:'required',command:null,revision:null,message:'This workspace is running an older Canopy host. Restart or update the workspace to use everything in this version of Canopy.'})]);
 window.removeEventListener('canopy:workspace-host-outdated',heard);host.dispose();
});
it('refuses features a cloud workspace does not offer without a round trip',async()=>{
 const {host,desktop,fetcher}=setup();
 await expect(host.invoke('fs_reveal',{path:'/workspace/a.ts'})).rejects.toThrow("Reveal in file manager isn't available in a cloud workspace.");
 expect(fetcher).not.toHaveBeenCalled();expect(desktop.invoke).not.toHaveBeenCalled();host.dispose();
});
it('checks the host protocol once after boot and reports a stale host',async()=>{
 vi.useFakeTimers();
 try{
  const desktop={kind:'native',invoke:vi.fn().mockResolvedValue({generation:1}),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
  const host=new NativeWorkspaceHost(connection,desktop);
  const fetcher=vi.fn().mockImplementation(async(url:string,options:RequestInit)=>{const {command}=JSON.parse(String(options.body||'{}'));
   if(command==='host_capabilities')return {ok:true,json:async()=>({result:{protocol:1,commands:[]}})};
   return {ok:true,json:async()=>url.endsWith('/sessions')?[]:{result:command==='pty_metadata_get'?{}:'remote-alice'}};});
  vi.stubGlobal('fetch',fetcher);
  const seen:unknown[]=[];const heard=(event:Event)=>seen.push((event as CustomEvent).detail);
  window.addEventListener('canopy:workspace-host-outdated',heard);
  await host.invoke('pty_renderer_register');
  expect(fetcher.mock.calls.some(([,o])=>String(o.body).includes('host_capabilities'))).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(seen).toEqual([expect.objectContaining({state:'required',command:null,revision:null,message:'This workspace is running an older Canopy host. Restart or update the workspace to use everything in this version of Canopy.'})]);
  window.removeEventListener('canopy:workspace-host-outdated',heard);host.dispose();
 }finally{vi.useRealTimers();}
});
it('streams a workspace command\'s channel output back from the host',async()=>{
 const {host,fetcher}=setup();
 let polls=0;
 fetcher.mockImplementation(async(_url:string,options:RequestInit)=>{const body=JSON.parse(String(options.body||'{}'));
  if(body.command==='lsp_start')return {ok:true,json:async()=>({result:3})};
  if(body.command==='channel_poll'){polls++;const id=body.args.ids[0];return {ok:true,json:async()=>({result:{[id]:polls===1?{messages:['{"id":1}'],closed:false}:{messages:['{"id":2}'],closed:true}}})};}
  return {ok:true,json:async()=>({result:null})};});
 const seen:unknown[]=[];const channel=host.channel<string>();channel.onmessage=m=>seen.push(m);
 const exits:unknown[]=[];await host.listen('lsp:exit',event=>exits.push(event.payload));
 expect(await host.invoke('lsp_start',{command:'tsserver',args:[],root:'/workspace',onMessage:channel})).toBe(3);
 const sent=fetcher.mock.calls.map(([,o])=>JSON.parse(String(o.body))).find(b=>b.command==='lsp_start');
 expect(sent.args.onMessage.__canopyChannel).toMatch(/^[0-9a-f-]{36}$/);
 await vi.waitFor(()=>expect(seen).toEqual(['{"id":1}','{"id":2}']));
 expect(polls).toBe(2);await vi.waitFor(()=>expect(exits).toEqual([3]));host.dispose();
});
it('turns the host\'s cleanup scan progress into cleanup:progress events',async()=>{
 const {host,fetcher}=setup();
 let polls=0;
 fetcher.mockImplementation(async(_url:string,options:RequestInit)=>{const body=JSON.parse(String(options.body||'{}'));
  if(body.command==='cleanup_scan')return {ok:true,json:async()=>({result:{workspaces:[],targets:[]}})};
  if(body.command==='channel_poll'){polls++;const id=body.args.ids[0];return {ok:true,json:async()=>({result:{[id]:{messages:[{workspace:'/workspace/a',done:1,total:1}],closed:true}}})};}
  return {ok:true,json:async()=>({result:null})};});
 const seen:unknown[]=[];await host.listen('cleanup:progress',event=>seen.push(event.payload));
 expect(await host.invoke('cleanup_scan',{roots:['/workspace/a'],busy:[],asleep:[]})).toEqual({workspaces:[],targets:[]});
 const sent=fetcher.mock.calls.map(([,o])=>JSON.parse(String(o.body))).find(b=>b.command==='cleanup_scan');
 expect(sent.args.onProgress.__canopyChannel).toMatch(/^[0-9a-f-]{36}$/);
 await vi.waitFor(()=>expect(seen).toEqual([{workspace:'/workspace/a',done:1,total:1}]));
 expect(polls).toBe(1);host.dispose();
});
it('attaches a workspace file to a note kept on this computer',async()=>{
 const {host,desktop,fetcher}=setup();
 const reads:Array<{offset:number}>=[];
 fetcher.mockImplementation(async(_url:string,options:RequestInit)=>{const body=JSON.parse(String(options.body||'{}'));
  if(body.command==='fs_read_range'){reads.push(body.args);return {ok:true,json:async()=>({result:{b64:body.args.offset===0?btoa('PNG'):'',size:3}})};}
  return {ok:true,json:async()=>({result:null})};});
 vi.mocked(desktop.invoke).mockResolvedValue({file:'attachments/01-shot.png'});
 await host.invoke('notes_attach_file',{projectId:'p',id:'n1',path:'/workspace/.canopy/spot/shot.png'});
 expect(reads).toEqual([{path:'/workspace/.canopy/spot/shot.png',offset:0,length:1048576}]);
 expect(desktop.invoke).toHaveBeenCalledWith('notes_add_attachment',{projectId:'p',id:'n1',kind:'image',title:'shot',data:btoa('PNG'),ext:'png'});
 host.dispose();
});
it('keeps relay, vault and device tools on this computer and says the workspace has no native browser',async()=>{
 const {host,desktop,fetcher}=setup();vi.mocked(desktop.invoke).mockResolvedValue({role:'off'});
 for(const command of ['relay_status','vault_list','android_devices','tunnel_status','linear_issues'])await host.invoke(command,{});
 expect(vi.mocked(desktop.invoke).mock.calls.map(([c])=>c)).toEqual(['relay_status','vault_list','android_devices','tunnel_status','linear_issues']);
 expect(await host.invoke('browser_supported')).toBe(false);
 expect(fetcher).not.toHaveBeenCalled();host.dispose();
});
it('lets a viewer read research and claims but refuses its writes before the gateway',async()=>{
 const desktop={kind:'native',invoke:vi.fn(),listen:vi.fn(),channel:vi.fn()} as unknown as Host;
 const viewer=new NativeWorkspaceHost({...connection,scope:'view'},desktop),fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>({items:[{id:'r1'}]})});vi.stubGlobal('fetch',fetcher);
 expect(await viewer.invoke('research_list',{projectId:'p'})).toEqual([{id:'r1'}]);
 expect(String(fetcher.mock.calls[0][0])).toContain('/harness/query');
 fetcher.mockClear();
 for(const command of ['research_set_status','context_release_claim','context_mesh_sever'])await expect(viewer.invoke(command,{})).rejects.toThrow('read-only');
 expect(fetcher).not.toHaveBeenCalled();viewer.dispose();
});
it('reports an older workspace service as an older host, once',async()=>{
 const {host,fetcher}=setup();
 fetcher.mockImplementation(async(url:string)=>String(url).endsWith('/harness/actions')?{ok:false,status:400,json:async()=>({error:'Invalid harness action'})}:{ok:false,status:400,json:async()=>({error:'no query read_file on store research'})});
 const seen:unknown[]=[];const heard=(event:Event)=>seen.push((event as CustomEvent).detail.command);window.addEventListener('canopy:workspace-host-outdated',heard);
 await expect(host.invoke('context_release_claim',{ownerKey:'k'})).rejects.toThrow(/older Canopy host/);
 await expect(host.invoke('research_read_file',{projectId:'p',id:'r',path:'a'})).rejects.toThrow('This workspace is running an older Canopy host. Restart or update the workspace to use research.');
 expect(seen).toEqual(['context_release_claim']);window.removeEventListener('canopy:workspace-host-outdated',heard);host.dispose();
});
