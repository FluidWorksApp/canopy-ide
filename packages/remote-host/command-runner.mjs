// Shared command runner. Keep wire names compatible with older desktops.
import {spawn} from 'node:child_process';
import {raiseOomScore} from './oom-score.mjs';
import {randomUUID} from 'node:crypto';

const DEFAULT_TIMEOUT=5*60*1000, CEILING=20*60*1000;
const DEFAULT_KEEP=64*1024, MAX_KEEP=1024*1024;

/** Keeps the first or last `max` bytes while draining everything. */
export function capture(max,tail){
 let chunks=[],size=0,truncated=false;
 return {
  push(chunk){
   if(tail){chunks.push(chunk);size+=chunk.length;if(size>max*2){const all=Buffer.concat(chunks);chunks=[all.subarray(all.length-max)];size=max;truncated=true;}}
   else if(size<max){const take=chunk.subarray(0,max-size);chunks.push(take);size+=take.length;if(take.length<chunk.length)truncated=true;}
   else truncated=true;
  },
  done(){let all=Buffer.concat(chunks);if(tail&&all.length>max){all=all.subarray(all.length-max);truncated=true;}return {text:all.toString('utf8'),truncated};},
 };
}

/** How long a run's pipes may stay open after its leader has exited (or been
 *  killed). Something that left the process group (setsid, a daemon) can hold
 *  them for as long as it lives; the run is over when its leader is. The
 *  desktop twin waits the same. */
export const PIPE_GRACE_MS=5000;

let active=Promise.resolve();
/** Run one check. `scoped` confines cwd to the workspace.
 *
 *  Checks take turns in one slot. A command an agent runs on this machine
 *  through the machine channel (`lane: 'machine'`) does not: it is a shell, as
 *  ssh would give, and waiting behind a twenty-minute test suite (whose time
 *  is not counted against its own timeout) made a one-second `ls` outlast its
 *  caller's patience. */
export function runWorkspaceCommand(args,{scoped,env=process.env,home,graceMs=PIPE_GRACE_MS}){
 if(args?.lane==='machine')return runOne(args,{scoped,env,home,graceMs});
 const run=active.catch(()=>{}).then(()=>runOne(args,{scoped,env,home,graceMs}));
 active=run;
 return run;
}

async function runOne(args,{scoped,env,home,graceMs=PIPE_GRACE_MS}){
 const argv=args?.argv;
 if(!Array.isArray(argv)||!argv.length||argv.length>256||argv.some(a=>typeof a!=='string'||a.length>16384||a.includes('\0'))||!argv[0].trim())throw Error('Invalid check command');
 const cwd=await scoped(String(args.cwd??''));
 const keep=Math.min(MAX_KEEP,Math.max(1024,Number(args.keepBytes)||DEFAULT_KEEP));
 const timeout=Math.min(CEILING,Math.max(100,Number(args.timeoutMs)||DEFAULT_TIMEOUT));
 const tail=!args.head;
 // Same scrub as the desktop: CANOPY* would make the check look like an agent
 // session to the hooks. CI=1 keeps every runner we parse out of watch mode.
 // Prevent pnpm from rewriting dependencies during a command.
 const childEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!key.startsWith('CANOPY')));
 Object.assign(childEnv,{CI:'1',NO_COLOR:'1',FORCE_COLOR:'0',GIT_TERMINAL_PROMPT:'0',pnpm_config_verify_deps_before_run:'false',npm_config_verify_deps_before_run:'false'},home?{HOME:home}:{});
 for(const pair of Array.isArray(args.env)?args.env.slice(0,16):[]){
  const [key,value]=Array.isArray(pair)?pair:[];
  if(typeof key==='string'&&typeof value==='string'&&key&&!key.startsWith('CANOPY')&&!/[=\0]/.test(key))childEnv[key]=value;
 }
 const started=Date.now();
 return new Promise(resolve=>{
  let child;
  try{child=spawn(argv[0],argv.slice(1),{cwd,env:childEnv,stdio:['ignore','pipe','pipe'],detached:true});}
  catch(error){resolve(result({spawnError:`could not start \`${argv[0]}\`: ${error.message}`}));return;}
  // A check (tests, a typecheck) is the first thing to go when memory runs out,
  // never the host or an agent; what it starts inherits the score.
  if(child.pid)void raiseOomScore([child.pid]);
  const out=capture(keep,tail),err=capture(keep,tail);
  let timedOut=false,settled=false,exitCode=null,grace=null;
  const killGroup=()=>{try{process.kill(-child.pid,'SIGKILL');}catch{try{child.kill('SIGKILL');}catch{}}};
  const timer=setTimeout(()=>{timedOut=true;killGroup();},timeout);
  child.stdout.on('data',chunk=>out.push(chunk));
  child.stderr.on('data',chunk=>err.push(chunk));
  const finish=(code=exitCode)=>{
   if(settled)return;settled=true;clearTimeout(timer);clearTimeout(grace);
   const o=out.done(),e=err.done();
   resolve(result({code:timedOut?null:code,stdout:o.text,stderr:e.text,stdoutTruncated:o.truncated,stderrTruncated:e.truncated,timedOut,durationMs:Date.now()-started}));
  };
  child.once('error',error=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(grace);resolve(result({spawnError:`could not start \`${argv[0]}\`: ${error.message}`}));});
  // The run is over when its leader is. What is left in its group goes with
  // it; something that left the group (setsid, a daemon) and still holds the
  // pipes gets a few seconds to let go, then the pipes are let go of instead.
  // Waiting for them used to hold this run, and every check queued behind it,
  // for as long as that process lived.
  child.once('exit',(code)=>{
   exitCode=code;clearTimeout(timer);
   if(!timedOut&&child.pid)killGroup();
   grace=setTimeout(()=>{child.stdout?.destroy();child.stderr?.destroy();finish();},graceMs);
  });
  child.once('close',(code)=>finish(exitCode??code));
 });
}

function result(r){return {code:null,stdout:'',stderr:'',stdoutTruncated:false,stderrTruncated:false,timedOut:false,durationMs:0,spawnError:null,...r};}

// A check can run for up to CEILING (20 minutes), longer than the gateway
// holds a request open (nativeTimeoutMs). So the IDE starts it as a job and
// long-polls for the answer; receipt_run_check stays for short checks and
// older desktops.
const jobs=new Map();
const JOB_KEEP=10*60*1000, POLL_MAX=10_000;
function pruneJobs(now=Date.now()){for(const [id,job] of jobs)if(job.state!=='running'&&now-job.touched>JOB_KEEP)jobs.delete(id);}
export function commandStart(args,opts){
 pruneJobs();
 const id=randomUUID(),job={state:'running',result:null,error:null,touched:Date.now(),waiters:new Set()};
 jobs.set(id,job);
 const finish=()=>{job.touched=Date.now();for(const wake of job.waiters)wake();job.waiters.clear();};
 runWorkspaceCommand(args,opts).then(result=>{job.state='done';job.result=result;finish();},error=>{job.state='failed';job.error=String(error?.message??error);finish();});
 return {id};
}
/** The job's state, waiting up to `wait` ms (≤ 10 s) for it to finish. A
 *  finished job keeps its answer for ten minutes after it was last asked. */
export async function commandStatus(args){
 const job=jobs.get(String(args?.id??''));
 if(!job)throw Error('No such check (it finished long ago, or the workspace restarted)');
 job.touched=Date.now();
 const wait=Math.min(POLL_MAX,Math.max(0,Number(args?.wait)||0));
 if(job.state==='running'&&wait>0)await new Promise(resolve=>{const timer=setTimeout(()=>{job.waiters.delete(done);resolve();},wait);const done=()=>{clearTimeout(timer);resolve();};job.waiters.add(done);});
 return job.state==='running'?{state:'running'}:job.state==='done'?{state:'done',result:job.result}:{state:'failed',error:job.error};
}
