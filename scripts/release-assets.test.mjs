import {execFileSync} from 'node:child_process';import test from 'node:test';import assert from 'node:assert/strict';
import {expectedRelease,requireDraft,requireAssets,releaseManifest,requireReleaseTag,releaseMetadataQuery,parseReleaseMetadata,draftCreateArgs,TERMINAL_ASSETS,terminalAssetNames,checkSha256File} from './release-assets.mjs';
const version='0.4.1';
const complete=()=>({draft:true,immutable:false,assets:expectedRelease(version).names.map(name=>({name,state:'uploaded',size:42,digest:'sha256:'+'a'.repeat(64)}))});
test('published or immutable targets are rejected before building or uploading',()=>{assert.doesNotThrow(()=>requireDraft(undefined));assert.throws(()=>requireDraft({...complete(),draft:false}),/published/);assert.throws(()=>requireDraft({...complete(),immutable:true}),/immutable/);});
test('a Mac-only release cannot be finalized',()=>{const r=complete();r.assets=r.assets.filter(a=>a.name.includes('aarch64')||a.name.includes('arm64'));assert.throws(()=>requireAssets(r,version),/Incomplete release assets/);});
test('missing, empty or unfinished signatures and missing digests fail closed',()=>{for(const change of [a=>a.pop(),a=>{a[1].size=0;},a=>{a[1].state='new';},a=>{delete a[1].digest;}]){const r=complete();change(r.assets);assert.throws(()=>requireAssets(r,version));}});
test('complete artifacts produce every platform, independent of matrix upload ordering',()=>{const {expected}=requireAssets(complete(),version);const signatures=new Map(Object.values(expected.payloads).map(n=>[n,'verified-signature']));const manifest=releaseManifest(version,'Core feature notes',expected.payloads,signatures);assert.deepEqual(Object.keys(manifest.platforms),Object.keys(expected.payloads));assert.ok(Object.values(manifest.platforms).every(p=>p.url.includes('/v0.4.1/')&&p.signature==='verified-signature'));signatures.delete('Canopy_x64.app.tar.gz');assert.throws(()=>releaseManifest(version,'',expected.payloads,signatures),/Missing verified signature/);});

test('rebuild tags retain the app version and use the real download tag',()=>{
 const {payloads}=expectedRelease('0.4.0'), signatures=new Map(Object.values(payloads).map(n=>[n,'verified-signature']));
 const manifest=releaseManifest('0.4.0','Core feature notes',payloads,signatures,undefined,'v0.4.0-rebuild.1');
 assert.equal(manifest.version,'0.4.0');assert.ok(Object.values(manifest.platforms).every(p=>p.url.includes('/v0.4.0-rebuild.1/')));
 for(const tag of ['v0.4.1','v0.4.0-rebuild.0','v0.4.0-rebuild.bad','v0.4.0/other'])assert.throws(()=>requireReleaseTag(tag,'0.4.0'),/disagree/);
});

test('large release history is filtered before the subprocess output buffer',()=>{
 const target={...complete(),id:42,tag_name:'v0.4.1',body:'release-notes'.repeat(4000)};
 const history=Array.from({length:100},(_,i)=>({...target,id:i,tag_name:`v0.3.${i}`}));history.push(target);
 const input=JSON.stringify(history);assert.ok(Buffer.byteLength(input)>1024*1024);
 assert.throws(()=>execFileSync('jq',['.'],{input,encoding:'utf8'}),{code:'ENOBUFS'});
 const selected=JSON.parse(execFileSync('jq',[releaseMetadataQuery('v0.4.1')],{input,encoding:'utf8'}));
 assert.equal(selected.id,42);assert.equal(selected.body,undefined);requireAssets(selected,version);
 assert.equal(JSON.parse(execFileSync('jq',[releaseMetadataQuery('v9.9.9')],{input,encoding:'utf8'})),null);
 assert.equal(JSON.parse(execFileSync('jq',[releaseMetadataQuery('v0.4.1" | .[]')],{input,encoding:'utf8'})),null);
});

test('a tag with no release yet is an eligible target, as gh prints it (nothing, not "null")',()=>{
 // jq prints null for a missing release; `gh api --jq` prints an empty line.
 // v0.4.3's first release run died on JSON.parse('') before any draft existed.
 for(const output of ['','\n','null\n'])assert.equal(parseReleaseMetadata(output),null);
 requireDraft(parseReleaseMetadata(''));
 assert.deepEqual(parseReleaseMetadata('{"id":1,"draft":true}\n'),{id:1,draft:true});
 assert.throws(()=>requireDraft(parseReleaseMetadata('{"id":1,"draft":false}')),/already published/);
});

test('preflight creates the single draft every build uploads into',()=>{
 // v0.4.3-rebuild.1: no draft existed, each build job created one, and two
 // raced into existence with half the assets each.
 assert.deepEqual(draftCreateArgs('v0.4.4','0.4.4','/r/docs/releases/0.4.4.md'),['release','create','v0.4.4','--repo','FluidWorksApp/canopy-ide','--draft','--verify-tag','--title','Canopy 0.4.4','--notes-file','/r/docs/releases/0.4.4.md']);
 assert.equal(draftCreateArgs('v0.4.4-rebuild.1','0.4.4','n.md')[2],'v0.4.4-rebuild.1');
 assert.throws(()=>draftCreateArgs('v0.4.5','0.4.4','n.md'),/disagree/);
});

test('the standalone terminal downloads and their checksums are required before finalize',()=>{
 const {expected}=requireAssets(complete(),version);
 assert.deepEqual(terminalAssetNames(),['Canopy-Terminal-macos-arm64.zip','Canopy-Terminal-macos-arm64.zip.sha256','Canopy-Terminal-linux-x86_64.tar.gz','Canopy-Terminal-linux-x86_64.tar.gz.sha256']);
 for(const n of terminalAssetNames()){
  assert.ok(expected.names.includes(n),n);
  const r=complete();r.assets=r.assets.filter(a=>a.name!==n);assert.throws(()=>requireAssets(r,version),new RegExp('Incomplete release assets: .*'+n.replaceAll('.','\\.')));
  const empty=complete();empty.assets.find(a=>a.name===n).size=0;assert.throws(()=>requireAssets(empty,version),/Incomplete release assets/);
  const nodigest=complete();delete nodigest.assets.find(a=>a.name===n).digest;assert.throws(()=>requireAssets(nodigest,version),/Missing asset digest/);
 }
 // They are downloads, not updater payloads: nothing about them reaches latest.json.
 assert.ok(!Object.values(expected.payloads).some(n=>n.startsWith('Canopy-Terminal')));
 const signatures=new Map(Object.values(expected.payloads).map(n=>[n,'s']));
 assert.ok(!JSON.stringify(releaseManifest(version,'',expected.payloads,signatures)).includes('Canopy-Terminal'));
 // Windows has no standalone terminal.
 assert.ok(!expected.names.some(n=>n.startsWith('Canopy-Terminal')&&/windows|\.exe/.test(n)));
});

test('a standalone checksum file must be sha256sum format and match the asset it names',()=>{
 const hex='b'.repeat(64),digest='sha256:'+hex,name=TERMINAL_ASSETS[0];
 assert.doesNotThrow(()=>checkSha256File(`${hex}  ${name}\n`,name,digest));
 assert.doesNotThrow(()=>checkSha256File(`${hex}  ${name}`,name,digest));
 assert.throws(()=>checkSha256File(`${'c'.repeat(64)}  ${name}\n`,name,digest),/does not match/);
 assert.throws(()=>checkSha256File(`${hex}  other.zip\n`,name,digest),/Malformed/);
 assert.throws(()=>checkSha256File(`${hex} ${name}\n`,name,digest),/Malformed/);
 assert.throws(()=>checkSha256File('',name,digest),/Malformed/);
 assert.throws(()=>checkSha256File(undefined,name,digest),/Malformed/);
});

test('the stable-name aliases of the installers stay required (preflight keeps rejecting published targets)',()=>{
 const {expected}=requireAssets(complete(),version);
 for(const n of ['Canopy-macos-arm64.dmg','Canopy-macos-intel.dmg','Canopy-linux-x86_64.AppImage','Canopy-windows-x86_64-setup.exe'])assert.ok(expected.names.includes(n),n);
 assert.throws(()=>requireDraft({...complete(),draft:false}),/published/);
 assert.throws(()=>requireAssets({...complete(),draft:false},version),/published/);
});

test('every remote host hook and its checksum are mandatory outside the updater manifest', async () => {
 const {hookAssetName}=await import('../packages/remote-host/hook-helper.mjs');
 for(const platform of ['linux','darwin']) for(const arch of ['x64','arm64']){
  const name=hookAssetName(platform,arch);
  assert.ok(!Object.values(expectedRelease(version).payloads).includes(name));
  for(const asset of [name,name+'.sha256']){
   const release=complete();
   release.assets=release.assets.filter(a=>a.name!==asset);
   assert.throws(()=>requireAssets(release,version),/Incomplete release assets/);
  }
 }
});

test('hook staging checks the target CPU before writing checksums', {skip:process.platform==='win32'}, async t=>{
 const {mkdtempSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {createHash}=await import('node:crypto');
 const dir=mkdtempSync(join(tmpdir(),'stage-hook-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const source=join(dir,'hook');
 const stage=target=>execFileSync('bash',['scripts/stage-hook.sh',target,source,dir],{
  env:{...process.env,PATH:dir+':'+process.env.PATH},stdio:'pipe'
 });
 // Match Xcode's syntax: every argument following -verify_arch is an architecture.
 writeFileSync(join(dir,'lipo'),'#!/bin/bash\n[[ "$*" == "canopy-hook-darwin-x64 -verify_arch x86_64" || "$*" == "canopy-hook-darwin-arm64 -verify_arch arm64" ]]\n',{mode:0o755});
 writeFileSync(join(dir,'codesign'),'#!/bin/bash\nexit 0\n',{mode:0o755});
 for(const [cpu,arch,machine] of [['x86_64','x64',62],['aarch64','arm64',183]]){
  const bytes=Buffer.alloc(64);
  bytes.set([0x7f,69,76,70,2,1]);
  bytes.writeUInt16LE(machine,18);
  writeFileSync(source,bytes);
  for(const [platform,triple] of [['linux','unknown-linux-gnu'],['darwin','apple-darwin']]){
   stage(cpu+'-'+triple);
   const name='canopy-hook-'+platform+'-'+arch;
   checkSha256File(readFileSync(join(dir,name+'.sha256'),'utf8'),name,'sha256:'+createHash('sha256').update(bytes).digest('hex'));
  }
  assert.throws(()=>stage((machine===62?'aarch64':'x86_64')+'-unknown-linux-gnu'),/Expected ELF64/);
 }
});
