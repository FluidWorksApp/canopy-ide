import {SCRATCH_ROOT} from './scratch-storage.mjs';
import {hostResourceAdmission,RESOURCE_ADMISSION_PROTOCOL} from './resource-admission.mjs';
import {quarantineImageUpgrades} from './image-upgrade.mjs';
import {quarantineInterruptedMigrations} from './migration-startup.mjs';
import {runtimeReady} from './runtime-readiness.mjs';
import {RuntimeSupervisor} from './runtime-supervisor.mjs';
import {SessionResume} from './session-resume.mjs';
import {adoptRunning} from './adopt-running.mjs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {AgentCliSessions} from './agent-cli-sessions.mjs';
import {subscriptionCredentialLoader} from './subscription-credentials.mjs';
import {CredentialBroker} from './credential-broker.mjs';
import {CredentialTickets} from './credential-tickets.mjs';
import {credentialAuthority} from './credential-authority.mjs';
import {CredentialVault} from './credential-vault.mjs';
import {SharedAccounts} from './shared-accounts.mjs';
import {SharedSessions,sessionRuntimeJson} from './shared-sessions.mjs';
import {SharingAttest} from './sharing-attest.mjs';
import {SharedCatalog} from './shared-catalog.mjs';
import {adoptCapacityGroup} from './capacity-adoption.mjs';
import {SessionViewLeases} from './session-view-leases.mjs';
import {IdleAttestation} from './idle-attestation.mjs';
import {runtimeAuthority} from './runtime-authority.mjs';
import {hostReport} from './host-release.mjs';
import {startHostAdmin,HOST_ADMIN_SOCKET} from './host-admin.mjs';
import {memberAuthority} from './member-authority.mjs';
import {viewerNativePayload} from './readonly-native.mjs';
import {runnerRequestId} from './runner-harness.mjs';
import {memberRuntime} from './member-runtime.mjs';
import {memberRenewal} from './member-renewal.mjs';
import {MemberLeases} from './member-leases.mjs';
import {mergeSharedProjects,sharedProjectDefinitions} from './project-catalog.mjs';
import {grantedProjects} from './project-mounts.mjs';
import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { WebSocket, WebSocketServer } from 'ws';
import { authenticate, authorize, validateConfig, Tickets, authorizeStream, desktopStream, browserStream } from './policy.mjs';
import { DockerWorkspaces } from './docker.mjs';
import {ElasticMemory, memoryRange} from './elastic-memory.mjs';
import {ElasticCpu, cpuRange} from './elastic-cpu.mjs';
import {MachineMetrics} from './machine-metrics.mjs';
import { body, json } from './http.mjs';
import {startReleasePrepull} from './release-prepull.mjs';
import {PREPULL_RESERVE_BYTES} from './image-retention.mjs';
import {hostStorage as createHostStorage} from './host-storage.mjs';
import {ServiceAdmin} from './service-admin.mjs';
import {ServiceHarness} from './service-harness.mjs';
import {serviceControlPlane} from './service-control-plane.mjs';
import {SlackCompanionHost} from './slack-companion.mjs';
import {ContainerCompanionRunner} from './slack-companion-runner.mjs';
import {harnessAction,harnessFailure,harnessQuery,pipeHarnessStream} from './service-routes.mjs';
import {nativeTimeoutMs} from './native-commands.mjs';
import {InputLedger,SocketInput,TERMINAL_INPUT_PROTOCOL,BINARY_TERMINAL_INPUT_PROTOCOL,forwardInput,inputKey,sequencedInput} from './terminal-input.mjs';

/** Requests in flight, scaled to the machine. `perPrincipal` counts requests a
 * client is still waiting for; `total` also counts work whose client has gone. */
export const admissionLimits=cpus=>({perPrincipal:Math.max(8,cpus*4),total:Math.max(32,cpus*8)});

export function createGateway({ config, workspaces, origins = [], cpus = os.availableParallelism(), elasticMemory, elasticCpu, machineMetrics = typeof workspaces?.inspectRuntime === 'function' ? new MachineMetrics({ inspect: runtime => workspaces.inspectRuntime(runtime) }) : null, authorizeMember, authorizeRuntime, supervisor, credentialVault, sharedAccounts, credentialTickets, sharingAttest, sharedCatalog, brokerOptions={}, renewMember, now=Date.now, hostStorage=createHostStorage(), harness, hostName, hostVersion, hostUpdateStatus, hostId, routes = [], pairing = null }) {
  validateConfig(config);
  // Members' names as the control plane gives them (their Git identity), for
  // the per-person usage teammates in the same workspace see.
  const memberNames = new Map();
  const checkMember = async (principal, bearer) => {
    if (!principal.memberId) return;
    const access=authorizeMember&&await authorizeMember(principal,bearer);
    if (!access) throw Error('Forbidden');
    if (access.gitIdentity?.name) { memberNames.delete(`${principal.workspaceId}\0${principal.memberId}`); memberNames.set(`${principal.workspaceId}\0${principal.memberId}`, access.gitIdentity.name); if (memberNames.size > 1024) memberNames.delete(memberNames.keys().next().value); }
    return access.projectAccess?{...access.projectAccess,...(access.gitIdentity?{gitIdentity:access.gitIdentity}:{})}:undefined;
  };
  const tickets = new Tickets();
  const inputLedger=new InputLedger({now});
  const binaryRuntimes=new Set();
  const requireBinary=(runtime,input)=>{if(input.encoding&&!binaryRuntimes.has(runtime.url))throw Error('Terminal input requires an updated workspace runtime');};
  const sessionViewLeases=new SessionViewLeases({now});
  const leases=new MemberLeases({authorize:checkMember,stop:runtime=>workspaces.suspendMember(runtime),renew:renewMember,inspectRunning:async runtime=>{const inspected=await workspaces.inspectRuntime(runtime);return inspected?.State?.Running===true&&!inspected.State.Paused;}});
  const sharedSessions=new SharedSessions({authorizeMember,stop:runtime=>workspaces.suspendMember(runtime)});
  const resolveShared=async(workspace,principal,bearer,id,operation='view')=>{
    if(!principal.memberId&&principal.id==='managed-account'&&config.managedSession?.workspaceId===workspace.id){
      sharedSessions.prune();const entry=sharedSessions.entries.get(id);
      if(!entry||entry.workspaceId!==workspace.id||operation==='interact'&&(!entry.runtime||entry.mode!=='interact')||['stopped','deleted'].includes(workspace.desiredState??workspace.desired_state))throw Error('Forbidden');return {...entry};
    }
    return sharedSessions.resolve(workspace,principal,bearer,id,operation);
  };
  if(supervisor)supervisor.authorize=async workspace=>{
    if(idleAttestation?.reserved(workspace.parentWorkspaceId??workspace.id))return false;
    if(workspace.memberId){
      if(workspace.memberId.startsWith('collaboration:')){const parent=config.workspaces.find(w=>w.id===workspace.parentWorkspaceId);return sharedSessions.activeRuntime(workspace.id)&&!!parent&&!['stopped','deleted'].includes(parent.desiredState??parent.desired_state)&&(!config.managedSession||!!authorizeRuntime&&await authorizeRuntime(parent));}
      const entry=leases.entries.get(workspace.id);
      if(!entry||entry.stopping||entry.principal.expiresAt<=Date.now())return false;
      try{await checkMember(entry.principal,entry.bearer);return true;}catch{return false;}
    }
    const current=config.workspaces.find(w=>w.id===workspace.id);
    if(!current||current!==workspace||['stopped','deleted'].includes(current.desiredState??current.desired_state))return false;
    return config.managedSession?!!authorizeRuntime&&await authorizeRuntime(workspace):true;
  };
  const openRuntime=(workspace,principal,bearer,access,options)=>{
    const runtime=memberRuntime(workspace,principal,access);
    return principal.memberId?leases.open(runtime,principal,bearer,()=>workspaces.open(runtime,{...options,authorize:()=>checkMember(principal,bearer).then(()=>true).catch(()=>false)})):workspaces.open(runtime,config.managedSession?{...options,authorize:()=>Boolean(authorizeRuntime)&&authorizeRuntime(workspace)}:options);
  };
  const loadSharedCredential=credentialVault?subscriptionCredentialLoader(credentialVault,{fetchImpl:brokerOptions.refreshFetchImpl}):null;
  const ownerLeases=new Map();
  const sharedAuthority=credentialVault&&sharedAccounts&&authorizeMember?credentialAuthority({workspaces:config.workspaces,authorizeMember,bindings:(ws,project,slot)=>sharedAccounts.resolve(ws,project,slot)}):null;
  const resolveCliPrincipal=async entry=>{
    const workspace=config.workspaces.find(w=>w.id===entry.workspaceId);
    if(!workspace||['stopped','deleted'].includes(workspace.desiredState??workspace.desired_state))throw Error('Shared agent access ended');
    if(entry.isOwner){
      const current=ownerLeases.get(entry.workspaceId),currentTime=now();
      if(!current||!Number.isSafeInteger(entry.generation)||workspace.generation!==entry.generation||currentTime-current.lastClientAt>=86400000||!authorizeRuntime||!await authorizeRuntime(workspace))throw Error('Shared agent access ended');
      const inspected=await workspaces.inspectRuntime(workspace);if(inspected?.State?.Running!==true||inspected.State.Paused)throw Error('Shared agent runtime stopped');
      // Internal operation context only: never sign or return owner/admin access.
      return {...current,cliOwner:true,cliGeneration:entry.generation,memberId:'owner',workspaceId:workspace.id,scope:'drive',accessVersion:1,expiresAt:Math.min(currentTime+120000,current.lastClientAt+86400000)};
    }
    const current=[...leases.entries.values()].find(e=>!e.stopping&&e.principal.workspaceId===entry.workspaceId&&e.principal.memberId===entry.memberId&&e.principal.accessVersion===entry.accessVersion&&e.principal.scope===entry.principal.scope);
    if(!current||current.principal.expiresAt<=Date.now())throw Error('Shared agent access ended');
    await checkMember(current.principal,current.bearer);
    return {...current.principal,bearer:current.bearer};
  };
  const cliAuthority=async(principal,context)=>{
    if(!principal.cliOwner){
      const latest=await resolveCliPrincipal({workspaceId:principal.workspaceId,memberId:principal.memberId,accessVersion:principal.accessVersion,principal});
      return sharedAuthority?.(latest,context);
    }
    const workspace=config.workspaces.find(w=>w.id===context.workspaceId);
    await resolveCliPrincipal({workspaceId:context.workspaceId,isOwner:true,generation:principal.cliGeneration});
    const slots={'git:fetch':'git','git:push':'git','agents:claude':'claude','agents:claude:count-tokens':'claude','agents:claude:models':'claude','agents:codex':'codex','agents:codex:models':'codex'};
    if(!workspace||principal.workspaceId!==context.workspaceId||principal.memberId!==context.memberId||!Object.hasOwn(slots,context.operation)||!(workspace.projectMounts??[]).some(p=>p.id===context.projectId&&p.writable)||!await authorizeRuntime(workspace))return null;
    const accountId=await sharedAccounts.resolve(context.workspaceId,context.projectId,slots[context.operation]);return accountId?{...context,accountId}:null;
  };
  const cliSessions=credentialVault&&sharedAccounts&&credentialTickets&&sharedAuthority?new AgentCliSessions({now,resolvePrincipal:resolveCliPrincipal,authorize:cliAuthority,endpoint:workspace=>'https://'+workspace.id+'.workspaces.canopyide.dev',loadGitRepository:async(id,context)=>(await credentialVault.load(id,context)).repository,execute:async(principal,input,options)=>{
    const context={workspaceId:principal.workspaceId,memberId:principal.memberId,projectId:input.projectId,operation:input.operation},grant=await cliAuthority(principal,context);
    if(!grant)throw Error('Forbidden');
    const ticket=credentialTickets.issue(principal,grant,{bodySha256:(await import('node:crypto')).createHash('sha256').update(input.body).digest('hex'),advertise:input.advertise??false});
    const claims=await credentialTickets.consume(ticket,principal,input.body,{advertise:input.advertise??false});
    const broker=new CredentialBroker({...brokerOptions,authorize:async(p,c)=>{if(options.isSessionActive&&!options.isSessionActive())return null;const grant=await cliAuthority(p,c);return grant?.accountId===claims.accountId?grant:null;},loadCredential:loadSharedCredential});
    return broker.execute(principal,input,options);
  }}):null;
  const active = new Map(), connected = new Map(), limits = admissionLimits(cpus);
  const increment = (counts, id) => counts.set(id, (counts.get(id) ?? 0) + 1);
  const decrement = (counts, id) => { const count = (counts.get(id) ?? 1) - 1; if (count) counts.set(id, count); else counts.delete(id); };
  const total = counts => [...counts.values()].reduce((sum, count) => sum + count, 0);
  const idleAttestation=config.managedSession?new IdleAttestation({config,host:workspaces,authorizeRuntime,now,busy:()=>total(active)>1||total(streams)>0||workspaces.pending?.size>0||leases.pending.size>0||leases.entries.size>0||sharedSessions.entries.size>0||sharedSessions.pendingStops.size>0||cliSessions?.active.size>0||cliSessions?.pending.size>0||[...sessionViewLeases.entries.values()].some(entry=>entry.principal.expiresAt>now())||cliSessions?.entries.size>0,closeBusy:()=>total(active)>1||total(streams)>0||workspaces.pending?.size>0||leases.pending.size>0||leases.entries.size>0||sharedSessions.entries.size>0||sharedSessions.pendingStops.size>0||cliSessions?.active.size>0||cliSessions?.pending.size>0||[...sessionViewLeases.entries.values()].some(entry=>entry.principal.expiresAt>now())||[...(cliSessions?.entries.values()??[])].some(entry=>!entry.isOwner)}):null;
  const harnessStreams=new Map();
  const harnessActor=principal=>principal.memberId?`member:${principal.memberId}`:principal.id==='managed-account'?(config.managedSession?.ownerUserId??'owner'):principal.id;
  // IDE harness stream: SSE passthrough of the service stream. Authenticated by
  // a one-use ticket (EventSource cannot send headers) or a bearer, re-checked
  // every second exactly like terminal streams, so revocation cuts it.
  const harnessStream=async(request,response)=>{
    const url=new URL(request.url,'http://gateway'),match=url.pathname.match(/^\/v1\/workspaces\/([a-z][a-z0-9-]{0,47})\/harness\/stream$/);
    if(!match)return false;
    if(request.method!=='GET'){json(response,405,{error:'Unsupported method'});return true;}
    let grant,principal,workspace;
    try{
      const ticket=url.searchParams.get('ticket');
      if(ticket){grant=tickets.consume(ticket);if(grant.stream!=='/harness/stream'||grant.workspaceId!==match[1])throw Error('Unauthorized');}
      else{const current=authenticate(config,request.headers.authorization);grant={principalId:current.id,principalFingerprint:current.tokenSha256,expiresAt:current.expiresAt,memberPrincipal:current.memberId?current:undefined,bearer:current.memberId?request.headers.authorization:undefined,workspaceId:match[1],stream:'/harness/stream'};}
      ({principal,workspace}=authorizeStream(config,grant));await checkMember(principal,grant.bearer);
    }catch(error){json(response,error.message==='Forbidden'?403:401,{error:error.message==='Forbidden'?'Forbidden':'Unauthorized'});return true;}
    if(!harness){json(response,503,{error:'unavailable',reason:'not-installed',message:'This host does not run the Canopy service'});return true;}
    // Counted apart from terminal streams: an IDE that keeps this open must not
    // hold the workspace awake for idle shutdown.
    if((harnessStreams.get(principal.id)??0)>=4||total(harnessStreams)>=32){json(response,429,{error:'Stream capacity reached'});return true;}
    harnessStreams.set(principal.id,(harnessStreams.get(principal.id)??0)+1);
    let released=false;const release=()=>{if(released)return;released=true;const count=harnessStreams.get(principal.id)-1;if(count)harnessStreams.set(principal.id,count);else harnessStreams.delete(principal.id);};
    let checking=false;
    await pipeHarnessStream({admin:harness.admin,workspaceId:workspace.id,cursor:url.searchParams.get('cursor'),response,onClose:release,
      stillAuthorized:async()=>{if(checking)return true;checking=true;try{const renewed=sessionViewLeases.renewedGrant(leases.renewedGrant(grant));const current=authorizeStream(config,renewed);await checkMember(current.principal,renewed.bearer);return true;}catch{return false;}finally{checking=false;}}});
    return true;
  };
  const acceptedOrigins = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost', ...origins]);
  const server = http.createServer(async (request, response) => {
    if(process.env.CANOPY_RESOURCE_ADMISSION_LOCK)response.setHeader('x-canopy-resource-admission',String(RESOURCE_ADMISSION_PROTOCOL));
    try{if(cliSessions&&await cliSessions.handle(request,response))return;}
    catch{if(response.headersSent)response.destroy();else json(response,400,{error:'Invalid agent request'});return;}
    const origin = request.headers.origin;
    if (origin && !acceptedOrigins.has(origin)) return json(response, 403, { error: 'Origin not allowed' });
    if (origin) response.setHeader('access-control-allow-origin', origin);
    response.setHeader('vary', 'Origin');
    response.setHeader('access-control-allow-headers', 'authorization, content-type');
    response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (request.method === 'OPTIONS') { response.writeHead(204); return response.end(); }
    const reqUrl = new URL(request.url, 'http://gateway');
    // Unauthenticated host identity & route discovery (never exposes tokens or
    // workspace secrets): lets Canopy verify hostId before sending credentials
    // and prefer direct LAN/Tailscale over tunnel routes.
    if (reqUrl.pathname === '/.well-known/canopy/host' && request.method === 'GET') {
      return json(response, 200, {
        hostId: hostId ?? config.workspaces[0]?.id ?? null,
        hostName: hostName ?? os.hostname(),
        hostVersion: hostVersion ?? null,
        platform: process.platform,
        routes,
        pairingSupported: Boolean(pairing),
      });
    }
    // Single-use pairing code redemption (T3 Connect-style device sessions).
    if (reqUrl.pathname === '/v1/pair/redeem' && request.method === 'POST') {
      if (!pairing) return json(response, 404, { error: 'Pairing is not enabled on this host' });
      try {
        const input = await body(request, 4096);
        const result = await pairing.redeem(input?.code, {
          label: input?.label,
          peerIp: request.socket?.remoteAddress,
        });
        return json(response, 200, { ...result, routes });
      } catch (error) {
        return json(response, error.status ?? 400, { error: error.message });
      }
    }
    if(await harnessStream(request,response))return;
    let principal,projectAccess;
    try { principal = authenticate(config, request.headers.authorization); projectAccess=await checkMember(principal,request.headers.authorization);sessionViewLeases.observe(principal,request.headers.authorization); }
    catch { return json(response, 401, { error: 'Unauthorized' }); }
    if(config.managedSession&&principal.id==='managed-account'&&!principal.memberId&&Number.isFinite(principal.expiresAt)){const old=ownerLeases.get(config.managedSession.workspaceId);if(!old||old.expiresAt<=principal.expiresAt)ownerLeases.set(config.managedSession.workspaceId,{...principal,lastClientAt:now()});}
    if (process.env.CANOPY_INSTANCE_NAME) response.setHeader('x-canopy-instance', process.env.CANOPY_INSTANCE_NAME);
    if ((connected.get(principal.id) ?? 0) >= limits.perPrincipal || total(active) >= limits.total) return json(response, 429, { error: 'Workspace is busy. Try again shortly.' });
    increment(active, principal.id); increment(connected, principal.id);
    // A client that left stops counting against its owner at once, or a relaunch
    // is locked out by its own abandoned requests. The work is not cancelled: the
    // runner would not stop, and a session must still be bound when it starts.
    let left = false;
    const leave = () => { if (!left) { left = true; decrement(connected, principal.id); } };
    response.once('close', leave);
    try {
      const route = new URL(request.url, 'http://gateway').pathname;
      if (route === '/v1/workspaces' && request.method === 'GET') {
        // hostName, hostVersion and root come from canopy-host, so the app can name the machine and its folder,
        // and update the host when it is older than the app (canopy-host update).
        return json(response, 200, { principal: principal.id, scope: principal.scope, ...(hostId ? { hostId } : {}), ...(hostName ? { host: hostName } : {}), ...(hostVersion ? { hostVersion } : {}), ...(routes.length ? { routes } : {}), platform: process.platform, ...(hostUpdateStatus ? { hostUpdate: await hostUpdateStatus().catch(() => null) } : {}),
          workspaces: config.workspaces.filter(w => principal.workspaces.includes(w.id)).map(w => ({ id: w.id, name: w.name ?? w.id, ...(w.root ? { root: w.root } : {}), accounts: w.accounts, memoryMiB: w.memoryMiB, memoryMaxMiB: memoryRange(w).max, cpus: w.cpus, cpusMax: cpuRange(w).max })) });
      }
      // Authenticated reverse-proxy to a loopback dev server on this host so
      // remote web previews open without manual SSH port forwarding.
      const previewTunnel = route.match(/^\/v1\/preview\/tunnel\/(\d+)(\/.*)?$/);
      if (previewTunnel) {
        const targetPort = Number(previewTunnel[1]);
        if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
          return json(response, 400, { error: 'Invalid preview port' });
        }
        const upstreamPath = (previewTunnel[2] || '/') + reqUrl.search;
        await new Promise((resolve) => {
          const headers = { ...request.headers, host: `127.0.0.1:${targetPort}` };
          delete headers.authorization;
          delete headers.origin;
          const upstream = http.request(
            { hostname: '127.0.0.1', port: targetPort, path: upstreamPath, method: request.method, headers, timeout: 15_000 },
            (upRes) => {
              const outHeaders = { ...upRes.headers };
              if (origin) outHeaders['access-control-allow-origin'] = origin;
              response.writeHead(upRes.statusCode ?? 502, outHeaders);
              upRes.pipe(response);
              upRes.on('end', resolve);
              upRes.on('error', () => { response.end(); resolve(); });
            },
          );
          upstream.on('error', () => {
            if (!response.headersSent) json(response, 502, { error: `Nothing is listening on 127.0.0.1:${targetPort}` });
            resolve();
          });
          upstream.on('timeout', () => {
            upstream.destroy();
            if (!response.headersSent) json(response, 504, { error: `Preview port ${targetPort} timed out` });
            resolve();
          });
          request.pipe(upstream);
        });
        return;
      }
      const match = route.match(/^\/v1\/workspaces\/([a-z][a-z0-9-]{0,47})(\/.*)$/);
      if (!match) return json(response, 404, { error: 'Unknown operation' });
      const [, workspaceId, operation] = match;
      const reads = new Set(['/harness/status', '/harness/query', '/harness/stream', '/storage', '/shared-ticket', '/shared-execute', '/shared-sessions', '/projects', '/sessions', '/files/list', '/files/read', '/git/status', '/git/diff']);
      const write = operation !== '/sessions' || request.method !== 'GET';
      const scope = operation === '/open' || operation === '/resources' || operation === '/ticket' || operation === '/native' || (reads.has(operation) && (operation !== '/sessions' || !write)) ? 'view' : 'drive';
      const workspace = authorize(config, principal, workspaceId, scope);
      if(!['/idle-attestation','/close-attestation','/storage','/storage-prep'].includes(operation)&&idleAttestation?.reserved(workspace.id))throw Error('Workspace idle shutdown is reserved. Retry after it finishes.');
      if (!['GET', 'POST'].includes(request.method)) throw new Error('Unsupported method');
      if(['/idle-attestation','/close-attestation'].includes(operation)){
        if(!idleAttestation||request.method!=='POST'||principal.memberId||principal.id!=='managed-account'||config.managedSession?.workspaceId!==workspace.id)throw Error('Forbidden');
        return json(response,200,await idleAttestation.attest(workspace,await body(request,4096),{ownerClosing:operation==='/close-attestation'}));
      }
      // Storage usage and warm-up progress (any viewer); stop preparation only
      // for the control plane's managed owner session.
      if(operation==='/storage'){
        if(request.method!=='GET')throw Error('Forbidden');
        return json(response,200,await hostStorage.status(workspace));
      }
      if(operation==='/storage-prep'){
        if(principal.memberId||principal.id!=='managed-account'||config.managedSession?.workspaceId!==workspace.id)throw Error('Forbidden');
        if(request.method==='GET')return json(response,200,await hostStorage.prepStatus(new URL(request.url,'http://gateway').searchParams.get('requestId')));
        const input=await body(request,1024);
        return json(response,202,await hostStorage.requestPrep(input.requestId));
      }
      // Whole-workspace sharing readiness, for the control plane only.
      if(operation==='/sharing-attest'){
        if(!sharingAttest||request.method!=='POST'||principal.memberId||principal.id!=='managed-account'||config.managedSession?.workspaceId!==workspace.id)throw Error('Forbidden');
        try{return json(response,200,await sharingAttest.attest(workspace,await body(request,4096)));}
        catch(error){if(error.reason)return json(response,409,{error:error.reason,reason:error.reason});throw error;}
      }
      if (!['/harness/status', '/harness/query', '/harness/actions', '/shared-ticket', '/shared-execute', '/shared-accounts', '/shared-sessions', '/projects', '/open', '/resources', '/sessions', '/ticket', '/desktop', '/host-setup', '/files/list', '/files/read', '/files/write', '/git/status', '/git/diff', '/language/analyze', '/native'].includes(operation) && !/^\/shared-sessions\/[a-f0-9-]{36}\/input$/.test(operation) &&
          !/^\/sessions\/\d+\/(input|resize|stop)$/.test(operation)) throw new Error('Unknown operation');
      if(operation.startsWith('/harness/')){
        if(operation==='/harness/status'){if(request.method!=='GET')throw Error('Unsupported method');return json(response,200,harness?harness.status(workspace.id):{available:false,reason:'not-installed',message:'This host does not run the Canopy service'});}
        if(request.method!=='POST')throw Error('Unsupported method');
        if(!harness)return json(response,503,{error:'unavailable',reason:'not-installed',message:'This host does not run the Canopy service'});
        try{
          const input=await body(request,operation==='/harness/query'?65536:262144);
          // Device ops run on the owner's own computer: only their driving IDE
          // takes or answers them (canopy-service device.rs).
          if((input?.store==='device'||input?.kind==='device_answer')&&(principal.memberId||principal.scope==='view'))throw Error('Forbidden');
          if(operation==='/harness/query')return json(response,200,await harnessQuery(harness.admin,workspace.id,input));
          return json(response,200,await harnessAction(harness.admin,workspace.id,input,harnessActor(principal)));
        }catch(error){const failure=harnessFailure(error);if(failure)return json(response,failure.status,failure.body);throw error;}
      }
      if(operation==='/shared-sessions'){
        const owner=!principal.memberId&&principal.id==='managed-account'&&config.managedSession?.workspaceId===workspace.id;
        if(request.method==='GET')return json(response,200,{sessions:owner?sharedSessions.ownerList(workspace.id):await sharedSessions.list(workspace,principal,request.headers.authorization)});
        if(!owner)throw Error('Forbidden');
        const input=await body(request,4096);
        if(input.action==='revoke'){await sharedSessions.revoke(workspace.id,input.id);return json(response,200,{sessions:sharedSessions.ownerList(workspace.id)});}
        if(['stopped','deleted'].includes(workspace.desiredState??workspace.desired_state))throw Error('Workspace is stopped');
        // The owner's own IDE projects, which /projects lists beside the mounts.
        const ownerProjectIds=new Set(sharedCatalog?(await sharedCatalog.get(workspace.id)).map(p=>p.id):[]);
        if(input.action==='create'){
          const entry=sharedSessions.collaboration(workspace,input,{ownerProjectIds});
          try{const runtime=await workspaces.open(entry.runtime,{resume:true});
            const result=await fetch(`${runtime.url}/sessions`,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${runtime.token}`,'content-type':'application/json'},body:JSON.stringify({command:`cd /workspace/projects/${entry.projectId} && exec /bin/bash`,kind:'terminal',requestId:entry.id}),signal:AbortSignal.timeout(15000)});
            const data=await sessionRuntimeJson(result);if(!result.ok)throw Error('Collaboration shell could not start');sharedSessions.register(entry,data.id);
          }catch(error){await workspaces.suspendMember(entry.runtime);throw error;}
          return json(response,200,{sessions:sharedSessions.ownerList(workspace.id)});
        }
        if(input.action!=='publish'||input.mode!=='view')throw Error('Owner terminals may only be shared for viewing. Create a collaboration shell for interaction.');
        const runtime=await workspaces.open(workspace);
        const result=await fetch(`${runtime.url}/sessions`,{redirect:'error',headers:{authorization:`Bearer ${runtime.token}`},signal:AbortSignal.timeout(5000)});
        const sessions=await sessionRuntimeJson(result);if(!result.ok||!Array.isArray(sessions)||!sessions.some(s=>s.id===input.sessionId&&s.exitCode==null))throw Error('Session is not running');
        sharedSessions.publish(workspace,input,{ownerProjectIds});return json(response,200,{sessions:sharedSessions.ownerList(workspace.id)});
      }
      const sharedInput=operation.match(/^\/shared-sessions\/([a-f0-9-]{36})\/input$/);
      if(sharedInput){
        if(request.method!=='POST')throw Error('Forbidden');const input=await body(request,120000);
        const sequenced=Object.hasOwn(input,'seq')||Object.hasOwn(input,'id')?sequencedInput(input):null;
        if(!sequenced&&(typeof input.data!=='string'||Buffer.byteLength(input.data)>16384||Object.keys(input).some(k=>k!=='data')))throw Error('Invalid session input');
        const entry=await resolveShared(workspace,principal,request.headers.authorization,sharedInput[1],'interact');if(!entry.runtime)throw Error('Forbidden');
        const runtime=await workspaces.open(entry.runtime);await resolveShared(workspace,principal,request.headers.authorization,entry.id,'interact');
        if(sequenced){requireBinary(runtime,sequenced);const applied=await inputLedger.apply(inputKey(principal,workspace.id,`shared:${entry.id}`,sequenced.id),sequenced.seq,()=>forwardInput(runtime,entry.sessionId,sequenced.data,{encoding:sequenced.encoding}));return json(response,200,{ok:true,seq:sequenced.seq,duplicate:applied.duplicate});}
        const result=await fetch(`${runtime.url}/sessions/${entry.sessionId}/input`,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${runtime.token}`,'content-type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(5000)});
        return json(response,result.status,{ok:result.ok});
      }
      if(operation==='/shared-ticket'||operation==='/shared-execute'){
        if(request.method!=='POST'||!principal.memberId||!credentialTickets||!credentialVault||!sharedAccounts||!authorizeMember)throw Error('Forbidden');
        const member={...principal,bearer:request.headers.authorization};
        const authority=credentialAuthority({workspaces:config.workspaces,authorizeMember,bindings:(workspaceId,projectId,slot)=>sharedAccounts.resolve(workspaceId,projectId,slot)});
        if(operation==='/shared-ticket'){
          const input=await body(request,4096);
          if(!input||Object.keys(input).some(k=>!['projectId','operation','bodySha256','advertise'].includes(k)))throw Error('Invalid credential request');
          const context={workspaceId:workspace.id,memberId:member.memberId,projectId:input.projectId,operation:input.operation};
          const grant=await authority(member,context);if(!grant)throw Error('Forbidden');
          return json(response,200,{ticket:credentialTickets.issue(member,grant,{bodySha256:input.bodySha256,advertise:input.advertise??false})});
        }
        const input=await body(request,6*1024*1024);
        if(!input||Object.keys(input).some(k=>!['ticket','body','advertise'].includes(k))||typeof input.body!=='string'||input.body.length>5592408||typeof (input.advertise??false)!=='boolean')throw Error('Invalid credential payload');
        const payload=Buffer.from(input.body,'base64');if(payload.toString('base64')!==input.body)throw Error('Invalid credential payload');
        const claims=await credentialTickets.consume(input.ticket,member,payload,{advertise:input.advertise??false});
        const broker=new CredentialBroker({...brokerOptions,authorize:async(p,c)=>{const current=await authority(p,c);return current?.accountId===claims.accountId?current:null;},loadCredential:loadSharedCredential});
        const clientGone=new AbortController(),onClose=()=>clientGone.abort();response.once('close',onClose);if(response.destroyed)clientGone.abort();
        try{
        const result=await broker.execute(member,{projectId:claims.projectId,operation:claims.operation,body:payload,...(claims.operation.startsWith('git:')?{advertise:claims.advertise}:{})},{signal:clientGone.signal});
        response.writeHead(result.status,Object.fromEntries(result.headers));
        if(result.body)await pipeline(Readable.fromWeb(result.body),response);else response.end();
        }finally{response.removeListener('close',onClose);}
        return;
      }
      if(operation==='/shared-accounts'){
        if(principal.memberId||principal.id!=='managed-account'||config.managedSession?.workspaceId!==workspace.id||!credentialVault||!sharedAccounts)throw Error('Forbidden');
        try{
          if(request.method==='GET')return json(response,200,{bindings:await sharedAccounts.list(workspace.id)});
          const input=await body(request,16384);
          if(!input||Object.keys(input).some(k=>!['action','accountId','credential','projectId','slot'].includes(k)))throw Error('Invalid account request');
          if(input.action==='import'){await credentialVault.store(workspace.id,input.accountId,input.credential);return json(response,200,{imported:true});}
          if(input.action==='remove'){await sharedAccounts.remove(workspace.id,input.accountId);return json(response,200,{removed:true});}
          if(!(workspace.projectMounts??[]).some(p=>p.id===input.projectId))throw Error('Unknown shared project');
          if(input.action==='bind')await sharedAccounts.bind(workspace.id,input.projectId,input.slot,input.accountId);
          else if(input.action==='unbind')await sharedAccounts.unbind(workspace.id,input.projectId,input.slot);
          else throw Error('Invalid account action');
          return json(response,200,{bindings:await sharedAccounts.list(workspace.id)});
        }catch{return json(response,400,{error:'Shared account request could not be completed'});}
      }
      if(operation==='/projects'){
        if(request.method!=='GET')throw Error('Project catalog is administrator-managed');
        const catalog=principal.memberId?{...workspace,projectMounts:grantedProjects(workspace,projectAccess)}:workspace;
        const legacy=sharedProjectDefinitions(catalog),ids=new Set(legacy.map(p=>p.id));
        const owner=sharedCatalog?(await sharedCatalog.get(workspace.id)).filter(p=>!ids.has(p.id)):[];
        // canPair: a clean collaboration shell can mount only a writable shared
        // project; the owner's own projects can be watched, not paired on.
        return json(response,200,{projects:[...legacy.map(p=>({...p,canPair:!p.readOnly})),...owner.map(p=>({...p,canPair:false}))].map(p=>({id:p.id,name:p.name,canPair:p.canPair,components:p.components.map(c=>({id:c.id,name:c.label}))}))});
      }
      if (operation === '/ticket') {
        const args = await body(request, 4096);
        const shared=args.stream?.match(/^\/shared-sessions\/([a-f0-9-]{36})\/stream$/);
        if (!/^\/sessions\/\d+\/stream$/.test(args.stream) && !desktopStream(args.stream)&&args.stream!=='/forward'&&!shared&&args.stream!=='/harness/stream') throw new Error('Invalid stream');
        if(principal.memberId&&principal.scope==='view'&&!shared&&args.stream!=='/harness/stream')throw Error('Viewer terminals are unavailable');
        if(shared)await resolveShared(workspace,principal,request.headers.authorization,shared[1]);
        authorize(config, principal, workspaceId, desktopStream(args.stream)||args.stream==='/forward' ? 'drive' : 'view');
        const ticket = randomBytes(32).toString('base64url');
        tickets.issue(ticket, { principalId: principal.id, principalFingerprint:principal.tokenSha256, expiresAt:principal.expiresAt, memberPrincipal:principal.memberId?principal:undefined, bearer:principal.memberId?request.headers.authorization:undefined, workspaceId, stream: args.stream });
        return json(response, 200, { ticket });
      }
      let nativePayload=operation==='/native'&&request.method==='POST'?await body(request):undefined;
      if(operation==='/native'){if(request.method!=='POST')throw Error('Unsupported native method');if(principal.scope==='view')nativePayload=viewerNativePayload(nativePayload);else authorize(config,principal,workspaceId,'drive');}
      if(principal.memberId&&principal.scope==='view'&&operation==='/sessions')return json(response,200,[]);
      const opening=operation==='/open'&&request.method==='POST'?await body(request,4096):{};
      if(opening.resume===true&&(!principal.memberId||principal.scope!=='view'))authorize(config,principal,workspaceId,'drive');
      const runtime = await openRuntime(workspace,principal,request.headers.authorization,projectAccess,{resume:opening.resume===true||!!principal.memberId,...(principal.memberId&&opening.resume!==true?{reuse:true}:{})});
      if(harness&&!principal.memberId)void harness.attach(workspace,runtime).catch(()=>{});
      if (operation === '/open') {
        if(!await runtimeReady(runtime))throw Error('Workspace services are not responding yet');
        // root: where this workspace's files are; a process host is not /workspace.
        return json(response, 200, { id: workspace.id, connected: true, root: workspace.root ?? '/workspace' });
      }
      if (operation === '/resources') {
        if (request.method !== 'GET') throw Error('Resource configuration is administrator-managed');
        return json(response, 200, {...(elasticMemory?.status(workspace.id) ?? {minMiB:workspace.memoryMiB,maxMiB:memoryRange(workspace).max,currentMiB:null,status:'pending'}), cpu:elasticCpu?.status(workspace.id) ?? {minCpus:workspace.cpus,maxCpus:cpuRange(workspace).max,currentCpus:null,status:'pending'}});
      }
      const payload = operation==='/native'?nativePayload:request.method === 'POST' ? await body(request) : undefined;
      let harnessState;
      if(operation==='/sessions'&&request.method==='POST'){
        if(Object.hasOwn(payload??{},'sharedAgents'))throw Error('Shared agent configuration is administrator-managed');
        if(Object.hasOwn(payload??{},'harness'))throw Error('Agent harness credentials are service-managed');
        // Mint before the spawn; a missing service degrades to no harness env.
        if(harness&&!principal.memberId){const minted=await harness.mint(workspace,runtime,payload);if(minted.harness)payload.harness=minted.harness;harnessState=minted.state;}
        else if(harness)harnessState={available:false,reason:'member-runtime',message:'Agent tools run in the workspace owner\'s runtime only'};
        if(cliSessions&&payload?.projectId){const launch=await cliSessions.prepare(workspace,principal,payload.projectId,payload.requestId);if(Object.keys(launch).length)payload.sharedAgents=launch;}
      }
      // A structured runner gets a context-bridge credential, as an agent
      // terminal does (structured-runner.mjs, the desktop's mint_attempt).
      let runnerRequest=null;
      if(operation==='/native'&&payload?.command==='structured_runner_spawn'&&harness&&!principal.memberId){
        if(Object.hasOwn(payload.args??{},'harness'))throw Error('Agent harness credentials are service-managed');
        runnerRequest=runnerRequestId(payload.args?.attemptId);
        if(runnerRequest){const minted=await harness.mint(workspace,runtime,{requestId:runnerRequest,name:'Structured runner'});if(minted.harness)payload.args={...payload.args,harness:minted.harness};else runnerRequest=null;}
      }
      const sessionInput=request.method==='POST'&&operation.match(/^\/sessions\/(\d+)\/input$/);
      if(sessionInput&&(Object.hasOwn(payload??{},'seq')||Object.hasOwn(payload??{},'id'))){
        // Same queue identity and ledger as socket input: a resend applies once.
        const input=sequencedInput(payload);
        requireBinary(runtime,input);
        const applied=await inputLedger.apply(inputKey(principal,workspace.id,`session:${sessionInput[1]}`,input.id),input.seq,()=>forwardInput(runtime,Number(sessionInput[1]),input.data,{encoding:input.encoding}));
        return json(response,200,{ok:true,seq:input.seq,duplicate:applied.duplicate});
      }
      if(principal.memberId&&operation==='/native'&&payload?.command==='git_commit'){
        if(!projectAccess?.gitIdentity)throw Error('Member Git identity is unavailable');
        payload.args={...payload.args,gitIdentity:projectAccess.gitIdentity};
      }
      if(principal.memberId&&operation==='/sessions'&&request.method==='POST'){
        if(!projectAccess?.gitIdentity)throw Error('Member Git identity is unavailable');
        payload.gitIdentity=projectAccess.gitIdentity;
      }
      const result = await fetch(`${(operation === "/native" || /^\/sessions\/\d+\/resize$/.test(operation)) && runtime.nativeUrl ? runtime.nativeUrl : runtime.url}${operation}`, { method: request.method, redirect:'error',
        headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(operation === "/native" ? nativeTimeoutMs(payload?.command) : 15_000) });
      if(operation==='/sessions'&&request.method==='POST'&&!result.ok)cliSessions?.discard(workspace.id,principal.memberId??'owner',payload.requestId);
      if(operation==='/sessions'&&request.method==='POST'&&!result.ok&&payload.harness)await harness.revoke(workspace.id,payload.requestId);
      if(runnerRequest&&!result.ok)await harness.revoke(workspace.id,runnerRequest);
      const reader = result.body.getReader(); const chunks = []; let length = 0;
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.length;
        if (length > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('Workspace response too large'); }
        chunks.push(Buffer.from(value));
      }
      let output;try{output=JSON.parse(Buffer.concat(chunks).toString());}catch(error){if(operation==='/sessions'&&request.method==='POST'){cliSessions?.discard(workspace.id,principal.memberId??'owner',payload.requestId);if(payload.harness)await harness.revoke(workspace.id,payload.requestId);}throw error;}
      if(operation==='/sessions'&&request.method==='POST'&&result.ok&&(!Number.isSafeInteger(output?.id)||output.id<1)){cliSessions?.discard(workspace.id,principal.memberId??'owner',payload.requestId);if(payload.harness)await harness.revoke(workspace.id,payload.requestId);throw Error('Invalid session startup result');}
      if(harness&&result.ok&&!principal.memberId){
        if(operation==='/sessions'&&request.method==='POST'&&payload.harness)await harness.bind(workspace.id,payload.requestId,output);
        const stopped=operation.match(/^\/sessions\/(\d+)\/stop$/);if(stopped)await harness.revokeSession(workspace.id,Number(stopped[1]));
        if(operation==='/sessions'&&request.method==='GET')await harness.observeSessions(workspace.id,output);
        if(operation==='/native'&&payload?.command==='structured_runner_kill'){const done=runnerRequestId(payload.args?.attemptId);if(done)await harness.revoke(workspace.id,done);}
      }
      if(operation==='/sessions'&&request.method==='POST'&&result.ok&&harnessState&&output&&typeof output==='object')output.harness=harnessState.available?{available:true}:{available:false,reason:harnessState.reason,message:harnessState.message};
      if(result.ok&&cliSessions){
        const actor=principal.memberId??'owner';
        if(operation==='/sessions'&&request.method==='POST'&&Number.isSafeInteger(output?.id))cliSessions.bind(workspace.id,actor,payload.requestId,output.id);
        const stopped=operation.match(/^\/sessions\/(\d+)\/stop$/);if(stopped)cliSessions.revoke(workspace.id,actor,Number(stopped[1]));
        if(operation==='/sessions'&&request.method==='GET'&&Array.isArray(output))for(const session of output)if(session.exitCode!=null)cliSessions.revoke(workspace.id,actor,session.id);
      }
      // The owner's store is the source of the project list members see.
      if(result.ok&&sharedCatalog&&!principal.memberId&&operation==='/native'&&['store_load','store_save'].includes(payload?.command))
        await sharedCatalog.update(workspace.id,payload.command==='store_save'?payload.args?.data:output.result).catch(()=>{});
      if (result.ok && (principal.memberId || workspace.projectMounts?.length) && operation === '/native' && payload?.command === 'store_load') {
        const owner=principal.memberId&&sharedCatalog?await sharedCatalog.definitions(workspace.id,{readOnly:principal.scope==='view'}):[];
        output.result=mergeSharedProjects(output.result,memberRuntime(workspace,principal,projectAccess),owner);
      }
      if (operation === '/native' && payload?.command === 'workspace_metrics' && output.result) {
        output.result.elasticMemory = elasticMemory?.status(workspace.id) ?? null;
        output.result.elasticCpu = elasticCpu?.status(workspace.id) ?? null;
        // The VM's totals and this workspace's other runtimes (member
        // containers), which the workspace's own host can't see.
        output.result.machine = machineMetrics ? await machineMetrics.forWorkspace(workspace, principal,
          [...leases.entries.values()].filter(e => !e.stopping && e.runtime.parentWorkspaceId === workspace.id)
            .map(e => ({ runtime: e.runtime, memberId: e.principal.memberId, name: memberNames.get(`${workspace.id}\0${e.principal.memberId}`) ?? null })),
        ).catch(() => null) : null;
      }
      if (operation === '/native' && payload?.command === 'terminal_governor_status' && output.result?.capability && memoryRange(workspace).max > workspace.memoryMiB) {
        const allocation = elasticMemory?.status(workspace.id);
        output.result.capability.detail += ` Elastic workspace memory: ${workspace.memoryMiB/1024}–${memoryRange(workspace).max/1024} GiB.${allocation ? ` Current limit ${allocation.currentMiB/1024} GiB; host capacity permits up to ${allocation.availableMaxMiB/1024} GiB.` : ''}`;
      }
      return json(response, result.status, output);
    } catch (error) {
      if(response.headersSent){response.destroy();return;}
      json(response, error.message === 'Forbidden' ? 403 : 400, { error: error.message });
    } finally {
      leave(); decrement(active, principal.id);
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.maxConnections = 128;
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  // The preview tunnel stays up for as long as an IDE is connected, so like the
  // harness stream it is counted apart: it must not hold a workspace awake for
  // idle shutdown, or take the slots a person's terminals need.
  const streams = new Map(),forwardStreams=new Map(),streamWarnings=new Map();
  // A refused or broken stream used to leave no trace on the host. Messages are
  // fixed reasons (never tickets or tokens), each logged at most once a minute.
  const streamWarning=message=>{const now=Date.now();if(now-(streamWarnings.get(message)??0)<60000)return;if(streamWarnings.size>=64)streamWarnings.clear();streamWarnings.set(message,now);console.warn(message);};
  server.on('upgrade', async (request, socket, head) => {
    let release;
    try {
      if (request.headers.origin && !acceptedOrigins.has(request.headers.origin)) throw new Error('Origin not allowed');
      const url = new URL(request.url, 'http://gateway');
      if (url.pathname !== '/v1/stream') throw new Error('Invalid stream');
      const grant = tickets.consume(url.searchParams.get('ticket'));
      const {principal,workspace} = authorizeStream(config, grant);
      const projectAccess=await checkMember(principal,grant.bearer);
      const pool = grant.stream === '/forward' ? forwardStreams : streams;
      if ((pool.get(principal.id) ?? 0) >= 8 || total(pool) >= 32) throw new Error('Stream capacity reached');
      pool.set(principal.id, (pool.get(principal.id) ?? 0) + 1);
      let released = false;
      release = () => { if (!released) { released = true; const count = pool.get(principal.id) - 1; if (count) pool.set(principal.id, count); else pool.delete(principal.id); } };
      const shared=grant.stream.match(/^\/shared-sessions\/([a-f0-9-]{36})\/stream$/);
      const publication=shared?await resolveShared(workspace,principal,grant.bearer,shared[1]):null;
      const runtime = publication?await workspaces.open(publication.runtime??workspace):await openRuntime(workspace,principal,grant.bearer,projectAccess);
      if(publication)await resolveShared(workspace,principal,grant.bearer,publication.id);
      const terminal=!desktopStream(grant.stream)&&grant.stream!=='/forward';
      const inputSession=publication?publication.sessionId:Number(grant.stream.match(/^\/sessions\/(\d+)\/stream$/)?.[1]);
      // Exactly the HTTP input route's grants: drive scope, and for a shared
      // session a live interact grant on a collaboration shell.
      const mayInput=async(current,bearer)=>{
        if(!terminal||!Number.isSafeInteger(inputSession)||current.memberId&&current.scope==='view')return false;
        try{authorize(config,current,workspace.id,'drive');if(publication){const entry=await resolveShared(workspace,current,bearer,publication.id,'interact');if(!entry.runtime)return false;}return true;}catch{return false;}
      };
      let inputAllowed=await mayInput(principal,grant.bearer);
      if (socket.destroyed) { release(); return; }
      wss.handleUpgrade(request, socket, head, client => {
        const upstreamStream=publication?`/sessions/${publication.sessionId}/stream`:grant.stream;
        const upstream = new WebSocket(`${(!desktopStream(grant.stream) && runtime.nativeUrl ? runtime.nativeUrl : runtime.url).replace('http:', 'ws:')}${upstreamStream}`, { headers: { authorization: `Bearer ${runtime.token}` }, maxPayload: (browserStream(grant.stream) ? 8 : 2) * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: 10_000 });
        let checkingAuthorization=false;
        const authorizationTimer = setInterval(async () => {
          if(checkingAuthorization)return;
          checkingAuthorization=true;
          try { const renewed=publication?sessionViewLeases.renewedGrant(leases.renewedGrant(grant)):leases.renewedGrant(grant);const current=authorizeStream(config, renewed); await checkMember(current.principal,renewed.bearer);if(inputAllowed)inputAllowed=await mayInput(current.principal,renewed.bearer);if(publication&&!inputAllowed)await resolveShared(workspace,current.principal,renewed.bearer,publication.id); }
          catch { client.close(1008, 'Access expired'); upstream.terminate(); client.terminate(); }
          finally { checkingAuthorization=false; }
        }, 1000);
        authorizationTimer.unref();
        client.once('close', () => clearInterval(authorizationTimer));
        // Terminal input is written to the PTY by the runner's input route (as
        // HTTP input is), so it does not wait for the output upstream.
        let binaryReady=false,checkedInputProtocol=false;
        const input=terminal?new SocketInput({
          key:id=>inputKey(principal,workspace.id,publication?`shared:${publication.id}`:`session:${inputSession}`,id),
          apply:(key,seq,data,encoding)=>inputLedger.apply(key,seq,()=>forwardInput(runtime,inputSession,data,{encoding})),
          allowBinary:()=>binaryReady,
          allowed:async()=>!inputAllowed?'Forbidden':idleAttestation?.reserved(workspace.id)?'Workspace idle shutdown is reserved. Retry after it finishes.':null,
          send:message=>{if(client.readyState===1)client.send(JSON.stringify(message));},
          close:(code,reason)=>client.close(code,reason),
        }):null;
        // Capability handshake; older clients ignore unknown frame types.
        const announced=inputAllowed;
        if(terminal)client.send(JSON.stringify({t:'hello',input:announced?TERMINAL_INPUT_PROTOCOL:0}));
        // Desktop/browser input before the upstream opens is refused, never buffered.
        client.on('message', (data, binary) => {
          if (input) { if (!announced) return client.close(1008, 'Terminal input is not permitted'); return input.receive(data, binary); }
          if (upstream.readyState !== 1 || upstream.bufferedAmount > 1024 * 1024) return client.close(1013);
          upstream.send(data, { binary });
        });
        upstream.on('message', (data, binary) => {
          if (client.readyState !== 1) return;
          if(terminal&&!checkedInputProtocol&&!binary){
            try{const frame=JSON.parse(data.toString());if(frame.t==='snapshot'){
              checkedInputProtocol=true;
              if(frame.inputProtocol===BINARY_TERMINAL_INPUT_PROTOCOL&&inputAllowed){
                binaryReady=true;if(binaryRuntimes.size>=64)binaryRuntimes.delete(binaryRuntimes.values().next().value);binaryRuntimes.add(runtime.url);
                client.send(JSON.stringify({t:'hello',input:BINARY_TERMINAL_INPUT_PROTOCOL}));
              }
            }}catch{/* Existing frame forwarding handles the payload. */}
          }
          if (client.bufferedAmount > 4 * 1024 * 1024) return client.close(1013, 'Slow consumer');
          client.send(data, { binary });
        });
        client.on('close', () => { upstream.close(); release(); });
        // The agent browser's close codes are its protocol (browser-stream.mjs): 4404 the page is gone, 4503 it can't start here, 1012 reconnect.
        upstream.on('close', (code, reason) => { if (browserStream(grant.stream) && (code === 4404 || code === 4503 || code === 1012)) client.close(code, reason); else client.close(); });
        upstream.on('error', error => { streamWarning(`Stream upstream failed for ${principal.memberId?'member':'owner'} ${desktopStream(grant.stream)?'desktop':'terminal'}: ${error.code??error.message}`); client.close(1011); });
        client.on('error', () => upstream.close());
      });
    } catch (error) { release?.(); socket.destroy(); streamWarning(`Stream refused: ${String(error?.message??error).slice(0,120)}`); }
  });
  server.on('close',()=>{sharedSessions.close();leases.close();cliSessions?.close();supervisor?.close();harness?.close();});
  return server;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const config = validateConfig(JSON.parse(await readFile(process.env.CANOPY_HOST_CONFIG ?? './host.json', 'utf8')));
  const promisedBytes = config.workspaces.reduce((sum, w) => sum + w.memoryMiB * 1024 * 1024, 0);
  if (promisedBytes > os.totalmem() - 2 * 1024 * 1024 * 1024) throw new Error('Workspace limits must leave at least 2 GiB for the VM and control plane');
  const state = process.env.CANOPY_HOST_STATE ?? '/var/lib/canopy-host';
  await mkdir(state, { recursive: true, mode: 0o700 });
  const keyPath = path.join(state, 'host.key');
  let secret;
  try { secret = await readFile(keyPath, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    secret = randomBytes(32).toString('hex'); await writeFile(keyPath, secret, { mode: 0o600, flag: 'wx' });
  }
  const credentialVault=config.managedSession?await CredentialVault.initialize(path.join(state,'credential-vault')):undefined;
  const credentialTickets=credentialVault?await CredentialTickets.initialize(path.join(state,'credential-ticket-journal'),secret):undefined;
  const sharedAccounts=credentialVault?new SharedAccounts(credentialVault):undefined;
  // runtime-policy calls report this gateway's release and what the owner's
  // container serves; the container is known once `workspaces` exists.
  const ownerWorkspace=config.workspaces.find(w=>w.id===config.managedSession?.workspaceId);
  let ownerReport=async()=>({image:null,protocol:null});
  const authority=runtimeAuthority(config.managedSession?.runtimePolicyUrl,config.managedSession,{hostRelease:()=>hostReport({owner:()=>ownerReport()})});
  // Canopy service (agent harness). Optional: CANOPY_SERVICE_ADMIN_SOCKET=off
  // disables it; an absent daemon only degrades agents to no harness env.
  let workspaces;
  const harness=process.env.CANOPY_SERVICE_ADMIN_SOCKET==='off'?undefined:new ServiceHarness({
    admin:new ServiceAdmin({socketPath:process.env.CANOPY_SERVICE_ADMIN_SOCKET||undefined}),config,
    controlPlane:serviceControlPlane(config),tokenFor:id=>workspaces.token(id),inspect:workspace=>workspaces.inspectRuntime(workspace),
    listSessions:async runtime=>{const response=await fetch(`${runtime.url}/sessions`,{redirect:'error',headers:{authorization:`Bearer ${runtime.token}`},signal:AbortSignal.timeout(5000)});const text=await response.text();if(!response.ok||text.length>2*1024*1024)throw Error('Runner session listing failed');return JSON.parse(text);}});
  workspaces = new DockerWorkspaces({ serviceMount:harness?workspace=>harness.prepareMount(workspace):undefined, scratchRoot:process.env.CANOPY_WORKSPACE_SCRATCH_ROOT??(config.managedSession?SCRATCH_ROOT:undefined), secret, image: process.env.CANOPY_WORKSPACE_IMAGE, registry: config.workspaces,releaseChannel:process.env.CANOPY_WORKSPACE_IMAGE,resolveRelease:authority?workspace=>authority.release({...workspace,id:workspace.parentWorkspaceId??workspace.id}):undefined,upgradeDirectory:path.join(state,'image-upgrades'),authorizeAdmission:config.managedSession?runtime=>{const parent=config.workspaces.find(w=>w.id===(runtime.parentWorkspaceId??runtime.id));return !!parent&&!!authority&&authority(parent);}:undefined,resourceAdmission:process.env.CANOPY_RESOURCE_ADMISSION_LOCK?hostResourceAdmission(process.env.CANOPY_RESOURCE_ADMISSION_LOCK,{timeoutMs:45000}):action=>action(),retainImages:!!config.managedSession&&!!process.env.CANOPY_WORKSPACE_IMAGE });
  await quarantineImageUpgrades(path.join(state,'image-upgrades'),workspaces);
  // Managed hosts keep the current workspace release on the retained disk, so a
  // container start never waits for a multi-gigabyte pull.
  // Its cleanups take the resource lock, so they never race a resume/upgrade.
  if(authority)startReleasePrepull({workspace:config.workspaces.find(w=>w.id===config.managedSession?.workspaceId),release:authority.release,docker:workspaces.docker,
    target:reference=>{workspaces.prepullTarget=reference;},
    space:reference=>workspaces.pullSpace(reference,{reserveBytes:PREPULL_RESERVE_BYTES,cleanup:()=>workspaces.withResourceLock(()=>workspaces.cleanupWorkspaceImages({keep:[reference]}))}),
    retain:result=>workspaces.withResourceLock(()=>workspaces.cleanupWorkspaceImages({keep:[result.reference]})),
    onResult:r=>{if(!r.ok)console.warn(`Release pre-pull skipped: ${r.error}`);}});
  await workspaces.recoverMigrations();
  await quarantineInterruptedMigrations({directory:path.join(state, 'migrations'),config,host:workspaces});
  // Host restart loses in-memory leases. Quarantine member processes before
  // accepting connections; only a fresh live authorization can restart them.
  await workspaces.suspendUnleasedMembers();
  // Update workspace (update-host): the root recovery agent asks this gateway,
  // over a socket only management can open, to move the owner's container
  // onto the release image.
  if(ownerWorkspace){
    ownerReport=()=>workspaces.ownerRuntimeReport(ownerWorkspace);
    await startHostAdmin({socketPath:path.join(state,HOST_ADMIN_SOCKET),updateOwnerImage:image=>workspaces.updateOwnerImage(ownerWorkspace,image)}).catch(error=>console.warn(`Host admin socket unavailable: ${error.message}`));
  }
  const elasticMemory = new ElasticMemory({registry:config.workspaces,docker:workspaces});
  const elasticCpu = new ElasticCpu({registry:config.workspaces,docker:workspaces});
  const supervisor=new RuntimeSupervisor({directory:path.join(state,'runtime-recovery'),host:workspaces});
  // Agents running when the container restarted come back with their conversation.
  const sessionResume=process.env.CANOPY_AGENT_RESUME==='off'?null:new SessionResume({directory:path.join(state,'session-resume'),host:workspaces,harness,config});
  // An image swap stops every terminal, so it waits for running agents (never for shells).
  if(sessionResume)workspaces.runningAgents=(workspace,runtime)=>sessionResume.runningAgents(workspace,runtime);
  // Members run inside the workspace's capacity slice. A container created
  // before it existed joins it now, while it is stopped after boot.
  if(config.managedSession)await adoptCapacityGroup({config,host:workspaces,directory:path.join(state,'migrations'),configPath:process.env.CANOPY_HOST_CONFIG??'./host.json',authorizeRuntime:authority}).catch(error=>console.warn(`Capacity group adoption skipped: ${error.message}`));
  const sharingAttest=config.managedSession?new SharingAttest({config,host:workspaces,authorizeRuntime:authority}):undefined;
  const sharedCatalog=config.managedSession?new SharedCatalog({directory:path.join(state,'shared-catalog')}):undefined;
  const server = createGateway({ config, workspaces, harness, renewMember:memberRenewal(config), credentialVault, sharedAccounts, credentialTickets, sharingAttest, sharedCatalog, elasticMemory, elasticCpu, supervisor, authorizeMember:memberAuthority(config.managedSession?.authorizationUrl), authorizeRuntime:authority, origins: (process.env.CANOPY_HOST_ORIGINS ?? '').split(',').filter(Boolean) });
  // Slack answered from this workspace while the owner's desktop is offline
  // (docs/slack-hub-protocol.md §7). Off unless the owner opted in.
  const slackCompanion=config.managedSession?new SlackCompanionHost({config,controlPlane:serviceControlPlane(config),inspect:workspace=>workspaces.inspectRuntime(workspace),
    createRunner:workspace=>new ContainerCompanionRunner({workspace,inspect:w=>workspaces.inspectRuntime(w),stateFile:path.join(state,'slack-companion',`${workspace.id}.json`)})}):null;
  server.on('close', () => { elasticMemory.stop(); elasticCpu.stop(); slackCompanion?.close(); sessionResume?.close(); });
  if(process.env.CANOPY_RESOURCE_ADMISSION_LOCK)console.log('Canopy resource admission protocol '+RESOURCE_ADMISSION_PROTOCOL);
  server.listen(Number(process.env.PORT ?? 8787), '127.0.0.1', () => { elasticMemory.start(); elasticCpu.start(); supervisor.start(); sessionResume?.start(); harness?.start(); slackCompanion?.start(); console.log('Canopy remote host listening on loopback');
    void adoptRunning({config,host:workspaces,harness,authorize:config.managedSession?workspace=>Boolean(authority)&&authority(workspace):undefined}).then(ids=>{if(ids.length)console.log(`Adopted running workspaces: ${ids.join(', ')}`);}); });
}
