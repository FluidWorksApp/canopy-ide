import {useEffect,useRef,useState} from 'react';
import {invoke as tauriInvoke} from '@tauri-apps/api/core';
import {invoke as hostInvoke} from '../host';
import {mirrorCandidates,type MirrorCandidate,type MirrorCandidateCategory} from '../ipc';
import {Button,Checkbox} from '../components/ui';
import {ensureProjectOnRemote,type MirrorProgress,type MirrorTarget} from './mirror';
import {MirrorProgressView} from './MirrorSetup';
import {agentFollowUp,leaveSetupFollowUp} from './setupFollowUp';
import {activeWorkspace} from './workspace';

const local=<T,>(command:string,args?:Record<string,unknown>)=>tauriInvoke<T>(command,args);
const remote=<T,>(command:string,args?:Record<string,unknown>)=>hostInvoke<T>(command,args);

const GROUPS:{category:MirrorCandidateCategory;title:string}[]=[{category:'secret',title:'Secrets'},{category:'config',title:'Config'},{category:'data',title:'Data'},{category:'other',title:'Other'}];
const size=(bytes:number)=>bytes<1024?`${bytes} B`:bytes<1048576?`${Math.round(bytes/1024)} KB`:`${(bytes/1048576).toFixed(1)} MB`;

/** Set up ONE project on the selected workspace, on demand. Lists the
 * git-ignored files on this Mac (names and sizes only) so the person picks
 * which to copy; credential-shaped ones start unchecked. Nothing is sent until
 * the button is pressed. */
export function ProjectSetupDialog({projectId,projectName,workspaceName,components,disabled=false,onComplete,remoteInvoke,target,root,autoStart=false}:{target?:()=>MirrorTarget|undefined;root?:string;projectId:string;projectName:string;workspaceName:string;components:{componentId:string;label:string}[];disabled?:boolean;onComplete?:(ok:boolean)=>void;
 /** Run workspace commands here instead of on the window's live host: a temporary connection to another workspace (temporaryWorkspace.ts). */
 remoteInvoke?:<T>(command:string,args?:Record<string,unknown>)=>Promise<T>;
 /** Start the setup as soon as the files are listed, with everything pre-selected: a launch that needs the project there should not wait for a click. */
 autoStart?:boolean}){
 const [files,setFiles]=useState<Record<string,MirrorCandidate[]>>({});
 const [chosen,setChosen]=useState<Record<string,string[]>>({});
 const [install,setInstall]=useState(true);
 const [progress,setProgress]=useState<MirrorProgress|null>(null);
 const [running,setRunning]=useState(false),[error,setError]=useState('');
 const [skipped,setSkipped]=useState<string[]>([]),[scanned,setScanned]=useState(false);
 const [handedOff,setHandedOff]=useState(false);
 const started=useRef(false);
 const abort=useRef<AbortController|null>(null);
 useEffect(()=>{
  let live=true;
  (async()=>{
   try{
    const found:Record<string,MirrorCandidate[]>={},picked:Record<string,string[]>={};
    const missing:string[]=[];let lastError='';
    for(const c of components){
     // One folder that no longer exists here must not block the rest.
     try{
      const result=await mirrorCandidates(projectId,c.componentId);
      found[c.componentId]=result.files;
      picked[c.componentId]=result.files.filter(f=>f.category!=='secret').map(f=>f.path);
     }catch(e){missing.push(c.label);lastError=String((e as {message?:string})?.message??e);}
    }
    // Every folder failing is an error worth showing; some failing is a note.
    if(live&&missing.length===components.length&&components.length>0)setError(lastError);
    if(live){setFiles(found);setChosen(picked);setSkipped(missing);setScanned(true);}
   }catch(e){if(live)setError(String((e as {message?:string})?.message??e));}
  })();
  return ()=>{live=false;};
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[projectId]);
 const toggle=(componentId:string,path:string,on:boolean)=>setChosen(old=>({...old,[componentId]:on?[...(old[componentId]??[]),path]:(old[componentId]??[]).filter(p=>p!==path)}));
 async function start(){
  const controller=new AbortController();abort.current=controller;
  setRunning(true);setError('');setProgress(null);setHandedOff(false);
  onComplete?.(false);
  try{
   const final=await ensureProjectOnRemote({local,remote:remoteInvoke??remote,...(target?{target}:{}),...(root?{root}:{}),signal:controller.signal},{projectId,componentIds:usable.map(c=>c.componentId),selectedFiles:chosen,install},setProgress);
   const clean=final.projects.length>0&&!final.projects.some(p=>p.state==='failed');
   // The code is there and only an install failed: not a dead end. The agent
   // launched next on that machine gets what is left as its first job.
   const left=clean?null:agentFollowUp(final);
   const machine=target?.()?.workspaceId??activeWorkspace()?.connection.workspaceId;
   if(machine)leaveSetupFollowUp(machine,projectId,left??[]);
   setHandedOff(!!left);
   onComplete?.(clean||!!left);
  }
  catch(e){setError(String((e as {message?:string})?.message??e));}
  finally{abort.current=null;setRunning(false);}
 }
 useEffect(()=>{
  if(autoStart&&scanned&&!started.current&&!disabled&&usable.length>0){started.current=true;void start();}
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[autoStart,scanned]);
 const usable=components.filter(c=>!skipped.includes(c.label));
 const failed=progress?.done&&progress.projects.some(p=>p.state==='failed');
 return <div className="mirror-setup" role="group" aria-label={`Set up ${projectName} on ${workspaceName}`}>
  <p className="workspace-description">Copy {projectName} to {workspaceName} with your branch and unpushed changes. Tick any ignored files it needs.</p>
  {skipped.length>0&&<small className="mirror-problem">Skipped, folder missing: {skipped.join(', ')}.</small>}
  {usable.map(c=>{
   const list=files[c.componentId]??[];
   return <section key={c.componentId} className="mirror-project">
    <strong>{c.label}</strong>
    {GROUPS.map(({category,title})=>{
     const group=list.filter(f=>f.category===category);
     if(!group.length)return null;
     return <fieldset key={category} disabled={running}>
      <legend>{title}</legend>
      {category==='secret'&&<small className="mirror-problem">Credentials. Copied only if ticked.</small>}
      {group.map(f=><Checkbox key={f.path} checked={(chosen[c.componentId]??[]).includes(f.path)} onChange={on=>toggle(c.componentId,f.path,on)} label={f.path} hint={size(f.size)}/>)}
     </fieldset>;
    })}
   </section>;
  })}
  <Checkbox checked={install} disabled={running} onChange={setInstall} label="Install dependencies in the workspace" hint="Runs the project’s package manager for new setups."/>
  <div className="account-sync-footer">
   {running
    ?<Button disabled={abort.current?.signal.aborted} onClick={()=>abort.current?.abort()}>Stop after this repository</Button>
    :<Button variant="accent" disabled={disabled} onClick={()=>void start()}>{`Set up on ${workspaceName}`}</Button>}
  </div>
  {progress&&<MirrorProgressView progress={progress}/>}
  {progress?.done&&!error&&<p className={`workspace-feedback${failed&&!handedOff?' error':''}`} role="status">{!failed?'✓ Done.':handedOff?'The project is there, but some dependencies did not install. The agent you start there fixes that first.':'Some work could not be set up. Fix what is listed and run it again.'}</p>}
  {error&&<p className="workspace-feedback error" role="alert">{error}</p>}
 </div>;
}
