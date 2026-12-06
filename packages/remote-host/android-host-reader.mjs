// `android_host_devices`: android-host-devices.mjs's facts, read on this
// machine. The adb server is asked over its own socket protocol rather than by
// running `adb`, so asking never starts a server that was not running and
// works with no adb binary on PATH.
import net from 'node:net';
import {readFile} from 'node:fs/promises';
import {ADB_SERVER_PORT,androidHostDevices,parseListeningPorts} from './android-host-devices.mjs';

const ADB_TIMEOUT_MS=3000;

/** One adb host service request (`host:devices-l`): a 4-hex-digit length and
 *  the request; the server answers OKAY, a 4-hex-digit length and the body. */
export function adbHostQuery(service,{port=ADB_SERVER_PORT,connect=net.connect,timeoutMs=ADB_TIMEOUT_MS}={}){
 return new Promise((resolve,reject)=>{
  const socket=connect({host:'127.0.0.1',port});
  const chunks=[];let settled=false;
  const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);socket.destroy();error?reject(error):resolve(value);};
  const timer=setTimeout(()=>finish(Error('adb server did not answer')),timeoutMs);
  socket.on('connect',()=>socket.write(service.length.toString(16).padStart(4,'0')+service));
  socket.on('data',chunk=>{chunks.push(chunk);const answer=parseAdbAnswer(Buffer.concat(chunks));if(answer)finish(answer.error,answer.body);});
  socket.on('error',error=>finish(error));
  socket.on('close',()=>{const answer=parseAdbAnswer(Buffer.concat(chunks));finish(answer?.error??Error('adb server closed the connection'),answer?.body);});
 });
}

/** A complete answer, or null while more bytes are due. */
export function parseAdbAnswer(buffer){
 if(buffer.length<8)return null;
 const status=buffer.subarray(0,4).toString('latin1'),length=parseInt(buffer.subarray(4,8).toString('latin1'),16);
 if(!Number.isInteger(length))return {error:Error('adb server sent a malformed answer')};
 if(buffer.length<8+length)return null;
 const body=buffer.subarray(8,8+length).toString('utf8');
 return status==='OKAY'?{body}:{error:Error(body||'adb server refused the request')};
}

export async function readAndroidHostDevices({read=readFile,query=adbHostQuery}={}){
 const tables=await Promise.all(['/proc/net/tcp','/proc/net/tcp6'].map(file=>read(file,'utf8').catch(()=>'')));
 const text=tables.join('\n');
 const listening=text.trim()?parseListeningPorts(text):null;
 // Without /proc (not Linux) ask anyway: a refused connection costs nothing.
 const adb=!listening||listening.has(ADB_SERVER_PORT)?await query('host:devices-l').then(body=>'List of devices attached\n'+body,()=>null):null;
 return androidHostDevices({adb,listening});
}
