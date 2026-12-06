// Android devices this machine can hand to the desktop: the ones whose adbd
// listens on this machine's loopback, so the preview tunnel
// (port-forward.mjs, which only dials 127.0.0.1) can carry it to the computer
// showing the IDE, where `adb connect 127.0.0.1:<local port>` makes it an
// ordinary device of that computer's adb (src/devices/remoteAndroid.ts).
//
// Two sources, either enough on its own:
//  - this machine's adb server, when one is running: serials that are a
//    loopback address (redroid, `adb connect`ed containers) or an emulator
//    (`emulator-5554` is adbd on 5555);
//  - loopback listeners on the emulator adbd ports (5555, 5557 … 5585), for a
//    machine with no adb at all.
// A USB device or one adb reached over the network is not on loopback; they
// need `adb tcpip` (or a loopback forward) first and are left out.
//
// Pure: the desktop parses an older host's raw output with these same
// functions (DISCOVERY_SCRIPT), so nothing here may import Node.

export const ADB_SERVER_PORT=5037;
/** The adbd ports Android emulators take, and the range adb itself scans. */
export const isEmulatorAdbPort=port=>Number.isInteger(port)&&port>=5555&&port<=5585&&port%2===1;

/** `adb devices -l`: serial, state and the model it reports. */
export function parseAdbDevices(text){
 const out=[];
 for(const raw of String(text??'').split(/\r?\n/)){
  const line=raw.trim();
  if(!line||line.startsWith('List of devices')||line.startsWith('*'))continue;
  const [serial,state,...rest]=line.split(/\s+/);
  if(!serial||!state)continue;
  const model=rest.find(part=>part.startsWith('model:'))?.slice(6)??'';
  out.push({serial,state,model});
 }
 return out;
}

/** The loopback port a serial's adbd listens on, or null when it is not on
 *  this machine's loopback (USB, another host on the network). */
export function loopbackAdbPort(serial){
 const tcp=/^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(String(serial));
 if(tcp){const port=Number(tcp[1]);return port>0&&port<65536?port:null;}
 const emulator=/^emulator-(\d{1,5})$/.exec(String(serial));
 if(emulator){const port=Number(emulator[1])+1;return port>0&&port<65536?port:null;}
 return null;
}

// /proc/net/tcp{,6} hold addresses as hex in host (little-endian) byte order.
const LOOPBACK_OR_ANY=new Set([
 '0100007F','00000000',
 '00000000000000000000000001000000','00000000000000000000000000000000',
 '0000000000000000FFFF00000100007F',
]);

/** Ports listening on loopback (or every address) in /proc/net/tcp and tcp6. */
export function parseListeningPorts(text){
 const ports=new Set();
 for(const line of String(text??'').split(/\r?\n/)){
  const fields=line.trim().split(/\s+/);
  // sl local_address rem_address st …; 0A is LISTEN.
  if(fields.length<4||fields[3]!=='0A')continue;
  const [address,hexPort]=fields[1].split(':');
  if(!LOOPBACK_OR_ANY.has(address?.toUpperCase()))continue;
  const port=parseInt(hexPort,16);
  if(port>0&&port<65536)ports.add(port);
 }
 return ports;
}

/** What this machine offers: one entry per adbd port. `serial`, `state` and
 *  `model` come from this machine's adb when it knows the device; a bare
 *  listener has none of them. `listening` is null when it could not be read. */
export function androidHostDevices({adb=null,listening=null}={}){
 const byPort=new Map();
 for(const device of adb?parseAdbDevices(adb):[]){
  const port=loopbackAdbPort(device.serial);
  if(port===null||byPort.has(port))continue;
  // An entry adb keeps for a container that has since gone away.
  if(listening&&!listening.has(port))continue;
  byPort.set(port,{port,serial:device.serial,state:device.state,model:device.model});
 }
 for(const port of listening??[])if(isEmulatorAdbPort(port)&&!byPort.has(port))byPort.set(port,{port,serial:null,state:null,model:''});
 return {adbServer:!!adb||!!listening?.has(ADB_SERVER_PORT),devices:[...byPort.values()].sort((a,b)=>a.port-b.port)};
}

/** For a host that predates `android_host_devices`: the same facts as plain
 *  output, run through its generic command runner. `adb devices` is only asked
 *  of a server already listening, since asking would otherwise start one. */
export const DISCOVERY_SCRIPT=[
 "echo '--- tcp'",
 // Listeners only: a busy machine's connection table is long.
 "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4==\"0A\"'",
 "if grep -Eq ':13AD [0:]+ 0A' /proc/net/tcp /proc/net/tcp6 2>/dev/null && command -v adb >/dev/null 2>&1; then echo '--- adb'; timeout 5 adb devices -l 2>/dev/null; fi",
 'exit 0',
].join('\n');

/** DISCOVERY_SCRIPT's output, as `android_host_devices` would answer. */
export function parseDiscoveryOutput(stdout){
 const sections={};let current=null;
 for(const line of String(stdout??'').split(/\r?\n/)){
  const marker=/^--- (tcp|adb)$/.exec(line.trim());
  if(marker){current=marker[1];sections[current]='';continue;}
  if(current)sections[current]+=line+'\n';
 }
 const listening=sections.tcp!==undefined&&sections.tcp.trim()?parseListeningPorts(sections.tcp):null;
 return androidHostDevices({adb:sections.adb??null,listening});
}
