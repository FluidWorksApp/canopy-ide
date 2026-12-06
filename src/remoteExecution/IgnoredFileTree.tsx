import {useEffect,useRef,useState,type ReactNode} from 'react';
import type {MirrorCandidate} from '../ipc';
import {buildFileTree,formatSize,type FileFolder} from './fileTree';

// The git-ignored files a setup may carry, as folders rather than a wall of
// paths: a repository with a few hundred ignored files listed one per line was
// unreadable, and the one file that mattered (a local config) drowned in logs.
// Folders start closed and say how much is in them; ticking one ticks what is
// under it. Credentials get a tree of their own in the dialog, so a folder
// tick here cannot carry a secret along.

const baseName=(path:string)=>path.slice(path.lastIndexOf('/')+1);
/** Few enough files to show them all at once: no folder needs opening. */
const OPEN_ALL_UNDER=12;

function TriCheck({state,disabled,label,onChange}:{state:'on'|'off'|'some';disabled?:boolean;label:string;onChange:(on:boolean)=>void}){
 const ref=useRef<HTMLInputElement>(null);
 useEffect(()=>{if(ref.current)ref.current.indeterminate=state==='some';},[state]);
 return <input ref={ref} type="checkbox" aria-label={label} checked={state==='on'} disabled={disabled} onChange={e=>onChange(e.target.checked)}/>;
}

export function IgnoredFileTree({files,chosen,onSet,disabled=false,label='Ignored files'}:{files:MirrorCandidate[];chosen:readonly string[];onSet:(paths:string[],on:boolean)=>void;disabled?:boolean;label?:string}){
 const tree=buildFileTree(files);
 const picked=new Set(chosen);
 // A short list opens every folder (by every path prefix, which covers a
 // compacted folder, whose path is its deepest part); a long one starts closed.
 const [open,setOpen]=useState<Set<string>>(()=>new Set(files.length<=OPEN_ALL_UNDER?files.flatMap(f=>f.path.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))):[]));
 const isOpen=(f:FileFolder)=>open.has(f.path);
 const flip=(f:FileFolder)=>setOpen(old=>{const next=new Set(old);if(next.has(f.path))next.delete(f.path);else next.add(f.path);return next;});
 const stateOf=(f:FileFolder)=>{const n=f.all.filter(x=>picked.has(x.path)).length;return n===0?'off':n===f.all.length?'on':'some';};
 const ticked=tree.all.filter(f=>picked.has(f.path));
 const row=(depth:number)=>({style:{paddingLeft:`${depth*16}px`}});
 const renderFolder=(f:FileFolder,depth:number):ReactNode=>{
  const expanded=isOpen(f);
  return <li key={`d:${f.path}`} role="treeitem" aria-expanded={expanded} aria-selected={stateOf(f)==='on'}>
   <div className="mirror-tree-row" {...row(depth)}>
    <button type="button" className="mirror-tree-toggle" aria-label={`${expanded?'Close':'Open'} ${f.path}`} onClick={()=>flip(f)}>{expanded?'▾':'▸'}</button>
    <label>
     <TriCheck state={stateOf(f)} disabled={disabled} label={`${f.path}/`} onChange={on=>onSet(f.all.map(x=>x.path),on)}/>
     <span className="mirror-tree-name">{f.name}/</span>
    </label>
    <small>{f.all.length} file{f.all.length===1?'':'s'} · {formatSize(f.size)}</small>
   </div>
   {expanded&&<ul role="group">{renderChildren(f,depth+1)}</ul>}
  </li>;
 };
 const renderChildren=(f:FileFolder,depth:number):ReactNode[]=>[
  ...f.folders.map(sub=>renderFolder(sub,depth)),
  ...f.files.map(file=><li key={file.path} role="treeitem" aria-selected={picked.has(file.path)}>
   <div className="mirror-tree-row" {...row(depth)}>
    <span className="mirror-tree-toggle" aria-hidden/>
    <label>
     <input type="checkbox" aria-label={file.path} checked={picked.has(file.path)} disabled={disabled} onChange={e=>onSet([file.path],e.target.checked)}/>
     <span className="mirror-tree-name">{baseName(file.path)}</span>
    </label>
    <small>{formatSize(file.size)}</small>
   </div>
  </li>),
 ];
 if(!files.length)return null;
 return <div className="mirror-tree">
  <div className="mirror-tree-summary">
   <small>{ticked.length} of {tree.all.length} file{tree.all.length===1?'':'s'} ticked · {formatSize(ticked.reduce((n,f)=>n+f.size,0))}</small>
   <button type="button" disabled={disabled||ticked.length===tree.all.length} onClick={()=>onSet(tree.all.map(f=>f.path),true)}>All</button>
   <button type="button" disabled={disabled||!ticked.length} onClick={()=>onSet(tree.all.map(f=>f.path),false)}>None</button>
  </div>
  <ul role="tree" aria-label={label}>{renderChildren(tree,0)}</ul>
 </div>;
}
