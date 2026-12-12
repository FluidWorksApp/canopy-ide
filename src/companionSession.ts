// The companion's live session: one per app, outside React.
//
// Outside React for the same reason CollabManager is: the session outlives
// every component that shows it. The floating mascot unmounts when the setting
// is switched off, the chat panel unmounts every time it is closed, and a
// conversation that reset on either would not be a companion. React subscribes
// (useSyncExternalStore) rather than owning.
//
// The transcript here is a *view*. The conversation itself lives in the CLI,
// against the session id in settings, and survives quitting the app — which is
// what makes tomorrow's companion the same one as today's. What this holds is
// what to draw right now.

import * as ipc from "./ipc";
import {
  actionPolicy,
  companionCli,
  companionLaunchRoots,
  companionModelForCli,
  companionSessionId,
  forgetCompanionSession,
  tierFor,
  type CompanionAuthority,
  type CompanionLaunch,
} from "./companion";
import { companionSpotlight, spotlightEnvelope } from "./companionContext";
import { buildCompanionPrompt, type PromptProject } from "./companionPrompt";
import {
  startOneshot,
  startStructured,
  startTerminal,
  type CompanionTransport,
} from "./companionTransport";
import type { StructuredRunnerEvent } from "./structuredEvents";
import type { RunnerModels } from "./projectRunner";
import { getSettings, updateSettings } from "./settings";
import { brainLaunchEnv } from "./profiles";
import { isWorkspaceHost } from "./host";
import { shellBin, shellQuote } from "./projects";

export type CompanionStatus =
  | "off"
  /** Process spawned, agent not yet reporting ready. */
  | "starting"
  | "ready"
  /** Mid-turn: a reply is being written. */
  | "working"
  /** It could not start, or it died. `error` says why. */
  | "failed"
  /** There is no agent CLI on this machine to run it on.
   *
   *  Distinct from `failed` because it is not a fault and there is nothing to
   *  report: the companion is on by default, so on a machine with no CLI yet
   *  this is simply the ordinary state. Surfaces render nothing for it rather
   *  than a mascot wearing a permanent error face. */
  | "unavailable";

export interface CompanionTool {
  name: string;
  detail?: string;
}

export interface CompanionMessage {
  id: string;
  /** "agent" is a coding agent answering a request the companion sent it —
   *  shown as that agent, never as the owner having said it. */
  who: "you" | "ash" | "agent";
  /** For "agent": who it was, as the panel labels it. */
  from?: string;
  text: string;
  /** Tools this reply ran, in order. Rendered as chips above the prose so the
   *  answer can be read without them, but where it came from is visible. */
  tools?: CompanionTool[];
  /** A message that reports a failure rather than an answer. */
  failed?: boolean;
  attachments?: CompanionAttachment[];
}

export interface CompanionAttachment {
  name: string;
  path: string;
  type: string;
}

/** Something the companion proposes to do, waiting on the user.
 *
 *  Held here rather than in the chat component because the agent is *blocked*
 *  on it: closing the panel must not lose the question, and the mascot has to
 *  be able to show that something is waiting even when nothing is open. */
export interface CompanionProposal {
  action: string;
  project?: string | null;
  detail?: string | null;
  timeoutMs?: number | null;
  /** The attention item raised alongside it, so answering can retire it. */
  attentionId?: string;
  resolve: (answer: { accepted: boolean; note?: string }) => void;
}

export interface CompanionState {
  status: CompanionStatus;
  messages: CompanionMessage[];
  /** Set when `status` is "failed", or when a turn reported a problem. */
  error: string | null;
  /** Which CLI is carrying it, for the panel header. */
  cliName: string;
  /** What the running agent offers, for the panel's model picker. Absent when
   *  it reports no list. */
  models?: RunnerModels | null;
  /** Bumped on restart so a stale transcript cannot look like a continuation. */
  generation: number;
}

const EMPTY: CompanionState = {
  status: "off",
  messages: [],
  error: null,
  cliName: "",
  models: null,
  generation: 0,
};

let state: CompanionState = EMPTY;
let transport: CompanionTransport | null = null;
/** Guards against two launches racing — the setting can be toggled faster than
 *  a CLI starts, and two children would both hold the same session id. */
let starting: Promise<void> | null = null;
/** What the current launch attempted, so a death can be diagnosed rather than
 *  just reported. A resume that dies before the session ever reports ready is
 *  a *stale session id*, not a broken CLI — and those need opposite responses. */
let attempt: { cliId: string; resumed: boolean; ready: boolean } | null = null;
/** Set while a failed resume is being retried from scratch, so the retry
 *  cannot itself trigger another retry. */
let healing = false;

const listeners = new Set<() => void>();

export function subscribeCompanion(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function companionState(): CompanionState {
  return state;
}

function set(patch: Partial<CompanionState>): void {
  state = { ...state, ...patch };
  for (const cb of [...listeners]) cb();
}

let seq = 0;
const nextId = () => `m${++seq}`;

/** The last message, when it is Ash's and still being written into. */
function openReply(): CompanionMessage | null {
  const last = state.messages[state.messages.length - 1];
  return last && last.who === "ash" ? last : null;
}

function amendReply(fn: (m: CompanionMessage) => CompanionMessage): void {
  const messages = state.messages.slice();
  const last = messages[messages.length - 1];
  if (!last || last.who !== "ash") {
    messages.push(fn({ id: nextId(), who: "ash", text: "" }));
  } else {
    messages[messages.length - 1] = fn(last);
  }
  set({ messages });
}

const NO_REPLY =
  "No reply came back. The agent may have hit a limit — try again, or check Settings → Agents.";

/** A concrete transport error already has its own recovery card. Adding a
 * guessed usage-limit message above it produced two contradictory failures for
 * one turn, so the generic fallback exists only when there is no real error. */
export const emptyTurnFallback = (error: string | null): string | null =>
  error?.trim() ? null : NO_REPLY;

function onEvent(event: StructuredRunnerEvent): void {
  switch (event.kind) {
    case "ready":
      // Marked here, and only here. Marking it at spawn time was the bug that
      // made this necessary: a launch that died a millisecond later still
      // counted as "this CLI has a conversation", so every later start resumed
      // a session that had never existed and exited instantly.
      if (attempt) {
        attempt.ready = true;
        markRun(attempt.cliId);
      }
      // It came up: the ladder starts fresh for whatever goes wrong next week.
      failures = 0;
      set({
        status: state.status === "working" ? "working" : "ready",
        models: transport?.models?.() ?? null,
      });
      return;
    case "delta":
      amendReply((m) => ({ ...m, text: m.text + event.text }));
      return;
    case "reply":
      amendReply((m) => ({ ...m, text: m.text ? `${m.text}\n${event.text}` : event.text }));
      return;
    case "tool":
      amendReply((m) => ({
        ...m,
        tools: [...(m.tools ?? []), { name: event.name, detail: event.detail }],
      }));
      return;
    case "turnEnd": {
      // A turn that produced nothing at all is a failure the user has to see,
      // not an empty bubble: it means the CLI accepted the message and said
      // nothing back, which is indistinguishable from being ignored.
      const reply = openReply();
      const fallback = emptyTurnFallback(state.error);
      if (
        fallback &&
        reply &&
        !reply.text.trim() &&
        !(reply.tools ?? []).length
      ) {
        amendReply((m) => ({
          ...m,
          failed: true,
          text: fallback,
        }));
      }
      set({ status: "ready" });
      return;
    }
    case "error":
      // Attached to the reply rather than replacing it: an error part-way
      // through a good answer must not delete the part that was useful.
      set({ error: event.message });
      return;
    case "exit": {
      transport = null;
      // A resume that never got as far as `ready` means the id is stale — the
      // conversation it names is gone, or never existed. Start a fresh one
      // rather than showing "Not connected" forever: the user cannot be
      // expected to know that a session id they have never seen is the reason
      // their companion is dead.
      const stale = isStaleResume(attempt, healing);
      if (stale && attempt) {
        const cliId = attempt.cliId;
        attempt = null;
        healing = true;
        forgetCompanionSession(cliId);
        clearRun(cliId);
        set({ status: "starting", error: null });
        void (lastStart ? startCompanion(lastStart) : Promise.resolve()).finally(() => {
          healing = false;
        });
        return;
      }
      attempt = null;
      set({ status: "failed", error: state.error ?? "The companion's agent stopped." });
      // A death the stale-resume path did not claim: try again on the ladder
      // rather than leaving a dead mascot until the user thinks to click it.
      scheduleRetry();
      return;
    }
  }
}

export interface StartOptions {
  /** Every project in the workspace — the companion's reach. */
  projects: PromptProject[];
  /** Whether each CLI is actually on this machine. */
  installed: (bin: string) => boolean;
  /** Tools the bridge will hand this session, for the brief. */
  tools: string[];
}

/** Bring the companion up. Safe to call repeatedly — a session that is already
 *  running is left alone, which is what lets every mount call it. */
/** Whether a death means "the session id is stale" rather than "the CLI is
 *  broken".
 *
 *  A resume that never reached `ready` names a conversation the CLI does not
 *  have — it prints "No conversation found" and exits at once. That is
 *  recoverable (start a fresh one); a CLI that genuinely cannot run is not, and
 *  retrying it forever would be a spawn loop. `healing` is what stops the retry
 *  from retrying itself.
 *
 *  Exported for its test: this is the branch that decides between silently
 *  fixing itself and giving up, and it is not reachable from a unit test
 *  through the module's own state. */
export function isStaleResume(
  attempt: { resumed: boolean; ready: boolean } | null,
  healing: boolean,
): boolean {
  return Boolean(attempt && attempt.resumed && !attempt.ready && !healing);
}

/** How long to wait before trying a failed launch again — `null` when it is
 *  time to stop and leave it to the user.
 *
 *  A launch fails for two kinds of reason, and they want opposite responses.
 *  Transient ones (the CLI's own server briefly unreachable, a machine still
 *  waking, a rate limit that clears) fix themselves and the user should never
 *  have to know. Permanent ones (no such binary, a bad flag) will fail
 *  identically forever, and retrying them is a spawn loop that bills the user
 *  for nothing. A short ladder that gives up serves the first without becoming
 *  the second: three tries over about forty seconds, then the panel's Retry
 *  button, which is a person deciding rather than a timer guessing.
 *
 *  Exported for its test, like `isStaleResume` — the ladder is policy, and
 *  policy is worth pinning down without a CLI in the loop. */
export function retryDelay(failures: number): number | null {
  return [2000, 8000, 30000][failures] ?? null;
}

let lastStart: StartOptions | null = null;
/** Consecutive failed launches since the last time one reached `ready`. */
let failures = 0;
let retryTimer: number | null = null;

/** Queue another attempt, if the ladder has one left. */
function scheduleRetry(): void {
  if (retryTimer != null || !lastStart) return;
  const wait = retryDelay(failures);
  failures += 1;
  if (wait == null) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    // Something already brought one up (the user hit Retry, a CLI finished
    // installing) — leave it alone.
    if (transport || starting) return;
    void startCompanion(lastStart!, { auto: true });
  }, wait) as unknown as number;
}

function cancelRetry(): void {
  if (retryTimer != null) window.clearTimeout(retryTimer);
  retryTimer = null;
}

export async function startCompanion(
  opts: StartOptions,
  how?: { auto?: boolean },
): Promise<void> {
  if (transport || starting) return starting ?? undefined;
  lastStart = opts;
  // Anything that is not the retry ladder itself is fresh intent — the user
  // hit Retry, a CLI finished installing, the workspace changed shape — so the
  // ladder starts over. Otherwise one bad morning would exhaust it for the
  // rest of the session.
  if (!how?.auto) {
    failures = 0;
    cancelRetry();
  }
  starting = (async () => {
    const s = getSettings();
    // One resolver, in companion.ts. This used to be a second copy of the same
    // three lines, and a third lived in the settings screen — which is how the
    // dead one drifted into ranking CLIs by whether ztide had a verified
    // runner for them, a preference the user never expressed.
    const cli = companionCli(opts.installed);
    if (!cli) {
      // Not an error, and deliberately not shown as one — see "unavailable".
      set({
        status: "unavailable",
        error: null,
      });
      return;
    }

    const remote = isWorkspaceHost();
    const roots = companionLaunchRoots(opts.projects, remote);
    const authority: CompanionAuthority = s.companionAuthority;
    const sessionId = companionSessionId(cli.id);
    const systemPrompt = buildCompanionPrompt({
      projects: opts.projects,
      authority,
      tools: opts.tools,
      cliName: cli.name,
      remote,
    });
    const launch: CompanionLaunch = {
      bin: cli.bin,
      sessionId,
      systemPrompt,
      roots,
      model: companionModelForCli(cli.id, s.companionModel),
      authority,
    };

    // CANOPY_COMPANION is what makes the session invisible: canopy_hook writes
    // no digest for it, so it appears in no listing — not the Agents panel, not
    // `canopy_agents`, not anything written later. It is also what unlocks the
    // companion-only tools. Both are properties of the session, carried by the
    // environment so they survive a resume.
    const env: [string, string][] = [
      ["CANOPY_COMPANION", "1"],
      ["CANOPY_COMPANION_AUTHORITY", authority],
      ["CANOPY_COMPANION_POLICY", actionPolicy(authority)],
    ];
    // No cwd: the Rust side puts it in ~/.canopy/companion. Starting it in a
    // project root made it inherit that repo's CLAUDE.md — one project's
    // coding-agent rules governing an assistant that answers about all of
    // them. Every root still reaches it through --add-dir.
    const cwd = undefined;

    set({
      status: "starting",
      error: null,
      cliName: cli.name,
      models: null,
      generation: state.generation + 1,
    });
    // The active account (Settings → Accounts), as the brain uses it: the
    // companion runs on this computer, so it is this computer's profile, or
    // the CLI's default sign-in when the account lives elsewhere. Without it
    // the companion ran on the default sign-in even when that one had expired
    // and every session used another account. Looked up after "starting" is
    // set, so a caller waiting on the start sees it begin.
    env.unshift(...(await brainLaunchEnv(cli.id)));

    try {
      const tier = tierFor(cli.id);
      if (tier === "oneshot") {
        // The thread id is reported by the CLI on its first turn rather than
        // chosen up front, so an id we already hold is a conversation to
        // resume and its absence is a first meeting.
        const known = s.companionSessions[cli.id] || null;
        attempt = { cliId: cli.id, resumed: Boolean(known), ready: false };
        transport = startOneshot(cli.id, launch, { emit: onEvent }, {
          sessionId: known,
          onSession: (id) =>
            updateSettings({
              companionSessions: { ...getSettings().companionSessions, [cli.id]: id },
            }),
          // The transcript behind the stored id has gone. Forgetting it here is
          // what stops the next launch resuming the same dead thread — the
          // transport already recovered the turn in flight.
          onForget: () => forgetCompanionSession(cli.id),
          cwd,
          env,
        });
        markRun(cli.id);
      } else if (tier === "structured") {
        // Resume when there is a conversation to resume — which there is on
        // every launch after the first, and is the whole of "remembers who it
        // is". A first run has the id but no transcript behind it yet.
        const resume = Boolean(s.companionSessions[cli.id]) && hasRun(cli.id);
        attempt = { cliId: cli.id, resumed: resume, ready: false };
        transport = await startStructured(cli.id, launch, { emit: onEvent }, {
          resume,
          cwd,
          env,
        });
      } else {
        // No flag carries a brief for these, so it is typed in as the opening
        // message — see the tier note in companion.ts.
        // `cli.prompt` is already bound to the resolved binary (see AgentCli),
        // so it takes the text alone — the two-argument form is the registry's
        // internal one and would silently name the wrong executable here.
        const command = cli.prompt
          ? cli.prompt(systemPrompt)
          : `${shellBin(cli.bin)} ${shellQuote(systemPrompt)}`;
        attempt = { cliId: cli.id, resumed: false, ready: false };
        transport = await startTerminal({ emit: onEvent }, { command, cwd, env });
      }
    } catch (err) {
      transport = null;
      set({ status: "failed", error: String(err) });
      scheduleRetry();
    }
  })();
  try {
    await starting;
  } finally {
    starting = null;
  }
}

/** Whether this CLI's companion session has actually run before, as opposed to
 *  merely having an id minted for it. Resuming an id the CLI has never seen
 *  fails with "no conversation found", which would present as a companion that
 *  cannot start at all. */
const RUN_KEY = "canopy.companion.ran";
function hasRun(cliId: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(RUN_KEY) ?? "[]") as string[]).includes(cliId);
  } catch {
    return false;
  }
}
function markRun(cliId: string): void {
  try {
    const seen = new Set(
      JSON.parse(localStorage.getItem(RUN_KEY) ?? "[]") as string[],
    );
    seen.add(cliId);
    localStorage.setItem(RUN_KEY, JSON.stringify([...seen]));
  } catch {
    // A companion that cannot remember it has run merely starts fresh.
  }
}

/** Forget that a CLI has run, so the next start is a first one. Paired with
 *  forgetting the session id — the two have to move together or a fresh id gets
 *  resumed and fails. */
export function clearRun(cliId: string): void {
  try {
    const seen = (JSON.parse(localStorage.getItem(RUN_KEY) ?? "[]") as string[]).filter(
      (id) => id !== cliId,
    );
    localStorage.setItem(RUN_KEY, JSON.stringify(seen));
  } catch {
    // Nothing to do — the next start simply behaves as a resume and recovers.
  }
}

export async function stopCompanion(): Promise<void> {
  const t = transport;
  transport = null;
  // Switched off deliberately: a pending retry would turn it back on.
  cancelRetry();
  failures = 0;
  set({ ...EMPTY, generation: state.generation });
  await t?.stop().catch(() => {});
  await ipc.companionKill().catch(() => {});
}

/** Use this model from now on, in the conversation already open. Empty means
 *  the agent's default. Remembered only once the agent has accepted it. */
export async function selectCompanionModel(id: string): Promise<void> {
  const t = transport;
  if (t?.setModel && state.models) {
    const model = id || "default";
    // Nothing to ask for: this agent has no entry that means "its default".
    const offered = state.models.choices.some((c) => c.id === model);
    if (id || offered) {
      try {
        await t.setModel(model);
      } catch (err) {
        if (transport === t) set({ error: `Could not change the model: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      if (transport === t) set({ models: t.models?.() ?? null, error: null });
    }
  }
  if (getSettings().companionModel !== id) updateSettings({ companionModel: id });
}

/** Stop the work in flight without making the user hunt for the underlying
 * CLI process. One-shot transports remain ready for the next message; older
 * streaming transports fall back to stopping the session cleanly. */
export async function cancelCompanionTurn(): Promise<void> {
  const t = transport;
  if (!t || state.status !== "working") return;
  if (t.cancelTurn) {
    await t.cancelTurn().catch((err) => {
      set({ status: "ready", error: String(err) });
    });
    return;
  }
  transport = null;
  await t.stop().catch(() => {});
  set({ status: "failed", error: "Turn cancelled. Retry to reconnect." });
}

/** The panel's Retry button is real intent. A one-shot runner can replay the
 * exact wire message; a stopped session is started again from the last known
 * workspace context. */
export async function retryCompanion(): Promise<boolean> {
  if (transport?.retryTurn) {
    const messages = state.messages.slice();
    const last = messages[messages.length - 1];
    if (last?.who === "ash") {
      messages[messages.length - 1] = { ...last, text: "", tools: [], failed: false };
    }
    set({ status: "working", error: null, messages });
    try {
      await transport.retryTurn();
    } catch (err) {
      set({ status: "ready", error: String(err) });
    }
    return true;
  }
  if (!transport && lastStart) {
    set({ error: null });
    await startCompanion(lastStart);
    return true;
  }
  if (transport) {
    set({ status: "ready", error: null });
    return true;
  }
  return false;
}

/** The panel's message cap (see sendToCompanion). */
export const MAX_COMPANION_MESSAGES = 500;

/** Send a message. Adds the user's turn and an empty reply for the stream to
 *  fill, so the chat shows the question landing immediately rather than after
 *  the first token. */
export async function sendToCompanion(
  text: string,
  attachments: CompanionAttachment[] = [],
): Promise<void> {
  const body = text.trim();
  if ((!body && attachments.length === 0) || !transport || state.status === "working") return;
  const shown = body || (attachments.length === 1 ? `Attached ${attachments[0].name}` : `Attached ${attachments.length} files`);
  set({
    status: "working",
    error: null,
    // Bounded: the panel is a view of a transcript the CLI keeps in full, so
    // the oldest turns can go rather than grow the UI for the app's lifetime.
    messages: [
      ...state.messages.slice(-(MAX_COMPANION_MESSAGES - 2)),
      { id: nextId(), who: "you", text: shown, attachments },
      { id: nextId(), who: "ash", text: "" },
    ],
  });
  // The envelope rides the wire, not the panel: the user reads their own
  // words back, and the agent reads them grounded in what was on screen when
  // they were sent. Attached per message rather than per session because the
  // user moves — the file in front of them at question three is not the one
  // from question one.
  const spot = companionSpotlight();
  const files = attachments.length
    ? `\n\nAttached files (open these with your file tools before answering):\n${attachments
        .map((a) => `- ${a.path} (${a.type || "file"})`)
        .join("\n")}`
    : "";
  const prompt = `${body}${files}`.trim();
  const wire = spot ? `${spotlightEnvelope(spot)}\n\n${prompt}` : prompt;
  try {
    await setOrigin(null);
    await transport.send(wire);
  } catch (err) {
    set({ status: "ready", error: String(err) });
  }
}

/** Tell the bridge which conversation the next turn belongs to, so a request
 *  it mints records where its answer goes. Never fatal: a turn that could not
 *  label itself still runs, and its requests answer locally. */
async function setOrigin(origin: string | null): Promise<void> {
  await ipc.companionDispatchOrigin(origin).catch(() => {});
}

export interface AskOptions {
  timeoutMs?: number;
  /** The conversation this turn belongs to (`slack:<item id>`); absent is the
   *  owner's own chat. */
  origin?: string | null;
  /** Set when the turn is an agent's reply rather than a person asking: the
   *  transcript shows it as that agent. */
  from?: string;
}

/** How long a turn asked from outside waits for a sleeping companion to
 *  come up. A cold CLI start is seconds; this only bounds a stuck one. */
const WAKE_TIMEOUT_MS = 90_000;

/** Bring the companion up for a turn asked from outside the panel. The person
 *  asking (on Slack, say) cannot see the mascot or press Retry, so a companion
 *  that is still starting, died, or ran out of automatic retries is started
 *  again rather than refused. Only a deliberate "off" and "no agent CLI here"
 *  are answered with why. */
async function ensureRunning(
  until: (done: () => boolean, timeoutMs?: number) => Promise<void>,
): Promise<CompanionTransport> {
  if (transport && state.status === "ready") return transport;
  if (state.status === "unavailable") {
    throw new Error("ztide has no agent CLI installed to run the companion on this computer.");
  }
  if (!getSettings().companionEnabled || !lastStart) {
    throw new Error("The companion is turned off in ztide right now.");
  }
  if (!transport && !starting) void startCompanion(lastStart);
  try {
    await until(() => state.status !== "starting", WAKE_TIMEOUT_MS);
  } catch {
    throw new Error("The companion is still starting in ztide. Try again in a minute.");
  }
  if (!transport || state.status !== "ready") {
    throw new Error(
      `The companion could not start in ztide${state.error ? `: ${state.error}` : "."}`,
    );
  }
  return transport;
}

/** A turn asked from outside the panel (Slack, or an agent answering a
 *  companion request), answered back there. Waits for the companion to be free
 *  rather than interleaving with the user's own turn, and resolves with the
 *  reply once the turn ends. No spotlight envelope: the person asking is not
 *  the one looking at this window. */
export async function askCompanion(
  shown: string,
  wire: string,
  { timeoutMs = 10 * 60_000, origin = null, from }: AskOptions = {},
): Promise<{ text: string; failed: boolean }> {
  const until = (done: () => boolean, waitMs = timeoutMs) =>
    new Promise<void>((resolve, reject) => {
      if (done()) return resolve();
      const timer = setTimeout(() => {
        off();
        reject(new Error("The companion did not answer in time."));
      }, waitMs);
      const off = subscribeCompanion(() => {
        if (!done()) return;
        clearTimeout(timer);
        off();
        resolve();
      });
    });
  await until(() => state.status !== "working");
  const live = await ensureRunning(until);
  const replyId = nextId();
  set({
    status: "working",
    error: null,
    messages: [
      ...state.messages.slice(-(MAX_COMPANION_MESSAGES - 2)),
      from ? { id: nextId(), who: "agent", from, text: shown } : { id: nextId(), who: "you", text: shown },
      { id: replyId, who: "ash", text: "" },
    ],
  });
  try {
    await setOrigin(origin);
    await live.send(wire);
  } catch (err) {
    set({ status: "ready", error: String(err) });
    throw err;
  }
  await until(() => state.status !== "working");
  const reply = state.messages.find((m) => m.id === replyId);
  return { text: reply?.text.trim() ?? "", failed: !!reply?.failed };
}

/** Clear what is on screen. Deliberately not a new conversation: the CLI still
 *  holds the transcript, so this is tidying the panel, and the companion still
 *  remembers. Starting over is `forgetCompanionSession`, in Settings. */
export function clearCompanionView(): void {
  set({ messages: [], error: null });
}
