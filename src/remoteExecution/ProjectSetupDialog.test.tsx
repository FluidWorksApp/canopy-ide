import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeEach,expect,it,vi} from 'vitest';

const tauri=vi.fn(),host=vi.fn();
vi.mock('@tauri-apps/api/core',()=>({invoke:(c:string,a?:unknown)=>tauri(c,a)}));
vi.mock('../host',()=>({invoke:(c:string,a?:unknown)=>host(c,a),invokeDesktop:(c:string,a?:unknown)=>tauri(c,a)}));
import {ProjectSetupDialog} from './ProjectSetupDialog';

const component={componentId:'c1',label:'web'};
const candidates=[
 {path:'.env',size:12,category:'secret'},
 {path:'config/local.json',size:30,category:'config'},
 {path:'data/dev.sqlite',size:2048,category:'data'},
 {path:'notes.txt',size:5,category:'other'},
];
beforeEach(()=>{
 tauri.mockReset();host.mockReset();
 tauri.mockImplementation(async(c:string)=>{
  if(c==='execution_mirror_candidates')return {relative:'',files:candidates};
  if(c==='execution_mirror_inspect')return [];
  if(c==='store_load')return 'null';
  return {};
 });
 host.mockImplementation(async()=>'{"projects":[],"openIds":[]}');
});

it('lists credentials apart and unticked, ticks settings and data, and leaves the rest for the person',async()=>{
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component]}/>);
 expect(await screen.findByLabelText(/config\/local\.json/)).toBeTruthy();
 expect((screen.getByLabelText(/^\.env/) as HTMLInputElement).checked).toBe(false);
 expect((screen.getByLabelText(/config\/local\.json/) as HTMLInputElement).checked).toBe(true);
 expect((screen.getByLabelText(/data\/dev\.sqlite/) as HTMLInputElement).checked).toBe(true);
 expect((screen.getByLabelText('notes.txt') as HTMLInputElement).checked).toBe(false);
 expect(screen.getByText('Credentials')).toBeTruthy();
 expect(screen.getByText(/Copied only if ticked/)).toBeTruthy();
 expect(screen.getByText(/2 of 3 files ticked/)).toBeTruthy();
 expect((screen.getByLabelText(/Install dependencies/) as HTMLInputElement).checked).toBe(true);
});

it('shows a long list as closed folders that a tick covers whole',async()=>{
 const many=[
  ...Array.from({length:20},(_,i)=>({path:`.astro/cache/f${i}.json`,size:100,category:'config'})),
  {path:'.claude/settings.local.json',size:3000,category:'config'},
  {path:'notes.txt',size:5,category:'other'},
 ];
 tauri.mockImplementation(async(c:string)=>c==='execution_mirror_candidates'?{relative:'',files:many}:c==='store_load'?'null':[]);
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component]}/>);
 // One row per folder, a chain of single folders as one, none of their files yet.
 const folder=await screen.findByLabelText('.astro/cache/');
 expect(screen.getByText('.astro/cache/')).toBeTruthy();
 expect(screen.getByText(/20 files · 2 KB/)).toBeTruthy();
 expect(screen.queryByLabelText('.astro/cache/f0.json')).toBeNull();
 expect((folder as HTMLInputElement).checked).toBe(true);
 fireEvent.click(folder);
 expect((folder as HTMLInputElement).checked).toBe(false);
 expect(screen.getByText(/1 of 22 files ticked/)).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Open .astro/cache'}));
 const one=screen.getByLabelText('.astro/cache/f0.json') as HTMLInputElement;
 expect(one.checked).toBe(false);
 fireEvent.click(one);
 expect((folder as HTMLInputElement).indeterminate).toBe(true);
});

it('sends nothing until the button is pressed, then sets up only the chosen files',async()=>{
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component]}/>);
 await screen.findByLabelText(/config\/local\.json/);
 expect(tauri.mock.calls.some(c=>c[0]==='execution_mirror_send')).toBe(false);
 fireEvent.click(screen.getByLabelText(/^\.env/));
 fireEvent.click(screen.getByLabelText('notes.txt'));
 fireEvent.click(screen.getByRole('button',{name:'Set up on Studio'}));
 // The project is not on this Mac per the mocked inspection, which the progress view reports.
 expect(await screen.findByText(/not on this Mac/)).toBeTruthy();
 await waitFor(()=>expect(tauri).toHaveBeenCalledWith('execution_mirror_inspect',undefined));
});

it('reports a failed setup through onComplete',async()=>{
 const done=vi.fn();
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component]} onComplete={done}/>);
 await screen.findByLabelText(/config\/local\.json/);
 fireEvent.click(screen.getByRole('button',{name:'Set up on Studio'}));
 await screen.findByText(/not on this Mac/);
 await waitFor(()=>expect(done).toHaveBeenLastCalledWith(false));
 expect(done).not.toHaveBeenCalledWith(true);
});

it('shows why candidates could not be read',async()=>{
 tauri.mockRejectedValue(new Error('This folder is not a Git repository'));
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component]}/>);
 expect((await screen.findByRole('alert')).textContent).toMatch(/not a Git repository/);
});

it('skips a folder that no longer exists here instead of failing the whole list',async()=>{
 tauri.mockImplementation(async(c:string,a?:unknown)=>{
  if(c==='execution_mirror_candidates'){
   if((a as {componentId?:string})?.componentId==='gone')throw new Error('Saved folder no longer exists on this device');
   return {relative:'',files:candidates};
  }
  if(c==='execution_mirror_inspect')return [];
  if(c==='store_load')return 'null';
  return {};
 });
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component,{componentId:'gone',label:'old'}]}/>);
 expect(await screen.findByLabelText(/config\/local\.json/)).toBeTruthy();
 expect(screen.getByText(/Skipped, folder missing: old/)).toBeTruthy();
 expect(screen.queryByText(/no longer exists on this device/)).toBeNull();
});

it('starts by itself when asked, without a click',async()=>{
 const onComplete=vi.fn();
 render(<ProjectSetupDialog projectId="p1" projectName="Shop" workspaceName="Studio" components={[component]} autoStart onComplete={onComplete}/>);
 await screen.findByLabelText(/config\/local\.json/);
 await waitFor(()=>expect(onComplete).toHaveBeenCalledWith(false));
});
