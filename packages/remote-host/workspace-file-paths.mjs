import {WORKSPACE_ROOT} from './paths.mjs';
import path from 'node:path';
import {realpath} from 'node:fs/promises';

// File-editor access can include private runtime scratch; project execution,
// repository operations and configured component roots remain workspace-only.
export async function resolveWorkspacePath(value,{workspace=WORKSPACE_ROOT,scratch,create=false}={}){
 if(typeof value!=='string'||value.includes('\0'))throw Error('Invalid workspace path');
 const roots=[workspace,...(scratch?[scratch]:[])];
 const inside=target=>roots.some(root=>target===root||target.startsWith(root+'/'));
 const candidate=path.resolve(workspace,value);
 // The requested path, never what a symlink resolved to: says which one without revealing the machine.
 if(!inside(candidate))throw Error(`Path outside selected workspace: ${value}`);
 let resolved;
 try{resolved=await realpath(candidate);}catch(error){if(!create||error.code!=='ENOENT')throw error;resolved=path.join(await realpath(path.dirname(candidate)),path.basename(candidate));}
 if(!inside(resolved))throw Error(`Symlink outside selected workspace: ${value}`);
 return resolved;
}
