import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {androidHostDevices,DISCOVERY_SCRIPT,isEmulatorAdbPort,loopbackAdbPort,parseAdbDevices,parseDiscoveryOutput,parseListeningPorts} from './android-host-devices.mjs';
import {adbHostQuery,parseAdbAnswer,readAndroidHostDevices} from './android-host-reader.mjs';

// A redroid machine as it really looks: adb's own server on 5037, redroid's
// adbd on 127.0.0.1:5555, canopy-host on 8787 (loopback and tailnet), sshd.
const ADB_DEVICES=`List of devices attached
127.0.0.1:5555         device product:redroid_arm64_only model:redroid12_arm64_only device:redroid_arm64_only transport_id:3

`;
const PROC_TCP=`  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 7AB17D64:2253 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41 1 0000000000000000 100 0 0 10 0
   1: 0100007F:13AD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 42 1 0000000000000000 100 0 0 10 0
   2: 0100007F:15B3 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 43 1 0000000000000000 100 0 0 10 0
   3: 0100007F:2253 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44 1 0000000000000000 100 0 0 10 0
   4: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 45 1 0000000000000000 100 0 0 10 0
   5: 0100007F:15B3 0100007F:C350 01 00000000:00000000 00:00000000 00000000     0        0 46 1 0000000000000000 20 4 30 10 -1
`;
const PROC_TCP6=`  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:192B 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 47 1 0000000000000000 100 0 0 10 0
`;

test('adb devices -l keeps serial, state and model',()=>{
 assert.deepEqual(parseAdbDevices(ADB_DEVICES),[{serial:'127.0.0.1:5555',state:'device',model:'redroid12_arm64_only'}]);
 assert.deepEqual(parseAdbDevices('* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\n\n'),[]);
});

test('only loopback and emulator serials are reachable through the tunnel',()=>{
 assert.equal(loopbackAdbPort('127.0.0.1:5555'),5555);
 assert.equal(loopbackAdbPort('localhost:6520'),6520);
 assert.equal(loopbackAdbPort('[::1]:5557'),5557);
 assert.equal(loopbackAdbPort('emulator-5554'),5555);
 assert.equal(loopbackAdbPort('58181FDCR000BC'),null);
 assert.equal(loopbackAdbPort('192.168.1.20:5555'),null);
 assert.equal(loopbackAdbPort('127.0.0.1:0'),null);
 assert.equal(isEmulatorAdbPort(5555),true);assert.equal(isEmulatorAdbPort(5554),false);assert.equal(isEmulatorAdbPort(5587),false);
});

test('listeners are read off /proc/net/tcp on loopback and any address only',()=>{
 const ports=parseListeningPorts(PROC_TCP+PROC_TCP6);
 assert.deepEqual([...ports].sort((a,b)=>a-b),[22,5037,5555,6443,8787]);
 // The tailnet listener alone would not count; 8787 is here for its loopback twin.
 assert.equal(parseListeningPorts(PROC_TCP.split('\n').filter(l=>!l.includes('0100007F:2253')).join('\n')).has(8787),false);
});

test('a redroid machine offers its adbd with the model adb reports',()=>{
 const listening=parseListeningPorts(PROC_TCP+PROC_TCP6);
 assert.deepEqual(androidHostDevices({adb:ADB_DEVICES,listening}),{adbServer:true,devices:[{port:5555,serial:'127.0.0.1:5555',state:'device',model:'redroid12_arm64_only'}]});
});

test('without adb, an emulator port that listens is still offered',()=>{
 const listening=new Set([22,5555,5557,5600]);
 assert.deepEqual(androidHostDevices({adb:null,listening}).devices.map(d=>d.port),[5555,5557]);
 assert.equal(androidHostDevices({adb:null,listening}).adbServer,false);
});

test('an adb entry whose port no longer listens is left out',()=>{
 const stale='List of devices attached\n127.0.0.1:5555\toffline\nemulator-5556\tdevice product:sdk model:sdk_gphone64 device:emu64a\n';
 assert.deepEqual(androidHostDevices({adb:stale,listening:new Set([5037,5557])}).devices,[{port:5557,serial:'emulator-5556',state:'device',model:'sdk_gphone64'}]);
});

test('an older host answers through the discovery script with the same result',()=>{
 const stdout=`--- tcp\n${PROC_TCP}${PROC_TCP6}--- adb\n${ADB_DEVICES}`;
 assert.deepEqual(parseDiscoveryOutput(stdout),androidHostDevices({adb:ADB_DEVICES,listening:parseListeningPorts(PROC_TCP+PROC_TCP6)}));
 assert.deepEqual(parseDiscoveryOutput('--- tcp\n').devices,[]);
 assert.match(DISCOVERY_SCRIPT,/13AD/);
});

test('the adb host protocol answer is framed by a hex length',()=>{
 assert.equal(parseAdbAnswer(Buffer.from('OKAY')),null);
 assert.equal(parseAdbAnswer(Buffer.from('OKAY000a127.0')),null);
 assert.deepEqual(parseAdbAnswer(Buffer.from('OKAY0005hello')),{body:'hello'});
 assert.match(String(parseAdbAnswer(Buffer.from('FAIL0004nope')).error),/nope/);
});

test('the adb server is asked over its socket, never by starting adb',async()=>{
 const body='127.0.0.1:5555         device product:redroid_arm64_only model:redroid12_arm64_only device:redroid_arm64_only transport_id:3\n';
 let asked='';
 const server=net.createServer(socket=>socket.on('data',data=>{asked+=data;socket.end('OKAY'+body.length.toString(16).padStart(4,'0')+body);}));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  assert.equal(await adbHostQuery('host:devices-l',{port:server.address().port}),body);
  assert.equal(asked,'000ehost:devices-l');
 }finally{server.close();}
});

test('reading the host skips adb when its server is not listening',async()=>{
 let queried=false;
 const read=async file=>file.endsWith('tcp6')?PROC_TCP6:PROC_TCP.split('\n').filter(l=>!l.includes(':13AD')).join('\n');
 const result=await readAndroidHostDevices({read,query:async()=>{queried=true;return '';}});
 assert.equal(queried,false);
 assert.deepEqual(result.devices,[{port:5555,serial:null,state:null,model:''}]);
 const withAdb=await readAndroidHostDevices({read:async file=>file.endsWith('tcp6')?PROC_TCP6:PROC_TCP,query:async()=>ADB_DEVICES.split('\n').slice(1).join('\n')});
 assert.equal(withAdb.devices[0].model,'redroid12_arm64_only');
});
