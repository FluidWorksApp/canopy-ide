import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteExecutionClient, remoteEndpoint } from "./client";
import { connectionKey, connectionStateOf, reportConnection } from "./connectionState";
afterEach(() => vi.unstubAllGlobals());
it("requires TLS off loopback and rejects credentials in endpoints", () => {
  expect(remoteEndpoint("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  expect(remoteEndpoint("https://vm.example")).toBe("https://vm.example");
  expect(() => remoteEndpoint("http://vm.example")).toThrow();
  expect(() => remoteEndpoint("https://user:secret@vm.example")).toThrow();
  expect(remoteEndpoint("http://box.tail1234.ts.net:8787")).toBe("http://box.tail1234.ts.net:8787");
  expect(() => remoteEndpoint("http://ts.net")).toThrow();
  expect(() => remoteEndpoint("http://box.ts.net.example")).toThrow();
});
it("keeps tokens out of stream URLs and sends a one-use ticket", async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ticket: "one-use" }) });
  vi.stubGlobal("fetch", fetcher);
  const client = new RemoteExecutionClient("https://vm.example", "private-token");
  expect(await client.streamUrl("alice", "/desktop/ws")).toBe("wss://vm.example/v1/stream?ticket=one-use");
  expect(fetcher.mock.calls[0][1].headers.authorization).toBe("Bearer private-token");
  expect(fetcher.mock.calls[0][0]).not.toContain("private-token");
});

it("native connection policy permits TLS hosts and forwarded loopback streams", () => {
  const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  for (const policy of [config.app.security.csp, config.app.security.devCsp]) {
    const connect = policy.split(";").find((part: string) => part.trim().startsWith("connect-src"));
    expect(connect).toContain("https:"); expect(connect).toContain("wss:");
    expect(connect).toContain("http://127.0.0.1:*"); expect(connect).toContain("ws://127.0.0.1:*");
    expect(connect).toContain("http://*.ts.net:*"); expect(connect).toContain("ws://*.ts.net:*");
    expect(connect).not.toMatch(/(?:^| )http:(?: |$)/);
  }
});
it("the main window keeps running while it is hidden", () => {
  // WebKit suspends a hidden web view by default. A suspended window stops its
  // heartbeat, so the watchdog reloads it and every remote terminal drops.
  const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  expect(config.app.windows[0].backgroundThrottling).toBe("disabled");
});
const busy=()=>new Response(JSON.stringify({error:'Workspace is busy. Try again shortly.'}),{status:429});
it('an action waits for a busy host instead of failing',async()=>{
 vi.useFakeTimers();
 try{
  const fetcher=vi.fn();for(let i=0;i<7;i++)fetcher.mockResolvedValueOnce(busy());fetcher.mockResolvedValueOnce(new Response(JSON.stringify({opened:true}),{status:200}));
  vi.stubGlobal('fetch',fetcher);const client=new RemoteExecutionClient('https://patient.example','token');
  const opened=client.workspace('alice','/open',{});await vi.advanceTimersByTimeAsync(20_000);
  await expect(opened).resolves.toEqual({opened:true});expect(fetcher).toHaveBeenCalledTimes(8);
 }finally{vi.useRealTimers();}
});
it('an action stops waiting after 30 seconds and a poll after one',async()=>{
 vi.useFakeTimers();
 try{
  const fetcher=vi.fn().mockImplementation(async()=>busy());vi.stubGlobal('fetch',fetcher);
  const client=new RemoteExecutionClient('https://impatient.example','token');
  const action=client.workspace('alice','/open',{}).catch(error=>error);await vi.advanceTimersByTimeAsync(40_000);
  expect(String(await action)).toContain('busy');const attempts=fetcher.mock.calls.length;expect(attempts).toBeGreaterThan(5);
  fetcher.mockClear();
  const poll=client.workspace('alice','/sessions').catch(error=>error);await vi.advanceTimersByTimeAsync(2000);
  expect(String(await poll)).toContain('busy');expect(fetcher).toHaveBeenCalledTimes(3);
 }finally{vi.useRealTimers();}
});
it('retries only admission rejection and never repeats an admitted mutation after failure',async()=>{
 const fetcher=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({error:'Too many pending operations'}),{status:429})).mockResolvedValueOnce(new Response(JSON.stringify({saved:true}),{status:200}));
 vi.stubGlobal('fetch',fetcher);const client=new RemoteExecutionClient('https://admission.example','token');
 await expect(client.workspace('alice','/files/write',{path:'/workspace/test',content:'test'})).resolves.toEqual({saved:true});expect(fetcher).toHaveBeenCalledTimes(2);
 fetcher.mockClear().mockResolvedValue(new Response(JSON.stringify({error:'backend unavailable'}),{status:500}));
 await expect(client.workspace('alice','/files/write',{path:'/workspace/test',content:'test'})).rejects.toThrow('backend unavailable');expect(fetcher).toHaveBeenCalledTimes(1);
});

it('does not flip connection state to reconnecting on 503 not-installed from BYOM canopy-host',async()=>{
 const endpoint='http://127.0.0.1:8787';
 const key=connectionKey(endpoint,'work-byom');
 reportConnection(key,'connected');
 const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({error:'unavailable',reason:'not-installed',message:'This host does not run the Canopy service'}),{status:503}));
 vi.stubGlobal('fetch',fetcher);
 const client=new RemoteExecutionClient(endpoint,'token');
 await expect(client.workspace('work-byom','/harness/query',{store:'mesh',action:'list'})).rejects.toThrow('unavailable');
 expect(connectionStateOf(key).phase).toBe('connected');
});
