import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {useEscapeLayer} from '../useEscape';
import {copyReadableLink} from '../readableLinks';

export type WorkspaceMenuRow={id:string;name:string;kind:'local'|'saved'|'managed';detail:string;tone:'running'|'attention'|'quiet'|'danger';active:boolean;color?:string;disabled?:string};

/** The header switcher: one row per workspace, one click to switch. Anything
 * that needs more than a click (resume progress, sign-in, errors) surfaces in
 * its own popup rather than in this menu. */
/** `linkWorkspaceId`: the active account workspace, offered as one-click
 *  "Copy workspace link" (readableLinks.ts). */
export function WorkspaceMenu({anchor,rows,busyId,error,savedError,savedLoading,onRetrySaved,onPick,allActive,onAllWorkspaces,onManage,onNew,onClose,linkWorkspaceId}:{anchor:HTMLElement|null;rows:WorkspaceMenuRow[];busyId:string|null;error:string;savedError?:string;savedLoading?:boolean;onRetrySaved?:()=>void;onPick:(row:WorkspaceMenuRow)=>void;allActive:boolean;onAllWorkspaces:()=>void;onManage:()=>void;onNew:()=>void;onClose:()=>void;linkWorkspaceId?:string}){
 const [linkState,setLinkState]=useState<{text:string;error:boolean}|null>(null);
 const copyLink=()=>{if(!linkWorkspaceId)return;setLinkState({text:'Copying…',error:false});void copyReadableLink({kind:'workspace',workspaceId:linkWorkspaceId}).then(url=>setLinkState({text:`Copied ${url.replace(/^https:\/\//,'')}`,error:false})).catch((e:unknown)=>setLinkState({text:e instanceof Error?e.message:String(e),error:true}));};
 const menu=useRef<HTMLDivElement>(null);
 // Escape closes the menu (via the overlay stack, so never the terminal too)
 // and hands focus back to the header button that opened it.
 useEscapeLayer(true,{onEscape:()=>{onClose();anchor?.focus();}});
 const [position,setPosition]=useState<{top:number;right:number}|null>(null);
 useLayoutEffect(()=>{if(!anchor)return;const place=()=>{const rect=anchor.getBoundingClientRect();setPosition({top:rect.bottom+6,right:Math.max(8,window.innerWidth-rect.right)});};place();window.addEventListener('resize',place);return()=>window.removeEventListener('resize',place);},[anchor]);
 useEffect(()=>{const items=menu.current?.querySelectorAll<HTMLElement>('[role^=menuitem]:not([aria-disabled=true])');(menu.current?.querySelector<HTMLElement>('[aria-checked=true]')??items?.[0])?.focus();},[]);
 useEffect(()=>{
  const down=(event:MouseEvent)=>{const target=event.target as Node;if(!menu.current?.contains(target)&&!anchor?.contains(target))onClose();};
  document.addEventListener('mousedown',down);return()=>document.removeEventListener('mousedown',down);
 },[anchor,onClose]);
 function keys(event:React.KeyboardEvent){
  if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
  const items=[...(menu.current?.querySelectorAll<HTMLElement>('[role^=menuitem]:not([aria-disabled=true])')??[])];if(!items.length)return;
  const index=items.indexOf(document.activeElement as HTMLElement);
  const next=event.key==='Home'?0:event.key==='End'?items.length-1:event.key==='ArrowDown'?(index+1)%items.length:(index-1+items.length)%items.length;
  event.preventDefault();items[next].focus();
 }
 return createPortal(<div ref={menu} className="workspace-menu" role="menu" aria-label="Switch workspace" style={position?{top:position.top,right:position.right}:{visibility:'hidden'}} onKeyDown={keys}>
  <div className="workspace-menu-heading">Workspaces</div>
  <button type="button" role="menuitemradio" aria-checked={allActive} className={`workspace-menu-row${allActive?' is-active':''}`} onClick={onAllWorkspaces}>
   <span className="workspace-menu-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg></span>
   <span className="workspace-menu-text"><span className="workspace-menu-name">All workspaces</span><span className="workspace-menu-detail">Every machine</span></span>
   <span className="workspace-menu-check" aria-hidden="true">{allActive?'✓':''}</span>
  </button>
  {rows.map(row=>{const busy=busyId===row.id;return <button type="button" role="menuitemradio" aria-checked={row.active} aria-disabled={!!row.disabled||!!busyId} key={row.id} title={row.disabled} className={`workspace-menu-row${row.active?' is-active':''}`} onClick={()=>{if(!row.disabled&&!busyId)onPick(row);}}>
   <span className={`workspace-menu-icon ${row.kind}`} aria-hidden="true">{row.kind==='local'?<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5"/></svg>:<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="2" y="2.5" width="12" height="4.5" rx="1.2"/><rect x="2" y="9" width="12" height="4.5" rx="1.2"/><path d="M4.5 4.75h.01M4.5 11.25h.01"/></svg>}</span>
   <span className="workspace-menu-text"><span className="workspace-menu-name">{row.color&&<span className="workspace-color-dot" style={{background:row.color}} aria-hidden="true"/>}{row.name}</span><span className={`workspace-menu-detail ${row.tone}`}>{busy?'Switching…':row.disabled??row.detail}</span></span>
   <span className="workspace-menu-check" aria-hidden="true">{row.active?'✓':''}</span>
  </button>;})}
  {savedError&&<div className="workspace-menu-error workspace-menu-retry" role="alert"><span>{savedError}</span>{onRetrySaved&&<button type="button" className="workspace-menu-retry-btn" disabled={savedLoading} onClick={onRetrySaved}>{savedLoading?'Retrying…':'Retry'}</button>}</div>}
  {error&&<p className="workspace-menu-error" role="alert">{error}</p>}
  {linkWorkspaceId&&<button type="button" role="menuitem" className="workspace-menu-action" onClick={copyLink}><span aria-hidden="true">⧉</span>Copy workspace link</button>}
  {linkState&&<p className={linkState.error?'workspace-menu-error':'workspace-menu-note'} role={linkState.error?'alert':'status'}>{linkState.text}</p>}
  <div className="workspace-menu-sep" role="separator"/>
  <button type="button" role="menuitem" className="workspace-menu-action" onClick={onNew}><span aria-hidden="true">+</span>New workspace…</button>
  <button type="button" role="menuitem" className="workspace-menu-action" onClick={onManage}><span aria-hidden="true">⚙</span>Manage workspaces…</button>
 </div>,document.body);
}
