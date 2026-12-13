import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,writeFile,appendFile,rm} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {activityFromLines,conversationFromLines,sessionActivity,subagentConversation} from './session-activity.mjs';

const L=v=>JSON.stringify(v);

test('a background agent from launch to report, and the context it left',()=>{
 const a=activityFromLines([
  L({type:'assistant',timestamp:'2026-10-26T06:50:00.000Z',message:{model:'claude-opus-5-5',usage:{input_tokens:2,cache_creation_input_tokens:17634,cache_read_input_tokens:27210},content:[{type:'tool_use',id:'toolu_1',name:'Agent',input:{description:'Reliability research',subagent_type:'general-purpose'}}]}}),
  L({type:'user',timestamp:'2026-10-26T06:50:01.000Z',message:{content:[{type:'tool_result',tool_use_id:'toolu_1',content:[{type:'text',text:'Async agent launched successfully.'}]}]},toolUseResult:{status:'async_launched',agentId:'a3fa'}}),
  L({type:'queue-operation',timestamp:'2026-10-26T06:58:57.780Z',content:'<agent-message from="a3fa"> [Subagent hand-back] The report follows:\n    Review is the bottleneck.\n</agent-message>'}),
  L({type:'user',timestamp:'2026-10-26T06:58:58.000Z',message:{content:'<task-notification> <task-id>a3fa</task-id> <tool-use-id>toolu_1</tool-use-id> <status>completed</status> <result>This agent\'s report was delivered to you as a message.</result> <usage><subagent_tokens>74476</subagent_tokens><tool_uses>22</tool_uses><duration_ms>206624</duration_ms></usage> </task-notification>'}}),
 ]);
 assert.equal(a.subagents.length,1);
 assert.deepEqual({...a.subagents[0],started_ms:0,ended_ms:0},{id:'toolu_1',agent_id:'a3fa',description:'Reliability research',kind:'general-purpose',model:null,prompt:null,status:'done',background:true,started_ms:0,ended_ms:0,duration_ms:206624,tokens:74476,tool_uses:22,result:'Review is the bottleneck.'});
 assert.deepEqual(a.context,{model:'claude-opus-5-5',tokens:44846,at_ms:Date.parse('2026-10-26T06:50:00.000Z')});
});

test('foreground results, errors, running agents and compactions',()=>{
 const a=activityFromLines([
  L({type:'assistant',message:{content:[{type:'tool_use',id:'ok',name:'Task',input:{description:'Find the bug'}},{type:'tool_use',id:'err',name:'Task',input:{description:'Too many'}},{type:'tool_use',id:'run',name:'Agent',input:{description:'Going',run_in_background:true}},{type:'tool_use',id:'b',name:'Bash',input:{}}]}}),
  L({type:'user',message:{content:[{type:'tool_result',tool_use_id:'ok',content:'x'}]},toolUseResult:{status:'completed',content:[{type:'text',text:'Off by one.'}],totalDurationMs:60000,totalTokens:1200,totalToolUseCount:4}}),
  L({type:'user',message:{content:[{type:'tool_result',tool_use_id:'err',is_error:true,content:'Concurrent subagent limit reached.'}]},toolUseResult:'Error: Concurrent subagent limit reached.'}),
  L({type:'assistant',message:{model:'m',usage:{input_tokens:100000}}}),
  L({type:'system',subtype:'compact_boundary',compactMetadata:{trigger:'manual',preTokens:109269,postTokens:11379}}),
 ]);
 const by=id=>a.subagents.find(s=>s.id===id);
 assert.equal(a.subagents.length,3);
 assert.equal(by('ok').status,'done');assert.equal(by('ok').result,'Off by one.');assert.equal(by('ok').duration_ms,60000);
 assert.equal(by('err').status,'failed');assert.equal(by('run').status,'running');
 assert.equal(a.context.tokens,11379);assert.equal(a.compactions[0].trigger,'manual');
});

test('one notice that lists several lost agents ends each of them',()=>{
 const launch=(tu,agent,d)=>[
  L({type:'assistant',timestamp:'2026-11-01T10:00:00Z',message:{content:[{type:'tool_use',id:tu,name:'Agent',input:{description:d,run_in_background:true}}]}}),
  L({type:'user',timestamp:'2026-11-01T10:00:01Z',message:{content:[{type:'tool_result',tool_use_id:tu,content:'launched'}]},toolUseResult:{status:'async_launched',agentId:agent}}),
 ];
 const a=activityFromLines([
  ...launch('tu_a','ag_a','Build one'),...launch('tu_b','ag_b','Build two'),...launch('tu_c','ag_c','Still here'),
  L({type:'queue-operation',timestamp:'2026-11-01T11:00:00Z',content:'<task-notification>\n<task-id>ag_a</task-id>\n<task-id>ag_b</task-id>\n<task-id>ag_gone</task-id>\n<status>failed</status>\n<summary>3 background agents didn\'t finish before the previous session ended</summary>\n</task-notification>'}),
 ]);
 const by=id=>a.subagents.find(s=>s.id===id);
 assert.equal(by('tu_a').status,'failed');assert.equal(by('tu_b').status,'failed');
 assert.equal(by('tu_a').ended_ms,Date.parse('2026-11-01T11:00:00Z'));
 assert.match(by('tu_b').result,/didn't finish/);
 assert.equal(by('tu_c').status,'running');
});

test('found through the profile home, read incrementally, unknown CLIs answer nothing',async()=>{
 const home=await realpath(await mkdtemp(path.join(os.tmpdir(),'canopy-activity-')));
 try{
  const dir=home+'/.claude/projects/app';await mkdir(dir,{recursive:true});
  const file=dir+'/abc-123.jsonl';
  await writeFile(file,L({type:'user',sessionId:'abc-123',cwd:'/workspace/app',message:{content:'go'}})+'\n'+L({type:'assistant',sessionId:'abc-123',message:{content:[{type:'tool_use',id:'t1',name:'Task',input:{description:'one'}}]}})+'\n');
  let a=await sessionActivity(home,{sessionId:'abc-123',agent:'claude'});
  assert.equal(a.subagents[0].status,'running');
  await appendFile(file,L({type:'user',sessionId:'abc-123',message:{content:[{type:'tool_result',tool_use_id:'t1',content:'ok'}]},toolUseResult:{status:'completed'}})+'\n');
  a=await sessionActivity(home,{sessionId:'abc-123',agent:'claude'});
  assert.equal(a.subagents[0].status,'done');
  assert.equal(await sessionActivity(home,{sessionId:'abc-123',agent:'other'}),null);
  assert.equal(await sessionActivity(home,{sessionId:'../x',agent:'claude'}),null);
  // Subagent conversation transcript under <session_id>/subagents/agent-<agentId>.jsonl
  const subDir=path.join(home,'.claude','projects','p','abc-123','subagents');
  await mkdir(subDir,{recursive:true});
  await writeFile(path.join(subDir,'agent-sub99.jsonl'),[
   L({type:'user',timestamp:'2026-10-27T10:00:00Z',message:{content:'Build iPhone NFC support'}}),
   L({type:'attachment',timestamp:'2026-10-27T10:00:01Z'}),
   L({type:'assistant',timestamp:'2026-10-27T10:00:02Z',message:{model:'claude-sonnet-4-6',content:[
    {type:'text',text:'Checking NFC entitlements.'},
    {type:'tool_use',id:'tu1',name:'Read',input:{file_path:'ios/Info.plist'}},
   ]}}),
   L({type:'user',timestamp:'2026-10-27T10:00:03Z',message:{content:[{type:'tool_result',tool_use_id:'tu1',is_error:true,content:'Missing entitlement'}]}}),
  ].join('\n')+'\n');
  const conv=await subagentConversation(home,{sessionId:'abc-123',agent:'claude',agentId:'sub99'});
  assert.equal(conv.model,'claude-sonnet-4-6');
  assert.equal(conv.messages.length,3);
  assert.equal(conv.messages[0].role,'user');
  assert.equal(conv.messages[1].tools[0].name,'Read');
  assert.equal(conv.messages[1].tools[0].summary,'ios/Info.plist');
  assert.equal(conv.messages[2].role,'tool_error');
  assert.equal(await subagentConversation(home,{sessionId:'abc-123',agent:'claude',agentId:'../bad'}),null);
  const direct=conversationFromLines([L({type:'assistant',message:{content:'hi'}})]);
  assert.equal(direct.messages[0].text,'hi');
 }finally{await rm(home,{recursive:true,force:true});}
});
