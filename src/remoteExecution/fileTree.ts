import type {MirrorCandidate} from '../ipc';

// The ignored-file picker's folders (IgnoredFileTree.tsx), built from the flat
// list the scan returns.

export interface FileFolder {
 /** The folder's name as shown; a chain of single folders reads as one (`a/b/c`). */
 name: string;
 /** Its path from the repository top, no trailing slash. */
 path: string;
 folders: FileFolder[];
 files: MirrorCandidate[];
 /** Every file at any depth under it. */
 all: MirrorCandidate[];
 size: number;
}

export function buildFileTree(files:MirrorCandidate[]):FileFolder{
 const root:FileFolder={name:'',path:'',folders:[],files:[],all:[],size:0};
 for(const file of files){
  const parts=file.path.split('/');
  let node=root;
  node.all.push(file);node.size+=file.size;
  for(const part of parts.slice(0,-1)){
   const path=node.path?`${node.path}/${part}`:part;
   let next=node.folders.find(f=>f.path===path);
   if(!next){next={name:part,path,folders:[],files:[],all:[],size:0};node.folders.push(next);}
   node=next;node.all.push(file);node.size+=file.size;
  }
  node.files.push(file);
 }
 const tidy=(node:FileFolder):FileFolder=>{
  // `.claude` holding only `settings` holding one file reads better as one row.
  while(node!==root&&!node.files.length&&node.folders.length===1){
   const only=node.folders[0];
   node={...only,name:`${node.name}/${only.name}`};
  }
  node.folders=node.folders.map(tidy).sort((a,b)=>a.name.localeCompare(b.name));
  node.files.sort((a,b)=>a.path.localeCompare(b.path));
  return node;
 };
 return tidy(root);
}

export const formatSize=(bytes:number)=>bytes<1024?`${bytes} B`:bytes<1048576?`${Math.round(bytes/1024)} KB`:`${(bytes/1048576).toFixed(1)} MB`;
