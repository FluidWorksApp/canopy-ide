import {WORKSPACE_ROOT,CANOPY_CODE} from './paths.mjs';
import {readdir,readFile,readlink} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
const exec=promisify(execFile);
const agents=['claude','codex','amp','aider','agy','opencode','omp','cursor-agent','grok','kiro-cli'];
export function parseProcessStat(raw){
 const end=raw.lastIndexOf(')'),start=raw.indexOf('('),tail=raw.slice(end+2).trim().split(/\s+/);
 if(start<0||end<start||tail.length<22)throw Error('Invalid process record');
 return {pid:Number(raw.slice(0,start).trim()),name:raw.slice(start+1,end),parent:Number(tail[1]),group:Number(tail[2]),tty:Number(tail[4]),foreground:Number(tail[5]),ticks:Number(tail[11])+Number(tail[12]),started:Number(tail[19]),rss:Number(tail[21])};
}
export function processAgentHint(argv,exe,name){
 const direct=[argv[0],exe,name].filter(Boolean).map(value=>path.basename(value));
 for(const bin of agents)if(direct.includes(bin))return {bin,pkg:null,path:exe,interactive:true};
 const script=argv[1]??'';
 const packages=[['@anthropic-ai/claude-code','claude'],['@openai/codex','codex'],['@ampcode/cli','amp'],['opencode-ai','opencode'],['@oh-my-pi/pi-coding-agent','omp']];
 for(const [pkg,bin] of packages)if(script.includes('/node_modules/'+pkg+'/'))return {bin,pkg:'npm:'+pkg,path:script,interactive:true};
 if(path.basename(script)==='aider'||script.includes('/aider/'))return {bin:'aider',pkg:'py:aider',path:script,interactive:true};
 return null;
}
/** A terminal's processes the kernel may take first when memory runs out:
 *  all but its agent CLIs and their ancestors (the shell holding an agent dies
 *  with it). `procs` carry pid, parent and agent (an agent CLI). */
export function expendablePids(procs){
 const byPid=new Map(procs.map(proc=>[proc.pid,proc])),kept=new Set();
 for(const proc of procs){
  if(!proc.agent)continue;
  for(let at=proc,depth=0;at&&depth<64&&!kept.has(at.pid);depth++){kept.add(at.pid);at=byPid.get(at.parent);}
 }
 return procs.filter(proc=>!kept.has(proc.pid)).map(proc=>proc.pid);
}
export function bindSessionProcesses(sessions,processes,runnerPid,known=new Map()){
 const active=sessions.filter(session=>session.exitCode==null).sort((a,b)=>a.id-b.id);
 const roots=processes.filter(proc=>proc.parent===runnerPid&&proc.tty!==0).sort((a,b)=>a.started-b.started||a.pid-b.pid);
 const byPid=new Map(processes.map(proc=>[proc.pid,proc]));
 // Use runner PIDs or the per-spawn marker, never titles or creation order:
 // concurrent account preparation can reorder process launches.
 for(const session of active){const proc=byPid.get(session.pid);if(proc&&proc.parent===runnerPid&&proc.tty!==0)known.set(session.id,{pid:proc.pid,started:proc.started});}
 for(const session of active){
  if(known.has(session.id)||!session.requestId)continue;
  let proc=processes.find(proc=>proc.requestId===session.requestId);
  for(let depth=0;proc&&depth<64;depth++){
   if(proc.parent===runnerPid&&proc.tty!==0){known.set(session.id,{pid:proc.pid,started:proc.started});break;}
   proc=byPid.get(proc.parent);
  }
 }
 // A single legacy live PTY is unambiguous and can be recovered in place.
 if(active.length===1&&roots.length===1&&!known.has(active[0].id))known.set(active[0].id,{pid:roots[0].pid,started:roots[0].started});
 return new Map(active.flatMap(session=>{const identity=known.get(session.id),proc=identity&&byPid.get(identity.pid);return proc&&proc.started===identity.started?[[session.id,proc]]:[];}));
}
// Match LISTEN socket inodes to the owning session's process tree. Looking at
// every socket in the container would attribute another project's server to it.
export function listeningSockets(tables){
 const sockets=new Map();
 for(const table of tables)for(const line of table.split('\n')){
  const fields=line.trim().split(/\s+/);
  if(fields[3]!=='0A'||!/^\d+$/.test(fields[9]??''))continue;
  const portHex=fields[1]?.split(':').at(-1);
  if(!/^[0-9a-f]{4}$/i.test(portHex??''))continue;
  const port=parseInt(portHex,16);
  if(port>0)sockets.set(fields[9],port);
 }
 return sockets;
}
export async function processListeningPorts(pids,sockets,io={readdir,readlink}){
 const ports=new Set();
 await Promise.all([...new Set(pids)].map(async pid=>{
  const directory=`/proc/${pid}/fd`;
  const fds=await io.readdir(directory).catch(()=>[]);
  await Promise.all(fds.map(async fd=>{
   const target=await io.readlink(`${directory}/${fd}`).catch(()=>null);
   const inode=target?.match(/^socket:\[(\d+)\]$/)?.[1];
   const port=inode&&sockets.get(inode);
   if(port)ports.add(port);
  }));
 }));
 return [...ports].sort((a,b)=>a-b);
}
/** Parse `ps -axo pid=,ppid=,pgid=,rss=,pcpu=,tty=,comm=,args=` output on macOS. */
export function parseDarwinPs(raw){
 const processes=[];
 for(const line of String(raw??'').split('\n')){
  const m=line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([0-9.]+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/);
  if(!m)continue;
  const pid=Number(m[1]),parent=Number(m[2]),group=Number(m[3]),rssKb=Number(m[4]),cpu=Number(m[5]);
  const tty=m[6]==='??'||m[6]==='-'?0:m[6];
  const comm=m[7],argsStr=(m[8]??comm).trim();
  const argv=argsStr.split(/\s+/).slice(0,2);
  processes.push({pid,parent,group,tty,foreground:group,started:pid,rss:rssKb,cpu,name:path.basename(comm),exe:comm,argv});
 }
 return processes;
}
export function parseDarwinLsofPorts(raw){
 const byPid=new Map();let pid=null;
 for(const line of String(raw??'').split('\n')){
  if(line.startsWith('p'))pid=Number(line.slice(1));
  else if(line.startsWith('n')&&pid){
   const port=Number(line.match(/:(\d+)$/)?.[1]);
   if(port>0){let set=byPid.get(pid);if(!set){set=new Set();byPid.set(pid,set);}set.add(port);}
  }
 }
 return byPid;
}
async function readDarwinSessions(sessions,known){
 const {stdout}=await exec('ps',['-axo','pid=,ppid=,pgid=,rss=,pcpu=,tty=,comm=,args='],{maxBuffer:4*1024*1024});
 const processes=parseDarwinPs(stdout);
 const runnerProc=processes.find(p=>path.basename(p.argv[0]??'')==='node'&&['runner.mjs',CANOPY_CODE+'/runner.mjs'].includes(p.argv[1]));
 const runnerPid=runnerProc?.pid;
 const bindings=runnerPid?bindSessionProcesses(sessions,processes,runnerPid,known):new Map();
 const liveIds=new Set(sessions.filter(s=>s.exitCode==null).map(s=>s.id));
 for(const id of known.keys())if(!liveIds.has(id))known.delete(id);
 const byPid=new Map(processes.map(p=>[p.pid,p]));
 const belongs=(proc,root)=>{for(let depth=0;proc&&depth<64;depth++){if(proc.pid===root.pid)return true;proc=byPid.get(proc.parent);}return false;};
 const lsofOut=await exec('lsof',['-nP','-iTCP','-sTCP:LISTEN','-F','pn'],{maxBuffer:2*1024*1024}).then(r=>r.stdout).catch(()=> '');
 const portMap=parseDarwinLsofPorts(lsofOut);
 return sessions.filter(s=>s.exitCode==null).map(session=>{
  const root=bindings.get(session.id),owned=root?processes.filter(p=>belongs(p,root)):[];
  const procs=owned.map(p=>({pid:p.pid,parent:p.parent,name:p.name,cmd:path.basename(p.argv[0]??p.exe??p.name),cpu:Number.isFinite(p.cpu)?p.cpu:0,mem_bytes:Math.max(0,p.rss*1024),agent:!!processAgentHint(p.argv,p.exe,p.name)}));
  const hint=owned.map(p=>processAgentHint(p.argv,p.exe,p.name)).find(Boolean)??null;
  const ports=[...new Set(owned.flatMap(p=>[...(portMap.get(p.pid)??[])]))].sort((a,b)=>a-b);
  return {id:session.id,title:session.title,cwd:WORKSPACE_ROOT,total_cpu:procs.reduce((s,p)=>s+p.cpu,0),total_mem_bytes:procs.reduce((s,p)=>s+p.mem_bytes,0),procs,ports,agent_hint:hint,quiet_ms:null,since_input_ms:null,output_bytes:0};
 });
}
export function sessionProcessReader(){
 const known=new Map(),previous=new Map();let units;
 return async sessions=>{
  if(process.platform==='darwin')return readDarwinSessions(sessions,known);
  units??=Promise.all(['CLK_TCK','PAGESIZE'].map(name=>exec('getconf',[name]).then(result=>Number(result.stdout))));
  const [hz,pageSize]=await units;
  const needEnviron=sessions.some(session=>session.exitCode==null&&session.requestId&&!known.has(session.id));
  const processes=[];let runnerPid;
  for(const id of (await readdir('/proc')).filter(id=>/^\d+$/.test(id)).slice(0,4096)){
   try{const proc=parseProcessStat(await readFile('/proc/'+id+'/stat','utf8'));const argv=(await readFile('/proc/'+id+'/cmdline','utf8')).split('\0').slice(0,2);proc.argv=argv;proc.exe=await readlink('/proc/'+id+'/exe').catch(()=>null);
    if(path.basename(argv[0]??'')==='node'&&['runner.mjs',CANOPY_CODE+'/runner.mjs'].includes(argv[1]))runnerPid=proc.pid;
    if(needEnviron){const env=await readFile('/proc/'+id+'/environ','utf8').catch(()=> '');proc.requestId=env.split('\0').find(value=>value.startsWith('CANOPY_SESSION_REQUEST_ID='))?.slice('CANOPY_SESSION_REQUEST_ID='.length);}
    processes.push(proc);
   }catch{/* Processes may exit between reads. */}
  }
  const bindings=runnerPid?bindSessionProcesses(sessions,processes,runnerPid,known):new Map();
  const liveIds=new Set(sessions.filter(session=>session.exitCode==null).map(session=>session.id));
  for(const id of known.keys())if(!liveIds.has(id))known.delete(id);
  const byPid=new Map(processes.map(proc=>[proc.pid,proc])),now=performance.now();
  const belongs=(proc,root)=>{for(let depth=0;proc&&depth<64;depth++){if(proc.pid===root.pid)return true;proc=byPid.get(proc.parent);}return false;};
  const measured=new Map(processes.map(proc=>{
   const old=previous.get(proc.pid),cpu=old&&old.started===proc.started&&now>old.at?Math.max(0,(proc.ticks-old.ticks)/hz/((now-old.at)/1000)*100):0;
   return [proc.pid,{pid:proc.pid,parent:proc.parent,name:proc.name,cmd:path.basename(proc.argv[0]??proc.exe??proc.name),cpu,mem_bytes:Math.max(0,proc.rss*pageSize),agent:!!processAgentHint(proc.argv,proc.exe,proc.name)}];
  }));
  previous.clear();for(const proc of processes)previous.set(proc.pid,{started:proc.started,ticks:proc.ticks,at:now});
  const sockets=listeningSockets(await Promise.all(['/proc/net/tcp','/proc/net/tcp6'].map(file=>readFile(file,'utf8').catch(()=>''))));
  return Promise.all(sessions.filter(session=>session.exitCode==null).map(async session=>{
   const root=bindings.get(session.id),owned=root?processes.filter(proc=>belongs(proc,root)):[],procs=owned.map(proc=>measured.get(proc.pid));
   const foreground=root&&owned.filter(proc=>proc.tty===root.tty&&proc.group===root.foreground);
   const hint=foreground?.map(proc=>processAgentHint(proc.argv,proc.exe,proc.name)).find(Boolean)??null;
   return {id:session.id,title:session.title,cwd:WORKSPACE_ROOT,total_cpu:procs.reduce((sum,proc)=>sum+proc.cpu,0),total_mem_bytes:procs.reduce((sum,proc)=>sum+proc.mem_bytes,0),procs,ports:await processListeningPorts(owned.map(proc=>proc.pid),sockets),agent_hint:hint,quiet_ms:null,since_input_ms:null,output_bytes:0};
  }));
 };
}
