import {requestQueue,requestPriority} from './requestQueue';
import {connectionKey,reportConnection} from './connectionState';
import {nativeTimeoutMs} from '../../packages/remote-host/native-commands.mjs';
// How long a request waits for the host to admit it. An action someone asked for
// waits; a poll retries on its next tick, and late keystrokes are worse than none.
const ACTION_ADMISSION_WAIT_MS=30_000;
const QUICK_ADMISSION_WAIT_MS=1000;
export interface RemoteWorkspace {
  id: string;
  name: string;
  /** Where its files are, when the host says (canopy-host does). */
  root?: string;
  accounts: string[];
  memoryMiB: number;
  memoryMaxMiB?: number;
  cpus: number;
  cpusMax?: number;
}
export interface RemoteSession {
  id: number;
  pid?: number;
  title: string;
  cols: number;
  rows: number;
  exitCode: number | null;
  accountId: string | null;
  kind?: "terminal" | "build";
}
export function remoteEndpoint(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Enter a host URL without credentials or a path");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // Tailscale already encrypts tailnet traffic; private RFC1918 LAN routes are
  // accepted for local-network canopy-host machines.
  const tailnet =
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/i.test(url.hostname) ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  const privateLan = /^(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || tailnet || privateLan))) {
    throw new Error("Remote hosts require HTTPS, except over SSH (127.0.0.1), LAN, or Tailscale (*.ts.net)");
  }
  return url.origin;
}

/** Remote operations have no native fallback. Tokens live only in this client,
 * never in persisted settings, URLs, terminal environments or command args. */
export class RemoteExecutionClient {
  readonly endpoint: string;
  private readonly token: string;
  private readonly resolveToken?: () => Promise<string>;
  constructor(endpoint: string, token: string, resolveToken?: () => Promise<string>) { this.endpoint = remoteEndpoint(endpoint); this.token = token; this.resolveToken = resolveToken; }
  async request<T>(route: string, args?: unknown, priority=requestPriority(route,args)): Promise<T> {
    return requestQueue(this.endpoint).run(priority,()=>this.performRequest<T>(route,args,priority===1||priority===-1?ACTION_ADMISSION_WAIT_MS:QUICK_ADMISSION_WAIT_MS));
  }
  private async performRequest<T>(route: string, args: unknown, patienceMs: number, waitedMs=0): Promise<T> {
    const id=route.match(/^\/workspaces\/([a-z][a-z0-9-]*)(?:\/|$)/)?.[1];
    const key=id?connectionKey(this.endpoint,id):null;
    let response:Response,token:string;
    // A credential that cannot be issued is not a lost connection: say so
    // instead of showing a reconnect that never reaches the network.
    try { token = this.resolveToken ? await this.resolveToken() : this.token; }
    catch(error) { if(key)reportConnection(key,/disconnected|sign.?in|unauthori[sz]ed|forbidden|credential|access|\b40[13]\b/i.test(String(error))?'authentication-error':'reconnecting');throw error; }
    try {
      response = await fetch(`${this.endpoint}/v1${route}`, {
      method: args === undefined ? "GET" : "POST", redirect:"error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: args === undefined ? undefined : JSON.stringify(args), signal: AbortSignal.timeout(route.endsWith("/native") ? Math.max(30_000, nativeTimeoutMs((args as {command?:string})?.command) + 15_000) : 30_000),
    });
    } catch(error) { if(key)reportConnection(key,'reconnecting');throw error; }
    if(response.status===429&&waitedMs<patienceMs){
      // A rejected request was never admitted: retrying it cannot repeat a mutation.
      const delay=Math.min(4000,Math.max(500,waitedMs));
      await new Promise(resolve=>setTimeout(resolve,delay));
      return this.performRequest<T>(route,args,patienceMs,waitedMs+delay);
    }
    const result = await response.json();
    // BYOM canopy-host runs without the optional canopy-service harness and
    // answers 503 { reason: 'not-installed' } on /harness/*. That is an
    // uninstalled optional feature, not a dropped host connection.
    const featureUnavailable = response.status === 503 && result?.reason === 'not-installed';
    const unavailable = !featureUnavailable && (response.status >= 500 || /^(fetch failed|Workspace.*(?:unavailable|unreachable)|connect E(?:CONNREFUSED|TIMEDOUT))/i.test(String(result.error ?? '')));
    if (key) reportConnection(key, response.status === 401 || response.status === 403 ? 'authentication-error' : unavailable ? 'reconnecting' : 'connected');
    if (!response.ok) throw new Error(result.error ?? `Host request failed (${response.status})`);
    return result as T;
  }
  /** `host` is the machine's name, sent by canopy-host. */
  list() { return this.request<{ principal: string; scope: "view" | "drive" | "admin"; host?: string; workspaces: RemoteWorkspace[] }>("/workspaces"); }
  workspace<T>(id: string, route: string, args?: unknown, priority?: number) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(id)) return Promise.reject(new Error("Invalid workspace"));
    return this.request<T>(`/workspaces/${id}${route}`, args, priority);
  }
  /** A long-lived workspace response (an SSE stream) with this client's credential; outside the request queue and its timeout. */
  async open(id: string, route: string, signal: AbortSignal): Promise<Response> {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(id)) throw new Error("Invalid workspace");
    const token = this.resolveToken ? await this.resolveToken() : this.token;
    return fetch(`${this.endpoint}/v1/workspaces/${id}${route}`, { method: "GET", redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" }, signal });
  }
  async streamUrl(id: string, stream: string) {
    const { ticket } = await this.workspace<{ ticket: string }>(id, "/ticket", { stream });
    return `${this.endpoint.replace(/^http/, "ws")}/v1/stream?ticket=${encodeURIComponent(ticket)}`;
  }
}
