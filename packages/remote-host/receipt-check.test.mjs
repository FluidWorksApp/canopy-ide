import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {receiptRunCheck,receiptCheckStart,receiptCheckStatus,capture} from './receipt-check.mjs';

const dir=await realpath(await mkdtemp(path.join(tmpdir(),'receipt-'))); // git reports real paths (/private/var on macOS)
const scoped=async value=>{if(!value.startsWith(dir))throw Error('Path outside selected workspace');return value;};

test('a failing check returns its exit code and output, not an error',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','echo out; echo err >&2; exit 3']},{scoped});
 assert.equal(r.code,3);assert.equal(r.stdout.trim(),'out');assert.equal(r.stderr.trim(),'err');
 assert.equal(r.timedOut,false);assert.equal(r.spawnError,null);
});

test('a hung check is timed out, not failed, and its process group is killed',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','sleep 30 & wait'],timeoutMs:300},{scoped});
 assert.equal(r.timedOut,true);assert.equal(r.code,null);assert.ok(r.durationMs<10000);
});

test('the check env is scrubbed of CANOPY* and forced non-interactive',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','echo "$CANOPY_PTY|$CI"']},{scoped,env:{...process.env,CANOPY_PTY:'7'}});
 assert.equal(r.stdout.trim(),'|1');
});

test('a check never lets pnpm install into the linked node_modules',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','echo "$pnpm_config_verify_deps_before_run|$npm_config_verify_deps_before_run"']},{scoped});
 assert.equal(r.stdout.trim(),'false|false');
});

test('a missing program is a spawn error',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/definitely/not/here']},{scoped});
 assert.match(r.spawnError,/could not start/);assert.equal(r.code,null);
});

test('cwd outside the workspace and bad argv are refused',async()=>{
 await assert.rejects(receiptRunCheck({cwd:'/etc',argv:['true']},{scoped}),/outside/);
 await assert.rejects(receiptRunCheck({cwd:dir,argv:[]},{scoped}),/Invalid check command/);
 await assert.rejects(receiptRunCheck({cwd:dir,argv:[1]},{scoped}),/Invalid check command/);
});

test('capture keeps the tail by default and the head on request',()=>{
 const t=capture(4,true);t.push(Buffer.from('abcdef'));t.push(Buffer.from('ghij'));
 assert.deepEqual(t.done(),{text:'ghij',truncated:true});
 const h=capture(4,false);h.push(Buffer.from('abcdef'));h.push(Buffer.from('gh'));
 assert.deepEqual(h.done(),{text:'abcd',truncated:true});
});

test('a long check runs as a job the IDE long-polls',async()=>{
 const {id}=receiptCheckStart({cwd:dir,argv:['/bin/sh','-c','sleep 0.3; echo done']},{scoped});
 assert.deepEqual(await receiptCheckStatus({id}),{state:'running'});
 let status=await receiptCheckStatus({id,wait:5000});
 assert.equal(status.state,'done');assert.equal(status.result.code,0);assert.match(status.result.stdout,/done/);
 const bad=receiptCheckStart({cwd:dir,argv:[]},{scoped});
 status=await receiptCheckStatus({id:bad.id,wait:2000});
 assert.deepEqual(status,{state:'failed',error:'Invalid check command'});
 await assert.rejects(receiptCheckStatus({id:'nope'}),/No such check/);
});

test('isolate exports the working tree under the git dir, links dependencies, and release removes only the copy',async()=>{
 const {execFileSync}=await import('node:child_process');
 const {mkdir,readFile,writeFile,stat}=await import('node:fs/promises');
 const repo=path.join(dir,'repo');await mkdir(repo,{recursive:true});
 const git=(...a)=>execFileSync('git',['-C',repo,'-c','user.name=T','-c','user.email=t@t','-c','commit.gpgSign=false',...a]).toString().trim();
 git('init','-q');await writeFile(path.join(repo,'.gitignore'),'node_modules/\n');await writeFile(path.join(repo,'a.txt'),'committed\n');git('add','-A');git('commit','-q','-m','init');
 const head=git('rev-parse','HEAD');
 await writeFile(path.join(repo,'a.txt'),'edited\n');await writeFile(path.join(repo,'new.txt'),'untracked\n');
 await mkdir(path.join(repo,'node_modules/dep'),{recursive:true});await writeFile(path.join(repo,'node_modules/dep/index.js'),'x');
 const {receiptIsolate,receiptRelease}=await import('./receipt-check.mjs');
 const copy=await receiptIsolate({cwd:repo},{scoped});
 assert.ok(copy.dir.startsWith(path.join(repo,'.git','canopy-receipts')));
 assert.equal(await readFile(path.join(copy.dir,'a.txt'),'utf8'),'edited\n');
 assert.equal(await readFile(path.join(copy.dir,'new.txt'),'utf8'),'untracked\n');
 assert.deepEqual(copy.linked,['node_modules']);
 assert.equal(await readFile(path.join(copy.dir,'node_modules/dep/index.js'),'utf8'),'x');
 assert.doesNotMatch(git('status','--porcelain'),/canopy-receipts/);
 const atHead=await receiptIsolate({cwd:repo,rev:head},{scoped});
 assert.equal(await readFile(path.join(atHead.dir,'a.txt'),'utf8'),'committed\n');
 await assert.rejects(receiptIsolate({cwd:repo,rev:'--output=x'},{scoped}),/snapshot id/);
 await assert.rejects(receiptRelease({dir:repo},{scoped}),/not a receipt copy/);
 await receiptRelease({dir:copy.dir},{scoped});await receiptRelease({dir:atHead.dir},{scoped});
 await assert.rejects(stat(copy.dir));
 assert.equal(await readFile(path.join(repo,'node_modules/dep/index.js'),'utf8'),'x');
});

test('a check gets the env the isolated copy asks for, never a CANOPY key',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','echo "$CARGO_TARGET_DIR|$CANOPY_X"'],env:[['CARGO_TARGET_DIR','/t'],['CANOPY_X','1']]},{scoped});
 assert.equal(r.stdout.trim(),'/t|');
});

// Something that leaves the run's process group (setsid, a daemon) and keeps
// its pipes open. Node's `detached` is setsid, so this works on macOS too.
const ESCAPE=`${JSON.stringify(process.execPath)} -e "require('child_process').spawn('sleep',['30'],{detached:true,stdio:'inherit'}).unref()"`;

test('a run is over when its leader exits, even if something that left its group holds the pipes',async()=>{
 const t0=Date.now();
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c',`${ESCAPE}; echo started`],timeoutMs:20_000},{scoped,graceMs:300});
 assert.equal(r.code,0);assert.equal(r.timedOut,false);
 assert.equal(r.stdout.trim(),'started');
 assert.ok(Date.now()-t0<10_000,`took ${Date.now()-t0} ms`);
 // And the slot it held is free: the next check starts at once.
 const next=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','echo next']},{scoped,graceMs:300});
 assert.equal(next.stdout.trim(),'next');
 assert.ok(Date.now()-t0<10_000);
});

test('a timed-out run settles even when an escaped process holds its pipes',async()=>{
 const r=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c',`${ESCAPE}; sleep 30`],timeoutMs:300},{scoped,graceMs:300});
 assert.equal(r.timedOut,true);assert.equal(r.code,null);assert.ok(r.durationMs<10_000);
});

test('a machine-channel run does not wait behind a running check',async()=>{
 const check=receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','sleep 2; echo check']},{scoped});
 const t0=Date.now();
 const shell=await receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','echo shell'],lane:'machine'},{scoped});
 assert.equal(shell.stdout.trim(),'shell');
 assert.ok(Date.now()-t0<1500,`waited ${Date.now()-t0} ms behind the check`);
 assert.equal((await check).stdout.trim(),'check');
});

test('a machine-channel job is reported done while a check still holds the slot',async()=>{
 const check=receiptRunCheck({cwd:dir,argv:['/bin/sh','-c','sleep 2; echo check']},{scoped});
 const {id}=receiptCheckStart({cwd:dir,argv:['/bin/sh','-c','echo job'],lane:'machine'},{scoped});
 const status=await receiptCheckStatus({id,wait:1500});
 assert.equal(status.state,'done');assert.equal(status.result.stdout.trim(),'job');
 await check;
});
