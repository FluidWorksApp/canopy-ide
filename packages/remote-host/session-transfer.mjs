import {mkdir,open,copyFile,constants,lstat,realpath,link,unlink,stat,rename} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {WorkspaceProfiles} from './profiles.mjs';
import {sessionDigestReader} from './session-digests.mjs';

// Safety cap on transcript transfer size. Comparisons stream in 64 KiB chunks,
// so long-running sessions (>512 MiB) transfer in constant memory.
const MAX_CONVERSATION=4*1024*1024*1024;
const COMPARE_CHUNK=64*1024;

async function readExact(handle,buf,length,position){
 let offset=0;
 while(offset<length){
  const {bytesRead}=await handle.read(buf,offset,length-offset,position+offset);
  if(!bytesRead)throw Error('Unexpected end of conversation file');
  offset+=bytesRead;
 }
}

/** Stream-compare `copiedPath` against `existingPath` in 64 KiB chunks. */
export async function compareTranscripts(copiedPath,existingPath){
 const [copiedHandle,existingHandle]=await Promise.all([open(copiedPath,'r'),open(existingPath,'r')]);
 try{
  const [copiedStat,existingStat]=await Promise.all([copiedHandle.stat(),existingHandle.stat()]);
  if(copiedStat.size<existingStat.size)return 'divergent';
  const existingBuf=Buffer.allocUnsafe(COMPARE_CHUNK),copiedBuf=Buffer.allocUnsafe(COMPARE_CHUNK);
  let lastByte=null,pos=0;
  while(pos<existingStat.size){
   const want=Math.min(COMPARE_CHUNK,existingStat.size-pos);
   await Promise.all([
    readExact(existingHandle,existingBuf,want,pos),
    readExact(copiedHandle,copiedBuf,want,pos),
   ]);
   if(!existingBuf.subarray(0,want).equals(copiedBuf.subarray(0,want)))return 'divergent';
   lastByte=existingBuf[want-1];
   pos+=want;
  }
  if(copiedStat.size===existingStat.size)return 'equal';
  return lastByte===10?'extends':'divergent';
 }finally{
  await Promise.all([copiedHandle.close().catch(()=>{}),existingHandle.close().catch(()=>{})]);
 }
}

// Copies only the selected conversation, never auth/config files or a whole
// account home. The original remains available under its original account.
export async function prepareSession(home,{agent,sessionId,sourceProfile,targetProfile}){
 if(!['claude','codex'].includes(agent))throw Error('This agent does not support conversation transfer');
 const profiles=new WorkspaceProfiles(home);
 const source=await profiles.root(sourceProfile),target=await profiles.root(targetProfile);
 const rows=await sessionDigestReader(home,{includePaths:true,target:{agent,sessionId,profile:sourceProfile}})();
 const row=rows.find(r=>r.agent===agent&&r.session_id===sessionId&&r.profile===sourceProfile);
 if(!row?.resumable||!row.transcript_path)throw Error('Saved conversation not found in the source account');
 if(source===target)return {sessionId,profile:targetProfile,cwd:row.resume_cwd};
 const relative=path.relative(source,row.transcript_path);
 const store=agent==='claude'?'.claude/projects/':'.codex/sessions/';
 if(!relative.startsWith(store)||relative.split(path.sep).includes('..'))throw Error('Conversation is outside the account session store');
 const destination=path.join(target,relative);
 // Validate every parent, including preexisting paths, before writing.
 let current=target;
 for(const part of path.dirname(relative).split(path.sep)){
  current=path.join(current,part);await mkdir(current,{recursive:true,mode:0o700});
  if(await realpath(current)!==current)throw Error('Conversation directory must not be a symlink');
 }
 const before=await stat(row.transcript_path);
 if(before.size>MAX_CONVERSATION)throw Error('Conversation is too large to transfer safely');
 const staging=destination+'.'+randomUUID()+'.transfer';
 try{
  await copyFile(row.transcript_path,staging,constants.COPYFILE_EXCL);
  const after=await stat(row.transcript_path);
  if(before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs)
   throw Error('Conversation is still changing; stop the agent before switching accounts');
  // Publish atomically and exclusively: readers never see a partial transcript.
  try{await link(staging,destination);}
  catch(error){
   if(error.code!=='EEXIST')throw error;
   const info=await lstat(destination);
   if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_CONVERSATION)throw Error('Conversation destination is not a regular supported file');
   const relation=await compareTranscripts(staging,destination);
   if(relation!=='equal'){
    // A return to a previously used account should bring its older transcript
    // forward. Divergent branches are never overwritten.
    if(relation!=='extends')
     throw Error('This account already has a different version of this conversation; it was preserved');
    const latest=await lstat(destination);
    if(latest.ino!==info.ino||latest.size!==info.size||latest.mtimeMs!==info.mtimeMs)
     throw Error('Target conversation is still changing; it was preserved');
    await rename(staging,destination);
   }
  }
 }finally{await unlink(staging).catch(error=>{if(error.code!=='ENOENT')throw error;});}

 return {sessionId,profile:targetProfile,cwd:row.resume_cwd};
}
