import { installModalFocusTrap } from "./modalFocusTrap";
import { withLink } from "./teleport/sessionMove";
import {hibernateWorkspaceProjects,type ConfirmOthers,type HibernateProgressListener} from './remoteExecution/hibernateWorkspace';
import {activeWorkspace} from './remoteExecution/workspace';
import {startBackgroundTeams} from "./teamMessaging/background";
import {openReadableLink} from "./readableLinks";
import {startTeamMessageNotifications} from "./teamMessaging/notifications";
import {liveTeamSessions,subscribeTeamJobs} from "./teamMessaging/session";
import type {MessageExtensions} from "./teamMessaging/messageSchema";
import {createAgentChat} from "./teamMessaging/agentChat";
import {setChatHandoff} from "./teamMessaging/chatHandoff";
import {startAgentInbox} from "./teamMessaging/startAgentInbox";
import {teamName} from "./teamMessaging/unread";
import {createMeshJobs,localIncomingJobs,localRemoteJobs,localRemoteMessages,type MeshJobs} from "./meshJobs";
import {peekWorkspaceList,refreshWorkspaceList,restoreWorkspaceList} from "./remoteExecution/workspaceListCache";
import {MeshJobInbox} from "./components/MeshJobInbox";
import {projectCheckouts} from "./jobScope";
import {ensureProjectWorkspace,ProjectWorkspaceProgress} from "./remoteExecution/projectWorkspace";
import {ShareTerminalHost} from "./components/ShareTerminalSheet";
import {stopIdleProjectWorkspace} from "./remoteExecution/projectIdle";
import {selectAllFocused} from './selectAll';
// Shell: project tabs on top; each open project is a fully mounted (hidden
// when inactive) ProjectView so its terminals keep running across switches.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useReducer,
  useState,
  useSyncExternalStore,
} from "react";
import * as ipc from "./ipc";
import { fmtBytes } from "./cleanup";
import {
  adoptLegacyCustomTasks,
  adoptProjectStructureIds,
  emptyWorkspace,
  exportProject,
  exportWorkspace,
  importFile,
  loadWorkspace,
  newComponentId,
  newProjectId,
  recordVibeDiscoveryFailure,
  saveWorkspace,
  saveWorkspaceStrict,
  type Project,
  type WorkspaceState,
} from "./projects";
import type { AgentEventEntry, NoticeKind, Notify, RelayHandle } from "./types";
import type { CustomMicroTask } from "./microTasks";
import { mergeIntegrationOperations, type ProjectIntegrationState } from "./projectIntegrations";
import { shedRendererPressure } from "./rendererPressureRelief";
import { bindMemoryPressure } from "./memoryPressureBinding";
import {
  memoryPressureMessage,
  RECOVERY_NOTICE_SESSION_KEY,
  rendererRecoveryNotice,
} from "./memoryResilienceMessages";
import {
  applyVibeTargetSelection,
  type VibeTargetSelection,
} from "./vibeTargetInference";
import { observeTurnEvents } from "./turnRollback";
import { observeAgentTurns } from "./agentTurns";
import { startSystemOneSync } from "./systemOne";
import { startRequestTasks } from "./requestTasks";
import { startWaitingOnYou } from "./waitingOnYou";
import { startAwareness } from "./awareness/engine";
import { setCloudNoteSender, setCloudRosterProvider } from "./awareness/roster";
import { isRemoteHost, isWorkspaceHost } from "./host";
import { reconnectDiagnostic } from "./reconnectDiagnostic";
import { startCloudSync } from "./remoteExecution/cloudSync";
import { WorkspaceHooksNotice } from "./remoteExecution/WorkspaceHooksNotice";
import { installOutcomes } from "./outcomes";
import { observeGateEvents, openRules } from "./gates/events";
import { observePrCreated } from "./prCreatedObserver";
import {
  derivePending,
  parseAgentEvent,
  pendingForRoots,
  trimAgentEvents,
} from "./notifications";
import {
  formatDeepLink,
  parseDeepLink,
  projectForLink,
  type DeepLink,
} from "./deepLinks";
import {
  OPEN_GIT_LINK_EVENT,
  OPEN_SHARE_ACTION_EVENT,
  ROUTE_GIT_LINK_EVENT,
  ROUTE_SHARE_ACTION_EVENT,
  ipcGitLinkLookups,
  projectForGitLink,
  projectForRepo,
  type OpenGitLinkDetail,
  type OpenShareActionDetail,
  type RouteGitLinkDetail,
  type RouteShareActionDetail,
} from "./gitLinkRouting";
import {
  badgeFor,
  buildAttentionItems,
  attentionItems,
  dismissToast,
  forProject,
  isOutstanding,
  liveToasts,
  osPayload,
  postAttention,
  resolveAttention,
  resolveAttentionByKey,
  createOsBridge,
  subscribeAttention,
  targetOf,
  toastMs,
  type AttentionItem,
} from "./attention";
import { fidelityFor, POLICY } from "../shared/agentLife";
import { remoteAttentionSnapshot } from "./remoteAttention";
import { useAttention } from "./useAttention";
import { NotificationCenter } from "./components/NotificationCenter";
import { runUiOp, type CompanionOps, type WorkspaceProject } from "./agentOps";
import { handleMachineOp, relaySources } from "./machines/directory";
import { peekMachines, savedMachines } from "./machines/inventory";
import { AgentRelays } from "./machines/agentRelay";
import { liveEnvironments } from "./environments/live";
import { isTauri } from "@tauri-apps/api/core";
import { startRemoteAndroid } from "./devices/remoteAndroidLive";
import { AllWorkspacesView } from "./components/AllWorkspacesView";
import { useAllWorkspaces } from "./remoteExecution/allMode";
import { useAllWorkspacesPlan } from "./environments/useAllWorkspacesPlan";
import { workspaceColor } from "./environments/workspaceColors";
import { isVisitingId, type ForeignSession } from "./environments/allProjects";
import { openOnThisMac, takeOpenOnThisMac } from "./environments/openOnThisMac";
import { THIS_MAC } from "./machines/ops";
import { startClaudeIdeBridge } from "./claudeIdeBridge";
import { workspaceAgents, workspaceGit, workspaceSearch } from "./companionWorkspace";
import { companionName, summonCompanion } from "./companion";
import type { CompanionProposal } from "./companionSession";
import { personaBinding } from "./personaBinding";
import { getSettings, subscribeSettings, THEME_CHANGE_EVENT } from "./settings";
import { builderRoot, defaultLens, initialLensConfig, projectLens } from "./projectLens";
import { startLensSteps } from "./lensSteps";
import { setBrainProjectResolver } from "./brainMeter";
import { startLensApprovals } from "./lensApprovals";
import { startLensClaimSync } from "./lensClaimSync";
import { teamIdentity } from "./teamIdentity";
import { RELAY_JOIN_EVENT, RELAY_ACCEPT_EVENT, RELAY_STOP_EVENT, type RelayJoinDetail, type RelayAcceptDetail } from "./relayJoin";
import { ensureInternetLink } from "./internetLink";
import { accountTeam, post as postTeamCard, setActiveOffer, stopSharing } from "./components/RelayConnect";
import {
  dismissTerminalMemoryPromptsForWindow,
  subscribeTerminalMemoryPromptVisibility,
  terminalMemoryPromptsVisible,
} from "./terminalMemoryPromptVisibility";
import { spawnedAgentTakesFocus } from "./agentSpawn";
import {
  projectForTerminalCwd,
  terminalAttachmentQueue,
} from "./terminalAttachmentQueue";
import { readRemoteThemeTokens } from "./remoteTheme";
import { useTabDrag } from "./tabDrag";
import * as prWatch from "./prWatchStore";
import { parsePrUrl } from "./provenance";
import * as clipboardStore from "./clipboardStore";
import { CollabManager, safeName } from "./collab";
import { ProjectView } from "./components/ProjectView";
import { TitleBar } from "./components/TitleBar";
import { useProjectIcons } from "./useProjectIcons";
import {
  FreezeOverlay,
  HibernationView,
  type WakeProgress,
} from "./components/HibernationView";
import {
  clearHibernation,
  hibernatedProjects,
  hibernationOf,
  isHibernating,
  wakeSteps,
  HIBERNATE_EVENT,
  HIBERNATED_EVENT,
  HIBERNATION_CHANGE_EVENT,
  type ProjectSnapshot,
} from "./hibernation";
import { ReleaseNotesToast, UpdateToast, NoticeToast } from "./components/Toast";
import { ProjectDialog } from "./components/ProjectDialog";
import { ProjectManager } from "./components/ProjectManager";
import { SettingsDialog } from "./components/SettingsDialog";
import { RemoteFileViewer } from "./components/RemoteFileViewer";
import { HelpDialog } from "./components/HelpDialog";
import { AskDialog } from "./components/AskDialog";
import { PlanGateHost } from "./components/PlanGateHost";
import { notePlanQuestionAnswered } from "./plans/planStore";
import { AboutDialog } from "./components/AboutDialog";
import { Dictation } from "./components/Dictation";
import { ShareDialogHost } from "./components/ShareDialog";
import { SessionDocHost } from "./sessionDoc/SessionDocView";
import { LiveRoomsHost } from "./liveSession/LiveRoomControls";
import { startLiveRooms } from "./liveSession/live";
import { registerSessionLauncher } from "./sessionDoc/launcher";
import { Companion } from "./components/Companion";
import { startCompanion, stopCompanion, subscribeCompanion } from "./companionSession";
import { slackConfirm, startCompanionReplies, startSlack } from "./slackLive";
import { remoteCompanionSnapshot } from "./remoteCompanion";
import { companionToolNames } from "./companionTools";
import {
  AGENT_CLIS_CHANGED_EVENT,
  CLI_INSTALLS_CHANGED_EVENT,
  checkDesktopClis,
  checkInstalledClis,
  nativeUpdateOffEnv,
  orderWithPins,
  remoteCliMetadata,
} from "./projects";
import { useCliAutoUpdater } from "./cliAutoUpdate";
import { TooltipLayer } from "./components/TooltipLayer";
import { Onboarding } from "./components/Onboarding";
import { BrainConnectHost } from "./components/BrainConnect";
import { openBrainConnect } from "./brainConnect";
import { Welcome } from "./components/Welcome";
import { Dialog } from "./components/Dialog";
import { DeskOverlay, SharingBanner } from "./components/RemoteDesktopView";
import { createDeskHydrationGate, createFrameBus, deskReducer, type DeskMode } from "./desk";
import { TerminalGovernorCard } from "./components/TerminalGovernorDialog";
import {
  terminalMemoryQuotaSummary,
} from "./terminalMemoryPressure";
import {
  beginGovernorPromptCooldown as addGovernorPromptCooldown,
  governorPromptEligible,
  pruneGovernorPromptCooldowns,
} from "./governorPrompt";
import { identifyAgent } from "./agentIdentity";
import { terminalDisplayName } from "./agentDisplayName";
import {
  subscribeTerminalLabels,
  terminalLabel,
  terminalLabelsVersion,
} from "./agentLifeRegistry";
import { shouldOnboard, markOnboarded } from "./onboarding";
import { isSelftest, setSelftestMode } from "./selftest/mode";
import { startBrowserWatchdog } from "./browserWatchdog";
import { activeView } from "./activeView";
import { startSpotIndexJob } from "./spotIndexJob";
import { useNoteReminders } from "./useNoteReminders";
import { loadZoom, setZoom, applyZoom, STEP } from "./zoom";
import { stopWorkspaceServers } from "./lsp/client";
import {
  hydrateTaskHistory,
  sweepStaleRuns,
  taskRuns,
} from "./taskHistory";
import {
  digitFromEvent,
  hintModifierOnly,
  useHeldModifier,
} from "./useHeldModifier";
import { commandHeld, matches, terminalOwnsCtrl } from "./shortcuts";
import {
  hostNoticeMessages,
  quitApp,
  readHostNotice,
  startQuitStopAll,
  type QuitStopAllAsk,
} from "./quitStopAll";
import { QuitStopAllDialog } from "./components/QuitStopAllDialog";
import { installByomWakeReconnect } from "./environments/live";
import {
  checkForUpdateAnyChannel,
  installUpdate,
  releaseInfoForVersion,
  releaseUrlFor,
  type UpdateAvailability,
  type UpdateInfo,
} from "./updater";
import { HOST_NEWER_EVENT, OWN_HOST_UPDATE_EVENT, type OwnHostUpdateDetail } from "./remoteExecution/ownHostUpdate";

/** Tell the hook helper which projects share context between their sessions.
 *  Every project is listed with its opt-in state, so turning sharing off
 *  actively revokes it rather than just omitting the entry. */
// Relay chat is persisted per-relay, keyed by the host's stable identity key
// (its Ed25519 pubkey) — not the ephemeral session id — so history survives
// restarts and re-associates with the same relay on reconnect. Capped, and
// scoped by relay so joining a different team never mixes transcripts.
const RELAY_CHAT_PREFIX = "canopy.relayChat:";
const governorAttentionKey = (id: number) => `governor-memory:${id}`;
const NO_DISMISSED_GOVERNOR_REQUESTS = new Set<string>();
/** One empty list, so a project with nothing joined keeps the same prop. */
const NO_SESSIONS: ForeignSession[] = [];
function loadRelayChat(label: string): ipc.RelayChatMsg[] {
  try {
    const raw = localStorage.getItem(RELAY_CHAT_PREFIX + label);
    return raw ? (JSON.parse(raw) as ipc.RelayChatMsg[]) : [];
  } catch {
    return [];
  }
}
function saveRelayChat(label: string, msgs: ipc.RelayChatMsg[]) {
  try {
    localStorage.setItem(
      RELAY_CHAT_PREFIX + label,
      JSON.stringify(msgs.slice(-500)),
    );
  } catch {
    // Storage full/blocked — history is a convenience, never fail over it.
  }
}

/** Agents posting in Teams chat (canopy_team_people / canopy_team_send).
 *  Window-wide like the team transports it sends through. */
const agentChat = createAgentChat({
  // The chat tab's sessions, seen through the slice agentChat uses.
  sessions: () =>
    liveTeamSessions().map((s) => ({
      team: s.team,
      user: s.user,
      members: () => s.members(),
      messages: () => s.getSnapshot().messages,
      send: (text: string, peer: string | null, ext?: MessageExtensions) => s.send(text, peer, [], ext),
    })),
  teamName,
  people: (teamId) => ipc.teamMembers(teamId),
});

/** Ops that answer without a project to answer about.
 *
 *  `ask` is a background agent's question, whose cwd may be a worktree Canopy
 *  does not track. The rest are the companion's: it runs in no project by
 *  design, and its whole job is the view across all of them. */
const PROJECTLESS_OPS = new Set([
  "ask",
  "confirm",
  "workspace",
  "workspace_git",
  "workspace_agents",
  "workspace_search",
  // The PR half of the companion's set. Every one of them addresses a repo by
  // the absolute path it was handed (checked against the workspace in
  // agentOps.ts), so the caller's own directory decides nothing — and requiring
  // one meant the companion could not enumerate a single project's pull
  // requests, `project` argument or not. `reviews` is the same question asked
  // of the whole workspace when the caller is in no project.
  "workspace_prs",
  "pr_details",
  "pr_action",
  "reviews",
  "start_session",
  "open_project",
  // Mesh jobs address workspaces and teammates by name, so where the caller
  // stands decides nothing.
  "mesh_targets",
  "mesh_submit",
  "mesh_message_cloud",
  // Teams chat names people and teams, never a place.
  "team_people",
  "team_send",
  // The machine channel works on the repository the caller's folder is a
  // checkout of, on whichever machine that is: a session on this computer
  // while the window is on a workspace is in none of the window's projects.
  "machine",
]);

/** Ticket for one companion-requested session launch, so the ProjectView that
 *  runs it answers the request that asked for it and not another. */
let sessionTicket = 0;
const nextSessionTicket = () => ++sessionTicket;

function publishScopes(state: WorkspaceState) {
  void ipc
    .setContextScopes(
      state.projects.map((p) => ({
        name: p.name,
        roots: p.components.map((c) => c.path),
        enabled: Boolean(p.shareContext),
      })),
    )
    .catch(() => {});
}

export default function App() {
  useEffect(() => startBackgroundTeams(), []);
  useEffect(() => startSystemOneSync(), []);
  useEffect(() => startRequestTasks(), []);
  useEffect(() => startWaitingOnYou(), []);
  // Tab stays inside whichever modal layer is open.
  useEffect(() => installModalFocusTrap(), []);
  // Live device streaming ships with the app: fetch its pinned tools once, in
  // the background, after startup has settled.
  useEffect(() => {
    const timer = setTimeout(() => {
      void import("./devices/deviceHub").then((m) => m.ensureDeviceHub());
    }, 15_000);
    return () => clearTimeout(timer);
  }, []);
  // Unread teammates' messages reach the bell and the OS, including while
  // working elsewhere in Canopy; the conversation being read stays quiet.
  useEffect(() => startTeamMessageNotifications(), []);
  const [ws, setWs] = useState<WorkspaceState>(emptyWorkspace);
  const [loaded, setLoaded] = useState(false);
  const [workspaceLoadError, setWorkspaceLoadError] = useState<string | null>(null);
  const [workspaceLoadAttempt, setWorkspaceLoadAttempt] = useState(0);
  const [dialog, setDialog] = useState<
    { mode: "new"; cloneUrl?: string } | { mode: "edit"; project: Project } | null
  >(null);
  const [agentEvents, setAgentEvents] = useState<AgentEventEntry[]>([]);
  // Pending cards the user waved away. Session-scoped on purpose: a dismissed
  // card is "seen", not "never tell me again". Held here (not in the panel)
  // because the project-tab badges count from the same derived list.
  const [dismissedPending, setDismissedPending] = useState<Set<string>>(
    new Set(),
  );
  const [manager, setManager] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState<null | {
    tab?: import("./components/SettingsDialog").SettingsTab;
  }>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  // "Quit and Stop All…" asking first, because agents are running (or
  // reporting that stopping failed).
  const [quitStopAll, setQuitStopAll] = useState<QuitStopAllAsk | null>(null);
  const quitStopAllOpen = useRef(false);
  quitStopAllOpen.current = quitStopAll !== null;
  // First-run walkthrough. Seeded once, after the workspace has loaded, so a
  // fresh install lands on the welcome flow while returning users never see it.
  const [onboarding, setOnboarding] = useState(false);
  // One delete confirm for every entry point (manager, Welcome) — deleting a
  // project was a bare single click before, one misclick from losing a setup.
  const [confirmDelete, setConfirmDelete] = useState<Project | null>(null);
  const [confirmClose, setConfirmClose] = useState<Project | null>(null);
  const [hookPath, setHookPath] = useState<string | null>(null);
  const [zen, setZen] = useState(false);
  // Transient "110%" chip shown for ~1s after a zoom change, then cleared.
  const [zoomPct, setZoomPct] = useState<number | null>(null);
  const zoomHideTimer = useRef<number | null>(null);
  // Host memory pressure (0 fine / 1 warn / 2 critical). Non-null while the
  // user should shed load — cleared by Dismiss or an "ok" reading.
  const [memPressure, setMemPressure] = useState<ipc.MemoryPressure | null>(null);
  const [terminalGovernor, setTerminalGovernor] =
    useState<ipc.TerminalGovernorSnapshot | null>(null);
  const [terminalQuotaGroupsByProject, setTerminalQuotaGroupsByProject] =
    useState<Record<string, number[][]>>({});
  const onTerminalQuotaGroupsChange = useCallback(
    (projectId: string, groups: number[][]) => {
      setTerminalQuotaGroupsByProject((current) => {
        if (JSON.stringify(current[projectId] ?? []) === JSON.stringify(groups)) {
          return current;
        }
        return { ...current, [projectId]: groups };
      });
    },
    [],
  );
  const [governorBusy, setGovernorBusy] = useState(false);
  const [governorError, setGovernorError] = useState<string | null>(null);
  const [activeGovernorRequestId, setActiveGovernorRequestId] =
    useState<string | null>(null);
  const [governorPromptCooldowns, setGovernorPromptCooldowns] = useState<
    Record<number, number>
  >({});
  const beginGovernorPromptCooldown = useCallback((id: number) => {
    setGovernorPromptCooldowns((current) =>
      addGovernorPromptCooldown(current, id, Date.now()),
    );
  }, []);
  useEffect(() => {
    const expiries = Object.values(governorPromptCooldowns);
    if (expiries.length === 0) return;
    const nextExpiry = Math.min(...expiries);
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setGovernorPromptCooldowns((current) =>
        pruneGovernorPromptCooldowns(current, now),
      );
    }, Math.max(0, nextExpiry - Date.now()) + 20);
    return () => window.clearTimeout(timer);
  }, [governorPromptCooldowns]);
  const quotaGroupByPty = useMemo(() => {
    const groups = new Map<number, number[]>();
    for (const projectGroups of Object.values(terminalQuotaGroupsByProject)) {
      for (const projectGroup of projectGroups) {
        for (const id of projectGroup) groups.set(id, projectGroup);
      }
    }
    return groups;
  }, [terminalQuotaGroupsByProject]);
  const quotaMembersFor = useCallback(
    (id: number) => {
      const ids = quotaGroupByPty.get(id) ?? [id];
      const byId = new Map(
        (terminalGovernor?.sessions ?? []).map((status) => [status.id, status]),
      );
      return ids.flatMap((memberId) => {
        const status = byId.get(memberId);
        return status ? [status] : [];
      });
    },
    [quotaGroupByPty, terminalGovernor],
  );
  const showTerminalMemoryPrompts = useSyncExternalStore(
    subscribeTerminalMemoryPromptVisibility,
    terminalMemoryPromptsVisible,
    () => true,
  );
  const pendingGovernor = showTerminalMemoryPrompts
    ? terminalGovernor?.sessions.find((session) => {
        if (!governorPromptEligible(
          session,
          NO_DISMISSED_GOVERNOR_REQUESTS,
          governorPromptCooldowns,
          activeGovernorRequestId,
          Date.now(),
        )) return false;
        return quotaMembersFor(session.id).length > 0;
      })
    : undefined;
  const pendingGovernorMembers = pendingGovernor
    ? quotaMembersFor(pendingGovernor.id)
    : [];
  const pendingGovernorQuota = pendingGovernor
    ? terminalMemoryQuotaSummary(pendingGovernorMembers, "over_allowance")
    : null;
  const pendingGovernorId = pendingGovernor?.id;
  const pendingGovernorRequestId = pendingGovernor?.grant_request?.request_id;
  const [pendingGovernorSessions, setPendingGovernorSessions] =
    useState<ipc.SessionStats[]>([]);
  const pendingGovernorTargetSession = pendingGovernorSessions.find(
    (session) => session.id === pendingGovernorId,
  );
  useSyncExternalStore(subscribeTerminalLabels, terminalLabelsVersion);
  const pendingGovernorTargetTitle =
    pendingGovernorId != null ? terminalLabel(pendingGovernorId) : undefined;
  const pendingGovernorMemberIds = pendingGovernorMembers
    .map((member) => member.id)
    .join(",");
  useEffect(() => {
    if (pendingGovernorId == null || !pendingGovernorRequestId) return;
    const terminalName = terminalDisplayName({
      id: pendingGovernorId,
      title: pendingGovernorTargetTitle,
      name: pendingGovernorTargetSession?.name,
      agent: identifyAgent(pendingGovernorTargetSession?.agent_hint) != null,
    });
    const attentionId = postAttention({
      kind: "question",
      tone: "warn",
      title: `${terminalName} needs a memory decision`,
      body: `Current use is ${fmtBytes(pendingGovernorQuota?.current_bytes ?? 0)} against the current ${fmtBytes(pendingGovernorQuota?.allowance_bytes ?? 0)} allowance. This platform remains monitor-only unless its capability says otherwise.`,
      source: "app",
      where: {
        kind: "terminal",
        ptyId: pendingGovernorId,
        path: pendingGovernorTargetSession?.cwd,
      },
      dedupeKey: governorAttentionKey(pendingGovernorId),
    });
    // The actionable card below is this question's live renderer. Keep the
    // durable item in Notifications without rendering a duplicate toast.
    dismissToast(attentionId);
    if (activeGovernorRequestId === pendingGovernorRequestId) return;
    setActiveGovernorRequestId(pendingGovernorRequestId);
    beginGovernorPromptCooldown(pendingGovernorId);
  }, [
    activeGovernorRequestId,
    beginGovernorPromptCooldown,
    pendingGovernorId,
    pendingGovernorRequestId,
    pendingGovernorQuota?.allowance_bytes,
    pendingGovernorQuota?.current_bytes,
    pendingGovernorTargetSession?.agent_hint,
    pendingGovernorTargetSession?.cwd,
    pendingGovernorTargetSession?.name,
    pendingGovernorTargetTitle,
  ]);
  useEffect(() => {
    if (showTerminalMemoryPrompts) return;
    setActiveGovernorRequestId(null);
    for (const item of attentionItems()) {
      if (
        item.resolvedAt == null &&
        item.dedupeKey?.startsWith("governor-memory:")
      ) {
        resolveAttentionByKey(item.dedupeKey, "withdrawn");
      }
    }
  }, [showTerminalMemoryPrompts]);
  useEffect(() => {
    for (const item of attentionItems()) {
      const rawId = item.dedupeKey?.match(/^governor-memory:(\d+)$/)?.[1];
      if (!rawId || item.resolvedAt != null) continue;
      const members = quotaMembersFor(Number(rawId));
      const owner = members.find((member) => member.id === Number(rawId));
      if (
        owner == null ||
        owner.state !== "over_allowance" ||
        owner.grant_request == null
      ) {
        resolveAttentionByKey(item.dedupeKey!, "withdrawn");
      }
    }
  }, [quotaMembersFor, terminalGovernor]);
  useEffect(() => {
    if (pendingGovernorId == null) {
      setPendingGovernorSessions([]);
      return;
    }
    const ids = new Set(
      pendingGovernorMemberIds.split(",").filter(Boolean).map(Number),
    );
    const select = (sessions: ipc.SessionStats[]) => {
      setPendingGovernorSessions(sessions.filter((session) => ids.has(session.id)));
    };
    void ipc.ptyStats().then(select).catch(() => {});
    let cancelled = false;
    let un: (() => void) | undefined;
    void ipc.onPtyStats(select).then((stop) => {
      if (cancelled) stop();
      else un = stop;
    });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [pendingGovernorId, pendingGovernorMemberIds]);
  // Everything that has asked for the user's attention (attention.ts). One
  // queue, one urgency model, one rule for when something leaves the app for
  // the OS — replacing a single-slot toast that the next caller overwrote, and
  // eight call sites that each decided for themselves whether to raise a
  // native banner and what to call it.
  const attention = useAttention();
  const notificationPopupsEnabled = useSyncExternalStore(
    subscribeSettings,
    () => getSettings().notificationPopupsEnabled,
    () => true,
  );
  const refreshTerminalGovernor = useCallback(() => {
    return ipc
      .terminalGovernorStatus()
      .then(setTerminalGovernor)
      .catch(() => {});
  }, []);
  /** Which project a path belongs to, as the `projectId` / `projectName` pair
   *  every posted item carries. The name is stamped in rather than looked up
   *  later, like TaskRun.projectName: the history outlives the project being
   *  closed or renamed, and an id alone tells the reader nothing.
   *
   *  Most specific component root wins, so a path inside a nested component
   *  lands in the project that owns it rather than an ancestor containing it. */
  const projectIdentity = useCallback(
    (path: string | undefined): { projectId?: string; projectName?: string } => {
      if (!path) return {};
      const norm = (p: string) => p.replace(/\/+$/, "");
      const match = (c: string) => {
        let best: Project | undefined;
        let bestLen = -1;
        for (const p of wsRef.current.projects) {
          for (const comp of p.components) {
            const r = norm(comp.path);
            if (r && (c === r || c.startsWith(r + "/")) && r.length > bestLen) {
              bestLen = r.length;
              best = p;
            }
          }
        }
        return best ? { projectId: best.id, projectName: best.name } : {};
      };
      const c = norm(path);
      const direct = match(c);
      if (direct.projectId) return direct;
      // A worktree checkout lives beside its repo as `<repo>-wt-…` — outside
      // every component root, but unmistakably that repo's work. This is why a
      // review task's "Task done" arrived with no project on it.
      const folded = c.replace(/-wt-[^/]*/, "");
      return folded !== c ? match(folded) : {};
    },
    [],
  );
  // Note reminders that have come due, in any project — including ones a
  // launchd job already put on screen while Canopy was closed. Named here
  // rather than inside the hook because only App holds the workspace, and a
  // banner with no project on it is the thing deepLinks.ts exists to end.
  const projectNameFor = useCallback(
    (id: string) => wsRef.current.projects.find((p) => p.id === id)?.name,
    [],
  );
  useNoteReminders(projectNameFor);
  // Settings → Agents → "Keep agent CLIs up to date" (cliAutoUpdate.ts).
  useCliAutoUpdater();
  // The `Notify` seam, threaded through nearly every component. The opts bag
  // is how a plain notice stops being anonymous: a caller names the project it
  // speaks for (by id or by any path inside it) and where a click should land,
  // and the item posted here carries both — instead of every notice arriving
  // as "Canopy said a thing, somewhere". A caller that is asking rather than
  // announcing still calls `postAttention` directly.
  const notify = useCallback<Notify>(
    (text, kind = "info", opts) => {
      const identity = opts?.projectId
        ? {
            projectId: opts.projectId,
            projectName: projectNameFor(opts.projectId),
          }
        : projectIdentity(opts?.path);
      // An error shown to the person is kept in the error log as well: the
      // toast goes away, and the log is what is left to read afterwards.
      if (kind === "error") void ipc.jsLog("warn", `notice: ${text}${opts?.body ? ` — ${opts.body}` : ""}`);
      void postAttention({
        kind: "fyi",
        tone: kind,
        title: text,
        source: "app",
        ...identity,
        ...(opts?.body ? { body: opts.body } : {}),
        ...(opts?.where ? { where: opts.where } : {}),
        ...(opts?.dedupe ? { dedupeKey: opts.dedupe } : {}),
      });
    },
    [projectIdentity, projectNameFor],
  );
  useEffect(() => {
    let cancelled = false;
    void ipc.watchdogIncidents().then((incidents) => {
      if (cancelled) return;
      const seen = sessionStorage.getItem(RECOVERY_NOTICE_SESSION_KEY);
      const recovery = rendererRecoveryNotice(incidents, seen);
      if (!recovery) return;
      sessionStorage.setItem(RECOVERY_NOTICE_SESSION_KEY, recovery.key);
      notify(recovery.title, "info", {
        body: recovery.body,
        dedupe: recovery.key,
      });
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [notify]);
  // Once per launch: terminals that fell back in-process (they end on Quit),
  // or earlier ones that could not be restored. Silent when there is nothing.
  useEffect(() => {
    let cancelled = false;
    void readHostNotice()
      .then((notice) => {
        if (cancelled) return;
        for (const [title, body, key] of hostNoticeMessages(notice)) {
          notify(title, "info", { body, dedupe: key });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [notify]);
  // A workspace host older than this app is shown as the workspace update
  // notice (WorkspaceSelector → WorkspaceUpdateNotice), not as an error.
  // A micro-task in flight when Canopy last quit has no terminal to come back
  // to — its tab is ephemeral and never restored — so it can never report.
  // Settle those before anything new is recorded, or they stay "running"
  // forever: hidden from the history tab, still holding one of its slots.
  useEffect(() => {
    void Promise.all([hydrateTaskHistory(), ipc.launchId()]).then(
      ([, instance]) => sweepStaleRuns(instance),
    );
    // Its question goes with it, and so does every other question that was
    // waiting on a process rather than on a fact. A micro-task's pty and an
    // agent's session both died with the last launch, so nothing can answer
    // them; left alone they sit in the waiting count for good — a stall that
    // outlives the thing that stalled, which is a worse lie than no
    // notification at all. Anything still genuinely pending is re-posted
    // within the first tick by the bridge, off the live hook stream.
    for (const item of attentionItems()) {
      const key = item.dedupeKey;
      if (!isOutstanding(item) || !key) continue;
      if (key.startsWith("task:") || key.startsWith("agent:"))
        resolveAttentionByKey(key, "withdrawn");
    }
  }, []);

  // Resource decisions are Rust-owned and rare. Subscribe to state changes
  // rather than mirroring the 2s process scan in App; the prompt asks before a
  // one-session allowance is raised and remains honest when the platform has
  // measurement but no proven hard boundary.
  useEffect(() => {
    let unGovernor: (() => void) | undefined;
    refreshTerminalGovernor();
    void ipc.onTerminalGovernor(() => refreshTerminalGovernor()).then((un) => {
      unGovernor = un;
    });
    return () => unGovernor?.();
  }, [refreshTerminalGovernor]);
  // The one place anything leaves the app for the OS.
  //
  // Was `if (document.hasFocus()) return;` copied into every call site that
  // wanted a banner, each with its own hand-written title. Now the decision is
  // `shouldReachOS` (attention.ts) and the strings come from the item, so a new
  // caller gets routing and a deep-linked click by posting — not by remembering
  // to also call something.
  //
  // `createOsBridge` keys on ids already considered: a question re-derived from
  // a hook event stream updates its item in place and must not re-notify each
  // time, and what the store held at launch was announced by the launch that
  // posted it.
  const osBridge = useRef<ReturnType<typeof createOsBridge> | null>(null);
  useEffect(() => {
    osBridge.current ??= createOsBridge(attention);
    const send = osBridge.current(attention, {
      enabled: notificationPopupsEnabled,
      focused: document.hasFocus(),
    });
    for (const item of send) {
      const { title, body } = osPayload(item);
      void ipc
        .notifyNative(
          title,
          body,
          // `targetOf`, not `item.where`: the banner's link is all a click on
          // it will ever have — it goes out to the OS as a string and comes
          // back through the parser — so the project the item names has to be
          // written into it before it leaves.
          formatDeepLink(targetOf(item) ?? { kind: "app" }),
        )
        // Notifications are a garnish — never fail anything over them.
        .catch(() => {});
    }
  }, [attention, notificationPopupsEnabled]);
  // Toasts fade on a clock the store knows nothing about, so a tick drives the
  // re-render that retires them. Only while something is actually on screen:
  // an idle app should not hold a repeating timer for an empty overlay. The
  // list itself is built further down, once the dialogs that may already be
  // showing one of these questions are in scope — see `askedInDialog`.
  const [toastTick, setToastTick] = useState(0);
  // Team relay: one socket per app, so the state lives here and every
  // ProjectView renders the same picture. Chat keeps a rolling transcript
  // (received + our own sends); the inbox holds commands awaiting action.
  const [relayStatus, setRelayStatus] = useState<ipc.RelayStatus>({
    role: "off",
    code: null,
    port: null,
    ips: [],
    addr: null,
    self_id: null,
    name: null,
    visibility: null,
    public_ip: null,
    members: [],
  });
  const [relayChat, setRelayChat] = useState<ipc.RelayChatMsg[]>([]);
  const [relayInbox, setRelayInbox] = useState<ipc.RelayCommandMsg[]>([]);
  const [relayTransfers, setRelayTransfers] = useState<
    import("./types").RelayTransfer[]
  >([]);
  // The agent-facing ops read the inbox from an event handler that outlives any
  // one render, so they read it through a ref.
  const relayInboxRef = useRef(relayInbox);
  relayInboxRef.current = relayInbox;
  /** A question an agent put to the user (canopy_ask_user), held until they
   *  answer — the agent's tool call is parked on the other end of `resolve`. */
  const [askQueue, setAskQueue] = useState<
    Array<{
      id: number;
      /** The channel item this question posted, so answering resolves it rather
       *  than leaving it in the waiting count for good. */
      attentionId: string;
      question: string;
      options: string[];
      resolve: (answer: string) => void;
    }>
  >([]);
  /** One dialog at a time, in the order asked. A second question used to
   *  replace the first, whose agent then waited on an answer nobody could
   *  give; with machines asking for consent too, that is no longer rare. */
  const ask = askQueue[0] ?? null;
  // Agents on another machine reach this window through that machine's relay
  // (machines/agentRelay.ts): what they ask of the machine channel is carried
  // out here, the one place connected to every machine. Agents on this
  // computer come through the app's own bridge instead (`agent:ui` below).
  const relayAskSeq = useRef(0);
  useEffect(() => {
    const relays = new AgentRelays({
      handle: (op, source) =>
        handleMachineOp(
          { kind: op.machineOp, args: op.machineArgs, originId: source.id, cwd: op.cwd },
          (question, options) =>
            new Promise<string>((resolve) => {
              const attentionId = postAttention({
                kind: "question",
                tone: "info",
                title: question,
                body: `An agent on ${source.name} is asking`,
                source: "agent",
                ...projectIdentity(op.cwd),
                where: { kind: "project", path: op.cwd },
              });
              // Negative, so it can never be taken for one of the bridge's own.
              const id = -++relayAskSeq.current;
              setAskQueue((queue) => [...queue, { id, attentionId, question, options, resolve }]);
            }),
        ),
    });
    let cancelled = false;
    const refresh = () => {
      void relaySources()
        .then((sources) => {
          if (!cancelled) relays.set(sources);
        })
        .catch(() => {});
    };
    refresh();
    const off = liveEnvironments.subscribe(refresh);
    return () => {
      cancelled = true;
      off();
      relays.stop();
    };
  }, [projectIdentity]);
  // Android devices on the machines this window is connected to join this
  // computer's adb, so the Device tab and agents see them (devices/remoteAndroid.ts).
  useEffect(() => (isTauri() ? startRemoteAndroid() : undefined), []);
  const relayIntentional = useRef(false);
  const prevRelayRole = useRef(relayStatus.role);
  useEffect(() => {
    const was = prevRelayRole.current;
    const now = relayStatus.role;
    prevRelayRole.current = now;
    if ((was === "host" || was === "client") && now === "off") {
      if (relayIntentional.current) {
        relayIntentional.current = false;
      } else {
        postAttention({
          kind: "fyi",
          tone: "error",
          title: "Disconnected from the team relay.",
          source: "team",
          where: { kind: "panel", panel: "team" },
        });
      }
    }
  }, [relayStatus.role]);
  // Live editing. The manager is a plain mutable object deliberately kept out
  // of React state — it holds Monaco models and per-keystroke session state,
  // neither of which survives being copied. `collabTick` is how a change in it
  // reaches the render tree.
  const collab = useRef<CollabManager | null>(null);
  if (!collab.current) collab.current = new CollabManager();
  // Narrowed once here: the useMemo below can't see the control-flow guard.
  const collabMgr = collab.current;
  const [collabTick, setCollabTick] = useState(0);
  // Remote desktop: one session at a time, owned here so the single relay
  // subscription feeds it. Frames go to a bus, not state.
  const [desk, dispatchDesk] = useReducer(deskReducer, null);
  const deskFrames = useMemo(() => createFrameBus(), []);
  const deskAttentionQuestions = useRef(new Map<string, string>());
  const deskAttentionAnnouncements = useRef(new Set<string>());
  // The relay we're persisting chat under = the host's stable identity key.
  // Null when off, so the persist effect never writes an empty transcript.
  const relayChatLabel = useRef<string | null>(null);
  // Hydrate the transcript when we (re)join a relay; drop the label when off.
  useEffect(() => {
    const label = relayStatus.members.find((m) => m.is_host)?.key ?? null;
    if (label && label !== relayChatLabel.current) {
      relayChatLabel.current = label;
      setRelayChat(loadRelayChat(label));
    } else if (!label) {
      relayChatLabel.current = null;
    }
  }, [relayStatus]);
  // The collab manager follows the relay's lifecycle: it needs our member id to
  // recognise its own operations coming back, and every session is over the
  // moment the relay is. Members who vanish take their carets with them —
  // otherwise a caret sits on a line forever after its owner closed the lid.
  const seenMembers = useRef<string[]>([]);
  useEffect(() => {
    const mgr = collab.current!;
    if (relayStatus.role === "off") {
      seenMembers.current = [];
      mgr.reset();
      setCollabTick((n) => n + 1);
      return;
    }
    if (relayStatus.self_id) mgr.setSelf(relayStatus.self_id);
    const now = relayStatus.members.map((m) => m.id);
    for (const gone of seenMembers.current.filter((id) => !now.includes(id))) {
      mgr.dropMember(gone);
    }
    seenMembers.current = now;
  }, [relayStatus]);

  // A session opening or closing (ours or a guest's) has no relay frame of its
  // own on the local side, so the manager pokes us to re-read `activeCount` for
  // the global collaborating indicator.
  useEffect(() => {
    const mgr = collab.current!;
    mgr.onChange = () => setCollabTick((n) => n + 1);
    // Owner side of project sharing: list the shared root's files as paths
    // relative to it — an absolute path never crosses the wire (COLLAB-1).
    mgr.onListProject = async (root) => {
      const prefix = root.endsWith("/") ? root : `${root}/`;
      const abs = await ipc.fsListFiles([root]);
      return abs
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length));
    };
    mgr.onProjectOffer = (doc) => {
      const o = mgr.projectOffers.get(doc);
      if (!o) return;
      const what = `${o.fromName} wants to share their project "${o.name}" with you`;
      // An FYI, though it reads like a question: an offer is accepted or
      // declined in the Team panel, and nothing here is told which happened.
      // A question that can never be resolved would sit in the waiting count
      // for good, which is worse than one that fades — so it stays an FYI
      // until the offer has a settle path to hang a `resolveAttention` on.
      postAttention({
        kind: "fyi",
        tone: "info",
        title: what,
        body: "See the Team panel",
        source: "team",
        where: { kind: "panel", panel: "team" },
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist as it grows. The length guard means clearing the in-memory view on
  // disconnect can't wipe the stored history.
  useEffect(() => {
    if (relayChatLabel.current && relayChat.length > 0) {
      saveRelayChat(relayChatLabel.current, relayChat);
    }
  }, [relayChat]);
  // Which conversation is on screen (null = team chat, undefined = none) —
  // a toast for a message the user is already reading is noise.
  const activeChatRef = useRef<string | null | undefined>(undefined);
  // Per-conversation "last read" timestamps, so the Team panel can show how
  // many messages each member (and the everyone channel) has waiting. Keyed by
  // convoKey: "" for the team channel, the member id for a DM. A message counts
  // as unread when it postdates the last time that conversation was on screen.
  const [chatSeen, setChatSeen] = useState<Record<string, number>>({});
  const markSeen = useCallback((peer: string | null) => {
    const key = peer ?? "";
    setChatSeen((s) => ({ ...s, [key]: Date.now() }));
  }, []);
  const [updateAvail, setUpdateAvail] = useState<UpdateAvailability>(null);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [releaseNotes, setReleaseNotes] = useState<UpdateInfo | null>(null);
  // "Later" mutes that version for this run; the next launch may ask again.
  const dismissedUpdate = useRef<string | null>(null);

  const wsRef = useRef(ws);
  wsRef.current = ws;
  // Spend & outcomes (src/outcomes): per-session spend records, session
  // budgets (warn at 80%, pause at 100%) and the outcome ledger. Installed
  // once; reads projects through refs at call time.
  const projectIdentityRef = useRef(projectIdentity);
  projectIdentityRef.current = projectIdentity;
  useEffect(() => {
    const projectFor = (cwd: string) => {
      const p = projectIdentityRef.current(cwd);
      return p.projectId ? { id: p.projectId, name: p.projectName ?? "" } : null;
    };
    // Canopy's own brain spend is recorded per project too (brainMeter.ts).
    setBrainProjectResolver(projectFor);
    const stop = installOutcomes({
      projectFor,
      isPrototype: (cwd) => {
        const id = projectIdentityRef.current(cwd).projectId;
        return projectLens(wsRef.current.projects.find((p) => p.id === id)) === "builder";
      },
    });
    return () => {
      stop();
      setBrainProjectResolver(null);
    };
  }, []);
  // Mesh jobs across workspaces, this account's machines and teammates
  // (meshJobs.ts). One coordinator for the window's lifetime: it holds the
  // approval inbox and which runs report back to which submitter, and every
  // input it reads goes through a ref so it never needs rebuilding.
  const meshJobsRef = useRef<MeshJobs | null>(null);
  meshJobsRef.current ??= createMeshJobs({
    workspaces: () => wsRef.current.projects.map((p) => ({ name: p.name })),
    // Declared further down; read at call time, long after the first render.
    start: (req) => startSessionRef.current(req),
    // Every project component and its checkout's origin, so a job from another
    // machine lands in the checkout of its repository (jobScope.ts).
    checkouts: () => projectCheckouts(wsRef.current.projects),
    sessions: liveTeamSessions,
    teamName,
    report: ipc.meshJobUpdate,
    post: postAttention,
    resolve: resolveAttention,
    now: Date.now,
    newId: () => crypto.randomUUID(),
    // Every machine work can go to: the account's cloud workspaces and the
    // person's own canopy-host machines alike (machines/inventory.ts).
    cloudWorkspaces: () => peekMachines().map((m) => ({ id: m.id, name: m.name, state: m.state })),
    // The list is otherwise filled only when a workspace panel opens; agents
    // asking where work can go must not depend on that.
    refreshCloudWorkspaces: async () => {
      // Own machines are read from this computer, signed in or not.
      await savedMachines().catch(() => undefined);
      const cached = peekWorkspaceList() ?? (await restoreWorkspaceList());
      if (!cached || Date.now() - cached.at > 60_000) await refreshWorkspaceList();
    },
    remoteJobs: localRemoteJobs(),
    remoteMessages: localRemoteMessages(),
    inboxStore: localIncomingJobs(),
    reportReply: ipc.meshRelayReply,
  });
  const meshJobs = meshJobsRef.current;
  useEffect(() => {
    // Jobs left waiting by the last session come back; a notification whose
    // job didn't (saved before jobs were) is withdrawn rather than left
    // pointing at nothing.
    const waiting = meshJobs.restore();
    for (const item of attentionItems()) {
      const key = item.dedupeKey;
      if (key?.startsWith("mesh-job:") && isOutstanding(item) && !waiting.has(key.slice("mesh-job:".length))) {
        resolveAttentionByKey(key, "withdrawn");
      }
    }
  }, [meshJobs]);
  useEffect(() => subscribeTeamJobs((event) => meshJobs.receive(event)), [meshJobs]);
  // Every agent knows what every other agent just did (src/awareness): one
  // engine for the window, on every agent turn end. The board asks the mesh
  // coordinator who is running in the cloud workspaces.
  useEffect(() => {
    setCloudRosterProvider(async () =>
      (await meshJobs.targets()).cloudWorkspaces.map((w) => ({
        id: w.id,
        name: w.name,
        online: w.online,
        agents:
          w.agents?.map((a) => ({
            ptyId: a.ptyId,
            name: a.name,
            agent: a.agent,
            task: a.status?.title ?? a.task,
            repo: a.repo ?? null,
            root: a.root ?? null,
            files: a.files ?? [],
          })) ?? null,
        ...("note" in w && w.note ? { note: w.note } : {}),
      })),
    );
    // Awareness notes for agents in other cloud workspaces travel as mesh
    // messages through each workspace's service.
    setCloudNoteSender(async (workspace, ptyId, text) =>
      (await meshJobs.message({ workspace, ptyId, text, fromName: "Canopy workspace" })).messageId,
    );
    const stop = startAwareness({
      roots: () => wsRef.current.projects.flatMap((p) => p.components.map((c) => c.path)),
      currentWorkspace: () => (isWorkspaceHost() ? (activeWorkspace()?.connection.workspaceId ?? null) : null),
    });
    // Builder-lens steps and their summaries (src/lensSteps.ts), and owners'
    // answers to layer approvals (src/lensApprovals.ts): app-wide, so neither
    // depends on a panel being open.
    const stopSteps = startLensSteps({
      roots: () =>
        wsRef.current.projects.flatMap((p) => {
          const builder = projectLens(p) === "builder" ? builderRoot(p) : null;
          return p.components.map((c) => ({ root: c.path, builder: c.path === builder }));
        }),
    });
    const stopApprovals = startLensApprovals();
    // Layer claims shared with the team, so every teammate enforces them.
    const stopClaims = startLensClaimSync({
      roots: () => wsRef.current.projects.flatMap((p) => p.components.map((c) => c.path)),
    });
    // Who is signed in, early: terminals carry it (ipc.ts withMember) so a
    // layer owner's own agents pass their layer's gate.
    void teamIdentity();
    return () => {
      stop();
      stopSteps();
      stopApprovals();
      stopClaims();
      setCloudRosterProvider(null);
      setCloudNoteSender(null);
    };
  }, [meshJobs]);
  // A cloud workspace keeps Rules and agent hooks in step with
  // this computer on every connect (remoteExecution/cloudSync.ts).
  const cloudWorkspace = isWorkspaceHost();
  useEffect(
    () => startCloudSync(() => wsRef.current.projects.flatMap((p) => p.components.map((c) => c.path))),
    [],
  );
  // One press can reach us from both the menu accelerator and the webview key
  // handler; without this they'd cancel each other and focus mode would look
  // stuck. First one wins, the echo inside the window is ignored.
  // Shared by the File menu and the `canopy <dir>` CLI path.
  const openDirAsProject = useCallback(async (dir: string) => {
    // Reuse a project already pointing at this folder instead of duplicating it.
    const existing = wsRef.current.projects.find((p) =>
      p.components.some((c) => c.path === dir),
    );
    if (existing) {
      await openProjectRef.current(existing.id);
      return;
    }
    const name = dir.split(/[\\/]/).pop() || dir;
    await saveProjectRef.current({
      id: newProjectId(),
      name,
      components: [{ id: newComponentId(), label: name, path: dir, commands: [] }],
      vibe: initialLensConfig(defaultLens()),
    });
  }, []);

  // File menu. The workspace already auto-persists to
  // ~/.canopy/projects.json — these are explicit open/export on top.
  const openProjectFromDisk = useCallback(async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const dir = await open({ directory: true, title: "Open project folder" });
    if (typeof dir !== "string") return;
    await openDirAsProject(dir);
  }, [openDirAsProject]);

  const saveProjectAs = useCallback(async () => {
    const state = wsRef.current;
    const project = state.projects.find((p) => p.id === state.activeId);
    if (!project) return;
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      title: "Save project",
      defaultPath: `${project.name}.canopy-project.json`,
      filters: [{ name: "canopy project", extensions: ["json"] }],
    });
    if (!path) return;
    await exportProject(path, project).catch((e) => notify(String(e), "error"));
  }, []);

  const saveWorkspaceAs = useCallback(async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      title: "Save workspace",
      defaultPath: "workspace.canopy.json",
      filters: [{ name: "canopy workspace", extensions: ["json"] }],
    });
    if (!path) return;
    await exportWorkspace(path, wsRef.current).catch((e) =>
      notify(String(e), "error"),
    );
  }, []);

  const openWorkspaceFile = useCallback(async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({
      title: "Open workspace or project",
      filters: [{ name: "canopy", extensions: ["json"] }],
    });
    if (typeof path !== "string") return;
    let file: { projects: Project[]; openIds: string[] };
    try {
      file = await importFile(path);
    } catch (err) {
      notify(String(err instanceof Error ? err.message : err), "error");
      return;
    }
    // Merge rather than replace: importing a workspace must never silently
    // discard projects the user already has. Same id = same project, updated.
    const state = wsRef.current;
    const byId = new Map(state.projects.map((p) => [p.id, p]));
    for (const p of file.projects) byId.set(p.id, p);
    const projects = [...byId.values()];
    const openIds = [...new Set([...state.openIds, ...file.openIds])];
    for (const id of file.openIds) {
      const project = projects.find((p) => p.id === id);
      for (const c of project?.components ?? []) {
        await ipc.workspaceAdd(c.path).catch(() => {});
      }
    }
    wsRef.current = { ...state, projects, openIds };
    updateRef.current({
      projects,
      openIds,
      activeId: file.openIds[0] ?? state.activeId,
    });
  }, []);

  const lastZenToggle = useRef(0);
  const toggleZen = useCallback((_source: string) => {
    const now = Date.now();
    if (now - lastZenToggle.current < 250) return;
    lastZenToggle.current = now;
    setZen((v) => !v);
  }, []);
  // menu handler is registered before these are defined
  const closeProjectRef = useRef<(id: string) => Promise<void>>(async () => {});
  const openProjectRef = useRef<(id: string) => Promise<void>>(async () => {});
  /** Open a project because something wants to happen *in* it — an agent
   *  action, a PR handed over from the inbox, a PTY spawned from the phone.
   *  Unlike a plain open, this wakes a hibernating project: there is no
   *  ProjectView behind the frost to receive the event, and dropping it
   *  silently is worse than deciding the project is needed now. */
  const openForActionRef = useRef<(id: string) => Promise<void>>(
    async () => {},
  );
  const saveProjectRef = useRef<(p: Project) => Promise<void>>(async () => {});
  const updateRef = useRef<(patch: Partial<WorkspaceState>) => void>(() => {});

  /** A file the OS or `canopy <file>[:line[:col]]` handed over (cli.rs). It
   *  opens in the project that contains it. A file outside every project opens
   *  in the project in front: cli.rs has already let the editor read and write
   *  that one file, and nothing else next to it. */
  const openFileTarget = useCallback(
    async (target: { path: string; line?: number; column?: number }) => {
      const norm = (p: string) => p.replace(/[\\/]+$/, "");
      const containing = () => {
        const path = norm(target.path);
        let bestId: string | undefined;
        let bestLen = -1;
        for (const p of wsRef.current.projects) {
          for (const c of p.components) {
            const root = norm(c.path);
            if (
              root &&
              (path.startsWith(root + "/") || path.startsWith(root + "\\")) &&
              root.length > bestLen
            ) {
              bestLen = root.length;
              bestId = p.id;
            }
          }
        }
        return bestId;
      };
      const front = () => {
        const state = wsRef.current;
        if (state.activeId && state.openIds.includes(state.activeId)) {
          return state.activeId;
        }
        return state.openIds[0] ?? state.projects[0]?.id;
      };
      let projectId: string | undefined = containing() ?? front();
      // First run, nothing to open it in: its folder becomes the project, the
      // same as `canopy <dir>` would have made it.
      if (!projectId) {
        const dir = target.path.replace(/[\\/][^\\/]*$/, "");
        if (dir && dir !== target.path) {
          await openDirAsProject(dir);
          projectId = containing();
        }
      }
      if (!projectId) {
        notify(`Couldn't open ${target.path}: there's no project to show it in.`, "error");
        return;
      }
      await openForActionRef.current(projectId);
      // Timer, not rAF: the ProjectView may mount only now (see the agent
      // action dispatch, which waits the same way).
      window.setTimeout(
        () =>
          window.dispatchEvent(
            new CustomEvent("canopy:open-file", {
              detail: { projectId, ...target },
            }),
          ),
        80,
      );
    },
    [notify, openDirAsProject],
  );

  // Load persisted workspace; re-register watchers/scopes for open projects.
  // A tab that was asleep when the app last quit comes back asleep — and a
  // sleeping project watches nothing, so it registers nothing until it wakes.
  useEffect(() => {
    let cancelled = false;
    setWorkspaceLoadError(null);
    void loadWorkspace().then(async (loadedState) => {
      if (cancelled) return;
      // Give legacy project structure stable identity, then move old app-wide
      // custom tasks onto their project. Both are one-shot, persisted before
      // anything reads the workspace.
      const state = adoptLegacyCustomTasks(adoptProjectStructureIds(loadedState));
      if (state !== loadedState) await saveWorkspace(state);
      // State first. Registering the watchers is a recursive walk per
      // component, and awaiting them one after another before the first
      // setState is why a cold start showed the Welcome screen for a moment
      // and then replaced it with the user's projects. Nothing rendered reads
      // the scopes, so they can land afterwards — and together.
      setWs(state);
      publishScopes(state);
      setLoaded(true);
      const paths = state.openIds
        .filter((id) => !isHibernating(id))
        .flatMap(
          (id) =>
            state.projects
              .find((p) => p.id === id)
              ?.components.map((c) => c.path) ?? [],
        );
      await Promise.all(paths.map((p) => ipc.workspaceAdd(p).catch(() => {})));
    }).catch((error) => {
      if (!cancelled) setWorkspaceLoadError(String(error));
    });
    const deskHydration = createDeskHydrationGate();
    const subs = [
      ipc.onAgentEvents((raws) => {
        // Parsed once here; consumers read fields off `data`. Re-parsing the
        // raw line at every consumer was a measurable main-thread cost, as was
        // one setState per line — the bridge batches each 500ms window.
        const ts = Date.now();
        const parsed = raws.map((raw) => ({ ts, data: parseAgentEvent(raw) }));
        // Turn boundaries become rollback snapshots — taken app-side, off
        // this event, so the blocking UserPromptSubmit hook never waits on git.
        observeTurnEvents(parsed.map((p) => p.data), ts);
        // The same boundaries, enriched (root, files touched) for features
        // that subscribe through agentTurns.ts.
        observeAgentTurns(parsed.map((p) => p.data), ts);
        // What a team rule or the irreversible-action gate stopped, for the
        // cards over the agent's terminal and the approve-once question.
        observeGateEvents(parsed.map((p) => p.data), ts);
        // A PR the agent itself just created is on record as its own.
        void observePrCreated(parsed.map((p) => p.data));
        setAgentEvents((prev) =>
          // Not a bare slice: the cap is app-wide and one of this list's
          // consumers is per-pty, so a busy project used to evict a quiet
          // terminal's only session stamp.
          trimAgentEvents([...prev, ...parsed], 200),
        );
      }),
      ipc.onRelayState(setRelayStatus),
      ipc.onRelayChat((m) => {
        setRelayChat((prev) => [...prev.slice(-499), m]);
        // A DM lives in the sender's conversation; a broadcast in the team
        // chat (null). Toast only when that conversation isn't on screen.
        const convo = m.to === null ? null : m.from;
        const text = m.text.length > 120 ? `${m.text.slice(0, 120)}…` : m.text;
        // If the user is looking at this conversation, it's already read;
        // otherwise it stays unread (the panel badge) and we toast.
        // "Already read" needs the conversation on screen AND someone in front
        // of it. With the tab open but Canopy in the background, the message is
        // not read — it is missed, which is exactly when the banner matters.
        if (activeChatRef.current === convo && document.hasFocus()) {
          markSeen(convo);
        } else {
          postAttention({
            kind: "fyi",
            tone: "info",
            title: `${m.from_name}${m.to === null ? " (team chat)" : ""}`,
            body: text,
            source: "team",
            // Straight into the conversation it came from — the one target
            // where "take me there" is unambiguous.
            where: { kind: "chat", peer: convo },
          });
        }
      }),
      // One agent reached into another agent's session. It lands in that
      // terminal as keystrokes, indistinguishable from the user typing, so
      // this is the only thing that tells the user it happened at all — and
      // "it didn't submit" is the case they most need, because the message is
      // then sitting in a composer waiting for a return nobody will press.
      ipc.onAgentMessage((m) => {
        postAttention({
          kind: "fyi",
          tone: m.submitted ? "info" : "warn",
          title: m.submitted
            ? `An agent sent a message to terminal ${m.toPtyId}`
            : `A message to terminal ${m.toPtyId} was never sent`,
          body: m.submitted
            ? "It arrived as if typed there, and that session answers in its own tab."
            : "The terminal went away before it could be submitted; it may be sitting unsent.",
          source: "agent",
          ...projectIdentity(m.toCwd),
          where: { kind: "terminal", ptyId: m.toPtyId, path: m.toCwd },
        });
      }),
      ipc.onRelayCommand((m) => {
        setRelayInbox((prev) =>
          prev.some((x) => x.id === m.id) ? prev : [...prev, m],
        );
        const pr = (
          m.payload as { pr?: { number?: number; title?: string } } | null
        )?.pr;
        const file = (m.payload as { name?: string } | null)?.name;
        const text =
          m.kind === "open-pr" && pr
            ? `${m.from_name} asked you to review PR #${pr.number}: ${pr.title}`
            : m.kind === "review"
              ? `${m.from_name} asked you to review ${(m.payload as { title?: string } | null)?.title ?? "a branch"}`
              : m.kind === "file-offer" && file
                ? `${m.from_name} wants to send you ${file}`
                : `${m.from_name} sent a ${m.kind} command`;
        postAttention({
          kind: "fyi",
          tone: "info",
          title: text,
          body: "See the Team panel",
          source: "team",
          where: { kind: "panel", panel: "team" },
        });
      }),
      ipc.onDeskState((event) => {
        deskHydration.observeLiveEvent();
        dispatchDesk({ type: "state", event });
        if (event.role !== "target") return;

        // The consent dialog is the real prompt. Notifications preserve both
        // the pending decision and the later active grant if the window is not
        // in front.
        if (event.state === "requested") {
          const id = postAttention({
            kind: "question",
            tone: "warn",
            title: `${event.peer_name} wants to see your screen`,
            body: "Accept or deny in the dialog. Nothing is shared until you accept.",
            source: "team",
            where: { kind: "panel", panel: "team" },
            dedupeKey: `desk:${event.session}`,
          });
          deskAttentionQuestions.current.set(event.session, id);
          return;
        }

        const question = deskAttentionQuestions.current.get(event.session);
        if (question) {
          resolveAttention(question, event.state === "active" ? "answered" : "dismissed");
          deskAttentionQuestions.current.delete(event.session);
        }
        const key = `${event.session}:${event.state}`;
        if (deskAttentionAnnouncements.current.has(key)) return;
        deskAttentionAnnouncements.current.add(key);

        if (event.state === "active") {
          const controlling = event.mode === "control";
          postAttention({
            kind: "fyi",
            tone: controlling ? "warn" : "info",
            title: `${event.peer_name} is now ${controlling ? "controlling" : "viewing"} your screen`,
            body: "Use Stop in the persistent banner to end access immediately.",
            source: "team",
            where: { kind: "panel", panel: "team" },
            dedupeKey: `desk-active:${event.session}`,
          });
        } else {
          const expired = /expir/i.test(event.reason ?? "");
          postAttention({
            kind: "fyi",
            tone: "info",
            title: expired ? "Remote desktop request expired" : "Remote desktop access ended",
            body: event.reason || `${event.peer_name} no longer has access.`,
            source: "team",
            where: { kind: "panel", panel: "team" },
            dedupeKey: `desk-ended:${event.session}`,
          });
        }
      }).then((unlisten) => {
        // Register the listener before asking for status. If a live event wins
        // the race with the snapshot, it is authoritative and the snapshot is
        // ignored rather than regressing an active or ended session.
        void ipc
          .deskStatus()
          .then((status) => {
            if (status && deskHydration.shouldApplySnapshot()) {
              dispatchDesk({ type: "state", event: { reason: null, ...status } });
            }
          })
          .catch(() => {});
        return unlisten;
      }),
      ipc.onRelayDesk((m) => deskFrames.publish(m)),
      ipc.onRelayCollab((m) => {
        const mgr = collab.current!;
        const known = mgr.get(m.doc) !== undefined;
        const before = mgr.structure();
        mgr.receive(m);
        // Only when something a consumer can see actually moved. `collabTick`
        // rides the relay handle, which is threaded into every ProjectView, so
        // bumping it per frame re-rendered every open project — including the
        // ones behind `display: none` — on each of a collaborator's keystrokes.
        // The frames that matter (a share opening or ending, a project joined,
        // a file's first edit) all change `structure()`; the keystrokes do not.
        if (mgr.structure() !== before) setCollabTick((n) => n + 1);
        // Only the invitation is worth interrupting for. Everything else on
        // this channel is a keystroke.
        if (!known && m.body.kind === "offer") {
          const what = `${m.from_name} wants to edit ${safeName(m.body.name)} with you`;
          postAttention({
            kind: "fyi",
            tone: "info",
            title: what,
            body: "See the Team panel",
            source: "team",
            where: { kind: "panel", panel: "team" },
          });
        }
      }),
      ipc.onRelayTransferProgress((p) => {
        // Upsert the live row; a progress tick can arrive before any terminal
        // event, so it creates the row if missing.
        setRelayTransfers((prev) => {
          const next = prev.filter((x) => x.id !== p.id);
          next.push({
            id: p.id,
            direction: p.direction,
            name: p.name,
            done: p.done,
            total: p.total,
            status: "active",
          });
          return next;
        });
      }),
      ipc.onRelayTransfer((t) => {
        const msg =
          t.direction === "in"
            ? t.ok
              ? `Received ${t.name} — saved to ${t.detail}`
              : `Receiving ${t.name} failed: ${t.detail}`
            : t.ok
              ? `Sent ${t.name} to ${t.detail}`
              : `Sending ${t.name} failed: ${t.detail}`;
        postAttention({
          kind: "fyi",
          tone: t.ok ? "success" : "error",
          title: msg,
          source: "team",
          where: { kind: "panel", panel: "team" },
        });
        // A completed transfer is part of the conversation, not just a toast
        // that scrolls away: record it in the transcript with the peer it was
        // with (a DM, since files are always one-to-one), so history shows what
        // was sent and received alongside what was said. Only successes — a
        // failed transfer left nothing to reference.
        if (t.ok && t.peer) {
          const selfId = relayStatus.self_id ?? "";
          const fileMsg: ipc.RelayChatMsg = {
            id: `file-${t.id}`,
            from: t.direction === "out" ? selfId : t.peer,
            from_name: t.direction === "out" ? "you" : "",
            to: t.direction === "out" ? t.peer : selfId,
            text: "",
            ts: Date.now(),
            file: {
              name: t.name,
              path: t.direction === "in" ? t.detail : null,
              direction: t.direction,
            },
          };
          setRelayChat((prev) =>
            prev.some((m) => m.id === fileMsg.id)
              ? prev
              : [...prev.slice(-499), fileMsg],
          );
        }
        // Mark the row terminal, then retire it after a beat so the bar's
        // final state is visible before it disappears.
        setRelayTransfers((prev) => {
          const row = prev.find((x) => x.id === t.id);
          const done = t.ok ? t.total : (row?.done ?? 0);
          const others = prev.filter((x) => x.id !== t.id);
          return [
            ...others,
            {
              id: t.id,
              direction: t.direction,
              name: t.name,
              done,
              total: t.total,
              status: t.ok ? "ok" : "failed",
              detail: t.detail,
            },
          ];
        });
        window.setTimeout(
          () => setRelayTransfers((prev) => prev.filter((x) => x.id !== t.id)),
          t.ok ? 4000 : 8000,
        );
      }),
      // Native menu accelerators (Cmd+W etc.) → scoped in-app actions. The
      // visible ProjectView handles tab-level ones; close-project is ours.
      import("./host").then(({ listen }) =>
        listen<string>("menu", (e) => {
          if (e.payload === "select-all") {
            selectAllFocused();
          } else if (e.payload === "close-project") {
            const active = wsRef.current.activeId;
            if (active) void closeProjectRef.current(active);
          } else if (
            e.payload === "next-project" ||
            e.payload === "prev-project"
          ) {
            const dir = e.payload === "next-project" ? 1 : -1;
            const { openIds, activeId } = wsRef.current;
            if (openIds.length > 1) {
              const i = Math.max(0, openIds.indexOf(activeId ?? ""));
              updateRef.current({
                activeId: openIds[(i + dir + openIds.length) % openIds.length],
              });
            }
          } else if (e.payload === "toggle-zen") {
            toggleZen("menu");
          } else if (e.payload === "check-updates") {
            // Explicit ask — always answer, even for a version "Later" muted.
            void checkForUpdateAnyChannel()
              .then(async (u) => {
                if (u) {
                  setUpdateAvail(u);
                  return;
                }
                const { getVersion } = await import("@tauri-apps/api/app");
                notify(
                  `Canopy is up to date (${await getVersion()}).`,
                  "success",
                );
              })
              .catch((err) => notify(`Update check failed: ${err}`, "error"));
          } else if (e.payload === "install-cli") {
            void import("./host").then(({ invoke }) =>
              invoke<string>("cli_install_shim")
                .then((m) => notify(m, "success"))
                .catch((err) => notify(String(err), "error")),
            );
          } else if (e.payload === "new-launcher") {
            // ⌘N asks the active project for a new tab (ProjectView answers on
            // menu:new-launcher). With no project open there is no tab to make,
            // so the only "new" left that means anything is a new project.
            if (wsRef.current.activeId)
              window.dispatchEvent(new CustomEvent("menu:new-launcher"));
            else setDialog({ mode: "new" });
          } else if (e.payload === "new-agent-workspace") {
            if (wsRef.current.activeId)
              window.dispatchEvent(new CustomEvent("menu:new-agent-workspace"));
          } else if (e.payload === "new-project") {
            setDialog({ mode: "new" });
          } else if (e.payload === "open-project") {
            void openProjectFromDisk();
          } else if (e.payload === "manage-projects") {
            setManager(true);
          } else if (e.payload === "settings") {
            setSettingsOpen({});
          } else if (e.payload === "help") {
            setHelpOpen(true);
          } else if (e.payload === "about") {
            setAboutOpen(true);
          } else if (e.payload === "quit-stop-all") {
            if (!quitStopAllOpen.current)
              void startQuitStopAll({ ask: setQuitStopAll }).catch((err) =>
                notify(`Quit failed: ${err}`, "error"),
              );
          } else if (e.payload === "support") {
            void import("@tauri-apps/plugin-opener").then(({ openUrl }) =>
              openUrl("https://canopyide.dev/support"),
            );
          } else if (e.payload === "save-project") {
            void saveProjectAs();
          } else if (e.payload === "open-workspace") {
            void openWorkspaceFile();
          } else if (e.payload === "save-workspace") {
            void saveWorkspaceAs();
          } else {
            window.dispatchEvent(new CustomEvent(`menu:${e.payload}`));
          }
        }),
      ),
    ];
    // Agent integrations used to be re-injected from here — one fire-and-forget
    // invoke per CLI, `.catch(() => {})` on each. That wrote into the config of
    // CLIs the machine didn't have and, because every error was discarded, let
    // a registration fail on every launch without a trace. The same work now
    // runs in agents::heal_integrations at startup, where it can see what's
    // installed and report what it did. Only failures are surfaced: a healthy
    // launch has nothing to say, and a repair that worked is not news.
    // The pass starts before this webview does, so the event can fire with
    // nobody listening. Ask for the cached report too, and let whichever
    // arrives first be the one that speaks — a report that exists to break a
    // silence must not be lost to a race.
    let reported = false;
    const reportHealth = (report: ipc.HealthReport | null) => {
      if (reported || !report || report.failed.length === 0) return;
      reported = true;
      notify(
        `Agent integration needs attention — ${report.failed.join("; ")}`,
        "warn",
      );
    };
    subs.push(ipc.onIntegrationHealth(reportHealth));
    void ipc
      .agentHealthReport()
      .then(reportHealth)
      .catch(() => {});
    // Focus mode is reachable two ways: the native menu accelerator, and a
    // webview key handler. Belt and braces — the accelerator is what the menu
    // advertises, but a native Cmd+Shift+Enter can be swallowed before it
    // reaches the menu, which left users stuck inside focus mode with no way
    // back out. The dedupe below means whichever arrives first wins and a
    // second path firing for the same press can't toggle it straight back.
    // Show the zoom chip and (re)arm its 1s auto-hide.
    const flashZoom = (z: number) => {
      setZoomPct(Math.round(z * 100));
      if (zoomHideTimer.current !== null)
        window.clearTimeout(zoomHideTimer.current);
      zoomHideTimer.current = window.setTimeout(() => setZoomPct(null), 1000);
    };
    const keys = (e: KeyboardEvent) => {
      const mod = commandHeld(e);
      // On Linux/Windows Ctrl is the modifier, but Ctrl+- and Ctrl+0 are also
      // meaningful inside terminals (readline undo, NUL). macOS uses Cmd so
      // there's no conflict there. Skip zoom if focus is inside an xterm canvas
      // or textarea so the keypress reaches the shell rather than being consumed.
      if (
        terminalOwnsCtrl(e) &&
        (e.target as HTMLElement | null)?.closest(
          ".xterm-screen, .xterm-helper-textarea",
        )
      ) {
        return;
      }
      if (e.key === "Escape") {
        setZen(false);
      } else if (matches(e, "toggle-zen")) {
        e.preventDefault();
        toggleZen("keydown");
      } else if (matches(e, "companion")) {
        e.preventDefault();
        // Summoning something that is switched off would silently do nothing,
        // so say where the switch is rather than swallow the key.
        if (getSettings().companionEnabled) summonCompanion();
        else notify(`${companionName()} is turned off — Settings → Companion.`);
      } else if (mod && !e.altKey) {
        // Window zoom: Cmd/Ctrl with +, -, or 0. Match both the main-row and
        // numpad keys; "=" is the unshifted "+" key on US layout; "+" always
        // requires Shift, so zoom-in allows shiftKey. e.code covers layouts
        // where the character is remapped (QWERTZ, AZERTY, etc.).
        const inKey =
          e.key === "+" ||
          e.key === "=" ||
          e.code === "Equal" ||
          e.code === "NumpadAdd";
        const outKey =
          !e.shiftKey &&
          (e.key === "-" || e.code === "Minus" || e.code === "NumpadSubtract");
        const resetKey =
          !e.shiftKey &&
          (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0");
        if (inKey) {
          e.preventDefault();
          flashZoom(setZoom(loadZoom() + STEP));
        } else if (outKey) {
          e.preventDefault();
          flashZoom(setZoom(loadZoom() - STEP));
        } else if (resetKey) {
          e.preventDefault();
          flashZoom(setZoom(1));
        }
      }
    };
    window.addEventListener("keydown", keys);
    // Restore the persisted zoom level on launch.
    void applyZoom(loadZoom());
    // The status bar's 🎨 button (and anything else outside App) opens
    // Settings at a specific tab through this event.
    const openSettings = (e: Event) => {
      const tab = (e as CustomEvent).detail?.tab;
      // The rules editor belongs to a project (its rules live in that repo's
      // ledger): a request naming a path opens that project's Rules panel;
      // one from anywhere else lands on Settings → Rules, which lists them all.
      const cwd = (e as CustomEvent).detail?.cwd;
      if (tab === "rules" && cwd) {
        openRules({ cwd });
        return;
      }
      setSettingsOpen({ tab });
    };
    window.addEventListener("canopy:open-settings", openSettings);
    const stopWakeReconnect = installByomWakeReconnect();
    void ipc.hookBridgePath().then(setHookPath);
    // A relay may already be live (hot reload in dev, a future auto-start) —
    // ask rather than assume "off".
    void ipc
      .relayStatus()
      .then(setRelayStatus)
      .catch(() => {});
    return () => {
      cancelled = true;
      window.removeEventListener("keydown", keys);
      window.removeEventListener("canopy:open-settings", openSettings);
      stopWakeReconnect();
      if (zoomHideTimer.current !== null)
        window.clearTimeout(zoomHideTimer.current);
      subs.forEach((s) => void s.then((fn) => fn()));
    };
  }, [workspaceLoadAttempt]);

  // First launch on this machine: greet with the walkthrough once the
  // workspace has loaded (so it sits above the empty Welcome, not a blank app).
  useEffect(() => {
    if (loaded && shouldOnboard()) setOnboarding(true);
  }, [loaded]);

  // The webview resolves shortcuts and terminal names from settings. Their
  // native owners need the same choices pushed across the Tauri boundary, both
  // on launch and whenever onboarding or Settings changes them.
  useEffect(() => {
    const sync = () => {
      const settings = getSettings();
      void ipc.setShortcutProfile(settings.keymapProfile).catch((err) =>
        console.warn("failed to apply native shortcut profile", err),
      );
      void ipc.ptySetNameTheme(settings.sessionNameTheme).catch((err) =>
        console.warn("failed to apply session name theme", err),
      );
      // Auto-update off also means the self-updating CLIs stop updating
      // themselves: their documented variables go into every agent process
      // the desktop starts (terminals, structured runs, the companion).
      void ipc
        .cliSetNativeUpdateEnv(nativeUpdateOffEnv(settings.autoUpdateClis))
        .catch((err) => console.warn("failed to apply CLI auto-update setting", err));
      // Native code checks this itself before granting a terminal-linked file.
      void ipc
        .fsSetLinkGrants(settings.allowOutsideFileLinks)
        .catch(() => {});
      // "Skip permission prompts" also lifts Canopy's own confirmation for
      // deleting files outside the project (read by the hook).
      void ipc.gatesSetGlobal(settings.dangerouslySkipPermissions).catch(() => {});
    };
    sync();
    return subscribeSettings(sync);
  }, []);

  // Keep the bridge's copy of the tool switches (Settings → Agents) current.
  // Republished on every settings write, because the sidecar reads it when an
  // agent asks for its tool list — which can be at any moment.
  useEffect(() => {
    const publish = () => {
      const settings = getSettings();
      void ipc.contextTools(settings.disabledTools, settings.agentsMaySpawn);
    };
    publish();
    window.addEventListener(THEME_CHANGE_EVENT, publish);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, publish);
  }, []);

  // Remote is another shell over this app, not another theme implementation.
  // Rust keeps this cheap snapshot even while Remote is off, so every way of
  // enabling the shared server starts with the current skin already available.
  useEffect(() => {
    const publish = () =>
      void ipc.remoteSetTheme(readRemoteThemeTokens()).catch(() => {});
    publish();
    window.addEventListener(THEME_CHANGE_EVENT, publish);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, publish);
  }, []);

  // The companion rides the same push channel as the theme: its transcript
  // exists only in this frontend, so the portal shows whatever was last
  // pushed. Debounced — a streaming reply mutates state per chunk, and the
  // portal needs the settled tail, not every keystroke of it.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const publish = () =>
      void ipc.remoteSetCompanion(remoteCompanionSnapshot()).catch(() => {});
    publish();
    const unsub = subscribeCompanion(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(publish, 250);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsub();
    };
  }, []);

  // The attention channel rides the same push channel as the companion, and
  // for the same reason: a question raised in this frontend (canopy_ask_user,
  // a branch-switch dialog) never touches the hook stream the portal already
  // receives, so a push is the only way it reaches a phone. Debounced — the
  // derived agent-pending source re-posts on every hook event it sees.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const publish = () =>
      void ipc
        .remoteSetAttention(notificationPopupsEnabled ? remoteAttentionSnapshot() : [])
        .catch(() => {});
    publish();
    const unsub = subscribeAttention(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(publish, 250);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsub();
    };
  }, [notificationPopupsEnabled]);

  // Remote launches from the same resolved registry as desktop: custom CLIs,
  // binary overrides, availability and verified resume syntax included.
  useEffect(() => {
    const publish = () =>
      void checkInstalledClis()
        .then((installed) => ipc.remoteSetClis(remoteCliMetadata(installed)))
        .catch(() => {});
    publish();
    window.addEventListener(AGENT_CLIS_CHANGED_EVENT, publish);
    window.addEventListener(CLI_INSTALLS_CHANGED_EVENT, publish);
    return () => {
      window.removeEventListener(AGENT_CLIS_CHANGED_EVENT, publish);
      window.removeEventListener(CLI_INSTALLS_CHANGED_EVENT, publish);
    };
  }, []);

  // `canopy <dir>` delivery. Cold start: the arg waited in Rust state while
  // the webview booted — collect it once the workspace is loaded (opening a
  // project before load would be clobbered by setWs). Warm: a second CLI
  // invocation's argv arrives as a cli-open event via the single-instance
  // plugin.
  //
  // Files take the same two paths (cli_take_pending_targets, cli-open-target),
  // and so does whatever Finder hands over on macOS. Everything runs in arrival
  // order, so `canopy . src/main.rs` makes the project before the file looks
  // for one to open in.
  useEffect(() => {
    if (!loaded) return;
    type Target =
      | { kind: "dir"; path: string }
      | { kind: "file"; path: string; line?: number; column?: number };
    let chain: Promise<unknown> = Promise.resolve();
    const run = (work: () => Promise<unknown>) => {
      chain = chain.then(work).catch((e) => console.warn("cli open failed", e));
    };
    const openTarget = (t: Target) =>
      t.kind === "dir"
        ? openDirAsProject(t.path)
        : openFileTarget({ path: t.path, line: t.line, column: t.column });
    const unlisten: (() => void)[] = [];
    let disposed = false;
    // Listen before collecting: once the pending targets are taken, native
    // code emits instead of holding, and an event before the listener is lost.
    void import("./host").then(async ({ invoke, listen }) => {
      const fns = await Promise.all([
        listen<string>("cli-open", (e) => run(() => openDirAsProject(e.payload))),
        listen<Target>("cli-open-target", (e) => run(() => openTarget(e.payload))),
      ]);
      if (disposed) {
        fns.forEach((fn) => fn());
        return;
      }
      unlisten.push(...fns);
      run(async () => {
        const dir = await invoke<string | null>("cli_take_pending_open");
        if (dir) await openDirAsProject(dir);
      });
      run(async () => {
        const targets = await invoke<Target[]>("cli_take_pending_targets");
        for (const t of targets) await openTarget(t);
      });
    });
    return () => {
      disposed = true;
      unlisten.forEach((fn) => fn());
    };
  }, [loaded, openDirAsProject, openFileTarget]);

  // A first install and an update relaunch both cross a version boundary. Show
  // the canonical GitHub release once per installed version; ordinary launches
  // stay quiet after the card has been dismissed.
  useEffect(() => {
    if (!loaded || isSelftest()) return;
    let cancelled = false;
    void import("@tauri-apps/api/app").then(async ({ getVersion }) => {
      const version = await getVersion();
      if (localStorage.getItem("canopy.releaseNotes.seen") === version) return;
      const info = await releaseInfoForVersion(version);
      if (!cancelled) setReleaseNotes(info);
    });
    return () => {
      cancelled = true;
    };
  }, [loaded]);

  // The embedded browser's invariants, watched while the app runs (see
  // browserWatchdog.ts). Dev builds always; a release build only when somebody
  // has explicitly turned it on, so nothing about a shipped launch changes.
  useEffect(() => startBrowserWatchdog(), []);

  // A breach is reported to the console, to the app log under a stable
  // `browser:INVARIANT` prefix, and to the selftest through watchdogViolations()
  // — deliberately nowhere on screen.
  //
  // It used to raise a dev error notice here, to be impossible to miss. That
  // notice is itself a surface over the pane, so reporting the breach hid the
  // very view it was reporting on: the page froze into its last frame (nothing
  // on the site responded to a click), and the invariant CLEARED some 50ms
  // later because the view was no longer visible — the report destroying the
  // state it existed to make visible. A measurement that changes what it
  // measures is worse than a quiet one, and it made the app look broken in a
  // way the bug never did.

  // `canopy --selftest=browser`: the app drives a scripted browser scenario
  // against a page it serves itself, then exits with a machine-readable report.
  // An ordinary launch gets `null` back and loads none of it.
  useEffect(() => {
    if (!loaded) return;
    let cancelled = false;
    void ipc.selftestConfig().then((cfg) => {
      if (!cfg || cancelled) return;
      setSelftestMode(cfg.scenario);
      const scenario = cfg.scenario === "browser"
        ? import("./selftest/browserSelftest").then((m) => m.runBrowserSelftest(cfg, {
            openDirAsProject,
            projectIdFor: (dir) =>
              wsRef.current.projects.find((p) =>
                p.components.some((c) => c.path === dir),
              )?.id,
          }))
        : cfg.scenario === "vibe-exit"
          ? import("./selftest/vibeExitSelftest").then((m) => m.runVibeExitSelftest(cfg, {
              openDirAsProject,
              projectIdFor: (dir) =>
                wsRef.current.projects.find((p) =>
                  p.components.some((c) => c.path === dir),
                )?.id,
            }))
          : cfg.scenario === "terminal-recovery"
            ? import("./selftest/terminalRecoverySelftest").then((m) =>
                m.runTerminalRecoverySelftest(cfg, {
                  openDirAsProject,
                  projectIdFor: (dir) =>
                    wsRef.current.projects.find((p) =>
                      p.components.some((c) => c.path === dir),
                    )?.id,
                }),
              )
          : Promise.reject(new Error(`unknown selftest scenario: ${cfg.scenario}`));
      void scenario
        // A scenario that cannot even start must still report, or the run ends
        // as a timeout that says nothing about why.
        .catch((err) =>
          ipc.selftestFinish({ ok: false, error: String(err), scenario: cfg.scenario }),
        );
    });
    return () => {
      cancelled = true;
    };
  }, [loaded, openDirAsProject]);

  // Background update checks: shortly after launch (delayed so it never
  // competes with boot), then every 12h for the long-lived windows people
  // leave open for days. Quiet by design — failures and "already current"
  // say nothing; only a real update surfaces the toast.
  useEffect(() => {
    const tick = () => {
      // A toast arriving over the page mid-scenario would cover exactly what
      // the scenario is watching, and it would be right to fail.
      if (isSelftest()) return;
      void checkForUpdateAnyChannel()
        .then((u) => {
          if (!u || dismissedUpdate.current === u.info.version) return;
          // Never clobber a toast the user is already looking at (or an
          // install in progress) with a fresh check's result.
          setUpdateAvail((cur) => cur ?? u);
        })
        .catch(() => {});
    };
    const first = window.setTimeout(tick, 10_000);
    const every = window.setInterval(tick, 12 * 60 * 60 * 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, []);

  // Your own machines follow this app's version (remoteExecution/ownHostUpdate.ts):
  // say when one is being updated, and how it went.
  useEffect(() => {
    const onHost = (event: Event) => {
      const detail = (event as CustomEvent<OwnHostUpdateDetail>).detail;
      const dedupe = `own-host-update:${detail.machine}:${detail.version}`;
      if (detail.phase === "updating")
        notify(`Updating ${detail.machine} to Canopy host ${detail.version}`, "info", { body: "Its terminals restart. Agents come back with their conversation.", dedupe });
      else if (detail.phase === "updated")
        notify(`${detail.machine} runs Canopy host ${detail.version}`, "success", { dedupe });
      else notify(`${detail.machine} was not updated`, "error", { body: detail.error, dedupe });
    };
    window.addEventListener(OWN_HOST_UPDATE_EVENT, onHost);
    return () => window.removeEventListener(OWN_HOST_UPDATE_EVENT, onHost);
  }, [notify]);

  // A machine whose host is newer than this app was updated by a newer Canopy:
  // this app updates itself too, at once, and restarts. An install the updater
  // cannot do itself (.deb/.rpm) gets the usual update notice instead.
  const followingUpdate = useRef(false);
  useEffect(() => {
    const onNewer = () => {
      if (followingUpdate.current || isSelftest()) return;
      followingUpdate.current = true;
      void checkForUpdateAnyChannel()
        .then((u) => {
          if (!u) return void (followingUpdate.current = false);
          if (u.kind === "manual") return void setUpdateAvail((cur) => cur ?? u);
          setUpdateAvail(u);
          setUpdateProgress(0);
          return installUpdate(setUpdateProgress);
        })
        .catch((err) => {
          followingUpdate.current = false;
          setUpdateProgress(null);
          notify(`Update failed: ${err}`, "error");
        });
    };
    window.addEventListener(HOST_NEWER_EVENT, onNewer);
    return () => window.removeEventListener(HOST_NEWER_EVENT, onNewer);
  }, [notify]);

  const update = useCallback((patch: Partial<WorkspaceState>) => {
    setWs((prev) => {
      const merged = { ...prev, ...patch };
      // Whenever the open order or the projects change, pinned tabs go back to
      // the front: a pinned project that is reopened is appended like any other
      // and would otherwise sit behind unpinned ones until the next drag.
      const next =
        patch.openIds || patch.projects
          ? { ...merged, openIds: orderWithPins(merged.openIds, merged.projects) }
          : merged;
      // After the updater returns — a disk write and an IPC don't belong in
      // the render phase.
      queueMicrotask(() => {
        void saveWorkspaceStrict(next).catch((error) => {
          notify("Workspace changes are not saved", "error", {
            body: String(error),
            dedupe: "workspace-save-failed",
          });
        });
        publishScopes(next);
      });
      return next;
    });
  }, [notify]);

  const openProject = useCallback(
    async (id: string) => {
      const project = wsRef.current.projects.find((p) => p.id === id);
      if (!project) return;
      try{await ensureProjectWorkspace();}catch(error){notify(String(error),"error");return;}
      if (!wsRef.current.openIds.includes(id)) {
        // Nothing to watch while it sleeps: opening a hibernating project lands
        // on the wake screen, and waking is what registers its paths.
        if (!isHibernating(id)) {
          for (const c of project.components) {
            await ipc
              .workspaceAdd(c.path)
              .catch((e) => console.warn("scope add failed", e));
          }
        }
        update({ openIds: [...wsRef.current.openIds, id], activeId: id });
      } else {
        update({ activeId: id });
      }
    },
    [update],
  );
  // The project a click asked for while a workspace had the window (openOnThisMac.ts).
  useEffect(() => {
    if (!loaded || isRemoteHost()) return;
    const id = takeOpenOnThisMac();
    if (id) void openProject(id);
  }, [loaded, openProject]);

  /** Give back the OS-level resources one project holds — file watchers, scopes,
   *  language servers — for every component path no *awake* project still needs.
   *  Shared by closing a project and by putting one to sleep, which differ only
   *  in whether the tab goes with it. A sleeping project is not counted as a
   *  user of its paths: it registered none. */
  const releaseProject = useCallback(async (id: string, keepIds: string[], cancelled:()=>boolean=()=>false) => {
    const targetWorkspace=activeWorkspace();
    const state = wsRef.current;
    const project = state.projects.find((p) => p.id === id);
    const stillUsed = new Set(
      keepIds.flatMap(
        (x) =>
          state.projects
            .find((p) => p.id === x)
            ?.components.map((c) => c.path) ?? [],
      ),
    );
    for (const c of project?.components ?? []) {
      if(cancelled()||activeWorkspace()!==targetWorkspace)return;
      if (!stillUsed.has(c.path)) {
        await ipc.workspaceRemove(c.path).catch(() => {});
        if(cancelled()||activeWorkspace()!==targetWorkspace)return;
        await stopWorkspaceServers(c.path);
      }
    }
  }, []);
  const releaseProjectRef = useRef(releaseProject);
  releaseProjectRef.current = releaseProject;

  const workspaceHibernationBatch = useRef(false);
  const workspaceHibernationEpoch = useRef(0);
  const stopIfNoProjects = useCallback(() => {
    if(workspaceHibernationBatch.current)return;
    const epoch=workspaceHibernationEpoch.current;
    void stopIdleProjectWorkspace(
      () => epoch===workspaceHibernationEpoch.current && !workspaceHibernationBatch.current && wsRef.current.openIds.every(id => isHibernating(id)),
      message => notify(message, "info"),
    );
  }, [notify]);
  const closeProject = useCallback(
    async (id: string) => {
      const state = wsRef.current;
      const openIds = state.openIds.filter((x) => x !== id);
      await releaseProject(
        id,
        openIds.filter((x) => !isHibernating(x)),
      );
      update({
        openIds,
        activeId:
          state.activeId === id
            ? (openIds[openIds.length - 1] ?? null)
            : state.activeId,
      });
      if(openIds.every(id=>isHibernating(id)))stopIfNoProjects();
    },
    [update, releaseProject, stopIfNoProjects],
  );
  closeProjectRef.current = closeProject;
  openProjectRef.current = openProject;
  updateRef.current = update;

  // ---------- hibernation ----------
  // Sleep is a third state between open and closed. The project's whole
  // arrangement is written down and everything it was holding is given back —
  // PTYs, agents, language servers, editor models, file watchers — but its tab
  // stays exactly where it was, frosted over: hibernating is a state a project
  // is *in*, not a way of closing it, and a tab that vanished would make it
  // look like one. Clicking the tab lands on the wake screen. The snapshot
  // store is the only marker; see hibernation.ts for why nothing else records
  // "asleep".
  const [hibernated, setHibernated] = useState<Record<string, ProjectSnapshot>>(
    () => hibernatedProjects(),
  );
  useEffect(() => {
    const sync = () => setHibernated(hibernatedProjects());
    window.addEventListener(HIBERNATION_CHANGE_EVENT, sync);
    return () => window.removeEventListener(HIBERNATION_CHANGE_EVENT, sync);
  }, []);
  // The portal must not offer a sleeping project (its tab survives in openIds,
  // so scope alone can't tell). The marker lives in this frontend's
  // localStorage — Rust can only be told, same as the theme.
  useEffect(() => {
    void ipc.remoteSetHibernated(Object.keys(hibernated)).catch(() => {});
  }, [hibernated]);
  // The project frosting over right now, and the snapshot it produced (shown
  // as the frost forms, so you see what is being put away). `leaving` is the
  // handover: the frost lifts while the wake screen takes its place underneath,
  // so the two cards cross-fade instead of one popping in.
  const [freezing, setFreezing] = useState<{
    id: string;
    snapshot: ProjectSnapshot | null;
    leaving?: boolean;
  } | null>(null);
  // Projects being woken: the snapshot handed to their ProjectView, plus how
  // far through rebuilding it is. The frost stays on top until it's done.
  const [waking, setWaking] = useState<
    Record<string, { snapshot: ProjectSnapshot; progress: WakeProgress }>
  >({});

  const hibernateProject = useCallback(
    (id: string) => {
      const state = wsRef.current;
      const project = state.projects.find((p) => p.id === id);
      if (!project || !state.openIds.includes(id)) return;
      // Freeze what you're looking at: a background project asked to sleep
      // comes to the front first, so the animation isn't happening off screen.
      if (state.activeId !== id) update({ activeId: id });
      setFreezing({ id, snapshot: null });
      let settled = false;
      let timer = 0;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.removeEventListener(HIBERNATED_EVENT, onSnapshot);
        window.clearTimeout(timer);
        if (!ok) {
          setFreezing(null);
          notify(
            `Couldn't snapshot ${project.name}, so it stays open.`,
            "error",
          );
          return;
        }
        setFreezing({ id, snapshot: hibernationOf(id) });
        // Let the frost finish forming first. Only then does the view behind it
        // swap to the wake screen — keeping the ProjectView mounted until now is
        // what lets its own teardown run (models disposed, shares ended, PTYs
        // killed as each terminal unmounts) instead of being dropped mid-flight.
        window.setTimeout(() => {
          setFreezing((f) => (f?.id === id ? { ...f, leaving: true } : f));
          void releaseProjectRef.current(
            id,
            wsRef.current.openIds.filter((x) => x !== id && !isHibernating(x)),
          ).then(()=>stopIfNoProjects());
          notify(
            `${project.name} is hibernating — its tab is still there, wake it when you need it.`,
            "success",
          );
          window.setTimeout(
            () => setFreezing((f) => (f?.id === id ? null : f)),
            420,
          );
        }, 1100);
      };
      const onSnapshot = (e: Event) => {
        const d = (e as CustomEvent).detail as {
          projectId?: string;
          ok?: boolean;
        } | null;
        if (d?.projectId !== id) return;
        finish(Boolean(d.ok));
      };
      window.addEventListener(HIBERNATED_EVENT, onSnapshot);
      // The view answers synchronously; the timeout only covers a project whose
      // view somehow isn't mounted, and it leaves the project open.
      timer = window.setTimeout(() => finish(false), 2500);
      window.dispatchEvent(
        new CustomEvent(HIBERNATE_EVENT, { detail: { projectId: id } }),
      );
    },
    [notify, update, stopIfNoProjects],
  );

  const hibernateWorkspace = useCallback(async (onProgress?:HibernateProgressListener,confirmOthers?:ConfirmOthers) => {
    if(workspaceHibernationBatch.current)throw Error("Workspace hibernation is already running.");
    workspaceHibernationBatch.current=true;
    workspaceHibernationEpoch.current++;
    const batchEpoch=workspaceHibernationEpoch.current;
    try {
    const ids = [...wsRef.current.openIds];
    await hibernateWorkspaceProjects(ids, id => {
      if (isHibernating(id)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const listener = (event: Event) => {
          const detail = (event as CustomEvent).detail;
          if (detail?.projectId !== id) return;
          window.clearTimeout(timer);
          window.removeEventListener(HIBERNATED_EVENT, listener);
          if (detail.ok && isHibernating(id)) resolve();
          else reject(new Error(`Could not save the project snapshot. Review the project and workspace status.`));
        };
        const timer = window.setTimeout(() => {
          window.removeEventListener(HIBERNATED_EVENT, listener);
          reject(new Error('Project snapshot timed out. Review the project and workspace status.'));
        }, 5000);
        window.addEventListener(HIBERNATED_EVENT, listener);
        window.dispatchEvent(new CustomEvent(HIBERNATE_EVENT, {detail: {projectId: id}}));
      });
    }, id => releaseProjectRef.current(id, [],()=>!workspaceHibernationBatch.current||workspaceHibernationEpoch.current!==batchEpoch), () => ids.length===wsRef.current.openIds.length && ids.every(id=>wsRef.current.openIds.includes(id)&&isHibernating(id)),onProgress,confirmOthers);
    notify('Workspace hibernated. Compute is stopped; wake a project to resume it.', 'success');
    } finally {workspaceHibernationBatch.current=false;}
  }, [notify]);

  /** Hand the snapshot to a freshly mounted ProjectView and let it rebuild
   *  underneath the wake screen. Clearing the store is what mounts the view —
   *  the project stops being asleep the moment its restore begins. */
  const wakeProject = useCallback(async (id: string) => {
    try{await ensureProjectWorkspace();}catch(error){notify(String(error),"error");return;}
    const snapshot = hibernationOf(id);
    if (!snapshot) return;
    // Its paths went back when it fell asleep; the tree, the search and the
    // change feed all need them again before the first tab reopens.
    for (const c of wsRef.current.projects.find((p) => p.id === id)
      ?.components ?? []) {
      void ipc.workspaceAdd(c.path).catch(() => {});
    }
    const steps = wakeSteps(snapshot);
    setWaking((prev) => ({
      ...prev,
      [id]: {
        snapshot,
        progress: {
          done: 0,
          total: steps.length,
          label: steps[0]?.label ?? "Ready",
          finished: false,
        },
      },
    }));
    clearHibernation(id);
  }, []);

  openForActionRef.current = useCallback(
    async (id: string) => {
      await openProjectRef.current(id);
      if (isHibernating(id)) wakeProject(id);
    },
    [wakeProject],
  );

  /** Make a project capable of receiving an agent action without necessarily
   * selecting it. Agents still need a mounted ProjectView to open background
   * tabs and drive previews; opening it is separate from taking attention. */
  const prepareProjectForAgentAction = useCallback(
    async (id: string, foreground: boolean) => {
      if (foreground) {
        await openForActionRef.current(id);
        return;
      }
      const state = wsRef.current;
      const project = state.projects.find((p) => p.id === id);
      if (!project) return;
      if (!state.openIds.includes(id)) {
        if (!isHibernating(id)) {
          for (const c of project.components) {
            await ipc
              .workspaceAdd(c.path)
              .catch((e) => console.warn("scope add failed", e));
          }
        }
        update({ openIds: [...state.openIds, id] });
      }
      if (isHibernating(id)) wakeProject(id);
    },
    [update, wakeProject],
  );

  const restoreStep = useCallback(
    (id: string, done: number, total: number, label: string) =>
      setWaking((prev) =>
        prev[id]
          ? {
              ...prev,
              [id]: {
                ...prev[id],
                progress: { done, total, label, finished: false },
              },
            }
          : prev,
      ),
    [],
  );

  const restoreDone = useCallback((id: string) => {
    setWaking((prev) =>
      prev[id]
        ? {
            ...prev,
            [id]: {
              ...prev[id],
              progress: {
                ...prev[id].progress,
                done: prev[id].progress.total,
                finished: true,
              },
            },
          }
        : prev,
    );
    // The thaw: the frost dissolves off the finished workspace, then unmounts.
    window.setTimeout(
      () =>
        setWaking((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        }),
      900,
    );
  }, []);

  // A project closed mid-wake never reports finishing (its view is gone), so
  // drop it here rather than leaving a wake screen that can never end — it
  // would come back the moment the project was reopened.
  useEffect(() => {
    setWaking((prev) => {
      const live = Object.keys(prev).filter((id) => ws.openIds.includes(id));
      if (live.length === Object.keys(prev).length) return prev;
      return Object.fromEntries(live.map((id) => [id, prev[id]]));
    });
  }, [ws.openIds]);

  /** Throw a snapshot away and open the project empty — the escape hatch for a
   *  workspace you no longer want back. */
  const discardHibernation = useCallback(
    (id: string) => {
      clearHibernation(id);
      notify("Snapshot discarded — the project opens empty.");
    },
    [notify],
  );

  // Tell the PR watcher which repos matter: every component of every OPEN
  // project. Closed projects are not polled — the point of one poller is that
  // its budget goes on what the user is actually working on. The backend folds
  // these paths onto their repo toplevels and de-duplicates, so passing raw
  // component paths (and re-passing them on every workspace edit) is cheap; the
  // store drops identical sets before they reach IPC.
  // A hibernating project keeps its tab but is not "what the user is working
  // on" by any measure that matters here: nothing in it is running, and its
  // PRs can wait until it is woken.
  const watchedPaths = useMemo(() => {
    const open = new Set(ws.openIds ?? []);
    return ws.projects
      .filter((p) => open.has(p.id) && !hibernated[p.id])
      .flatMap((p) => p.components.map((c) => c.path))
      .sort();
  }, [ws.projects, ws.openIds, hibernated]);
  useEffect(() => {
    prWatch.setPaths(watchedPaths);
  }, [watchedPaths]);

  // The clipboard watcher's rules live in Settings and its project tag is
  // whichever project is in front. Re-declared on both — the store drops an
  // unchanged declaration before it reaches IPC, so this is free while nothing
  // moves, and off by default means the common case declares "don't watch" once
  // and never opens a store at all.
  useEffect(() => {
    clipboardStore.sync(ws.activeId ?? "");
  }, [ws.activeId]);

  // SpotSearch's index, kept up to date and pruned while the app runs rather
  // than only when someone opens ⌘K (see spotIndexJob.ts). Every project the
  // user has, not just the open ones: the index is machine-wide, and a store
  // that files itself per project can only be found by handing over the path.
  const spotRoots = useRef<string[]>([]);
  spotRoots.current = useMemo(
    () => ws.projects.flatMap((p) => p.components.map((c) => c.path)),
    [ws.projects],
  );
  useEffect(() => startSpotIndexJob(() => spotRoots.current), []);

  // A project may be added after a failed/corrupt workspace read left this
  // renderer with no routing map. Keep native lifetime identities already
  // handed off, while retrying only the unmatched ones when roots change.
  const routedTerminalIdentities = useRef(new Set<string>());
  const endedTerminalIdentities = useRef(new Set<string>());
  const terminalProjectSignature = useMemo(
    () =>
      JSON.stringify(
        ws.projects.map((project) => [
          project.id,
          project.components.map((component) => component.path),
        ]),
      ),
    [ws.projects],
  );

  // A PTY opened from the phone (spawn_headless emits pty:spawned). Route it to
  // the project whose component path most-specifically contains its cwd, open
  // that project, and hand the tab to its ProjectView. The desktop mirrors the
  // agent the phone started — same session, both surfaces driving one PTY.
  useEffect(() => {
    // Renderer registration happens before React mounts, while workspace
    // hydration is asynchronous. Routing against the initial empty workspace
    // classifies every surviving PTY as outside a project. Wait for the
    // persisted project map; after the listener is live, reconcile against a
    // fresh native snapshot so a phone spawn during hydration is not trapped
    // between the boot snapshot and this listener.
    if (!loaded) return;
    reconnectDiagnostic("routing-ready");
    let cancelled = false;
    let unSpawn: (() => void) | undefined;
    let unExit: (() => void) | undefined;
    let listenerRetry: number | undefined;
    let snapshotRetry: number | undefined;
    let snapshotInFlight = false;
    let listenerInFlight = false;
    const routePty = async (
      e: ipc.PtySpawned | ipc.PtySummary,
      restored = false,
    ) => {
      const identity = `${e.id}:${e.session_generation}`;
      if (
        routedTerminalIdentities.current.has(identity) ||
        endedTerminalIdentities.current.has(identity)
      ) return;
      const projectId =
        (e.project_id && wsRef.current.projects.some((project) => project.id === e.project_id)
          ? e.project_id
          : undefined) ?? projectForTerminalCwd(wsRef.current.projects, e.cwd);
      if (!projectId) {
        if (restored) reconnectDiagnostic("outside-project");
        notify(
          `An active terminal is in ${e.cwd}, outside any project.`,
          "info",
          { dedupe: `unrouted-terminal:${identity}` },
        );
        return;
      }
      await prepareProjectForAgentAction(
        projectId,
        restored ? false : getSettings().agentAskForAttention,
      );
      if (cancelled || endedTerminalIdentities.current.has(identity)) return;
      // The queue is the acknowledgement boundary. A closed or hibernated
      // project's view may mount much later than this async preparation;
      // delivery waits for that mount instead of betting the PTY on a timer.
      terminalAttachmentQueue.enqueue({
        projectId,
        ptyId: e.id,
        sessionGeneration: e.session_generation,
        cwd: e.cwd,
        name: e.name,
        title: e.title,
        run: Boolean(e.run),
        command: e.command ?? undefined,
        componentId: e.execution_context?.componentId ?? undefined,
        runCommandId: e.run_command_id ?? undefined,
        // Recovery must not steal focus or manufacture attention.
        activate: restored ? false : getSettings().agentAskForAttention,
        recovered: restored,
        // Desktop-owned sessions were previously killed by their tab.
        killOnClose: "kind" in e && e.kind === "desktop",
        resumedFrom: e.resumed_from ?? undefined,
      });
      routedTerminalIdentities.current.add(identity);
      if (restored) reconnectDiagnostic("routed");
    };
    const terminalEnded = (e: ipc.PtyExit) => {
      const identity = `${e.id}:${e.session_generation}`;
      endedTerminalIdentities.current.add(identity);
      routedTerminalIdentities.current.delete(identity);
      terminalAttachmentQueue.discard(e.id, e.session_generation);
    };
    const scheduleSnapshotRetry = () => {
      if (cancelled || snapshotRetry != null) return;
      snapshotRetry = window.setTimeout(() => {
        snapshotRetry = undefined;
        reconcile();
      }, 1_000);
    };
    const reconcile = () => {
      if (cancelled || snapshotInFlight) return;
      snapshotInFlight = true;
      void ipc
        .rendererPtySessionsLive()
        .then((sessions) => {
          if (cancelled) return;
          for (const session of sessions) {
            if (session.kind !== "detached") void routePty(session, true);
          }
        })
        .catch(scheduleSnapshotRetry)
        .finally(() => {
          snapshotInFlight = false;
        });
    };
    const install = () => {
      if (cancelled || listenerInFlight || (unSpawn && unExit)) return;
      listenerInFlight = true;
      void Promise.allSettled([
        ipc.onPtySpawned((e) => void routePty(e)),
        ipc.onPtyExit(terminalEnded),
      ]).then(([spawnResult, exitResult]) => {
        listenerInFlight = false;
        const spawn = spawnResult.status === "fulfilled" ? spawnResult.value : undefined;
        const exit = exitResult.status === "fulfilled" ? exitResult.value : undefined;
        if (cancelled) {
          spawn?.();
          exit?.();
          return;
        }
        if (spawn && exit) {
          unSpawn = spawn;
          unExit = exit;
          // Replay the boot snapshot once more after both listeners are live.
          // Queue identity makes overlap with the eager replay below harmless,
          // while this closes a tab-preparation window that may have outlived
          // the initial generation.
          for (const session of ipc.rendererPtySessions()) {
            if (session.kind !== "detached") void routePty(session, true);
          }
          reconcile();
          return;
        }
        // Treat the pair as one boundary. Keeping only the successful half
        // leaks listeners across retries and still permits either missed spawns
        // or stale post-exit delivery.
        spawn?.();
        exit?.();
        reconcile();
        if (listenerRetry == null) {
          listenerRetry = window.setTimeout(() => {
            listenerRetry = undefined;
            install();
          }, 1_000);
        }
      });
    };
    // Registration captured the exact survivors before React mounted. Replay
    // it synchronously instead of making recovery depend on any later IPC
    // promise settling: WebKit can leave listener registration or a live
    // snapshot unresolved during a stressed reload. install() still takes
    // listener-then-snapshot ownership of anything created in this window.
    for (const session of ipc.rendererPtySessions()) {
      if (session.kind !== "detached") void routePty(session, true);
    }
    reconcile();
    install();
    return () => {
      cancelled = true;
      if (listenerRetry != null) window.clearTimeout(listenerRetry);
      if (snapshotRetry != null) window.clearTimeout(snapshotRetry);
      unSpawn?.();
      unExit?.();
    };
  }, [loaded, notify, prepareProjectForAgentAction, terminalProjectSignature]);

  // A clicked notification, or a `canopy 'canopy://…'` from a terminal.
  //
  // The whole point is that the target was composed minutes ago, against a
  // workspace that has since moved on — the terminal exited, the project was
  // closed, the teammate left. So this never insists: it resolves the project,
  // opens it (waking it if it was hibernating — there is no ProjectView behind
  // the frost to receive anything), and hands the link down. The ProjectView
  // takes it as far as it can and says so if the exact surface is gone. With
  // no project to resolve at all, the window is already up, which is where
  // this used to stop for every notification.
  //
  // Extracted from the IPC listener so that clicking a row in the notification
  // list goes down the identical path as clicking the OS banner for the same
  // item. Two routers would drift, and the fallback chain is the part worth
  // having exactly once.
  const followDeepLinkRef = useRef<(link: DeepLink | null) => Promise<void>>(async () => {});
  const followDeepLink = useCallback(
    async (link: DeepLink | null) => {
      if (!link || link.kind === "app") return;
      // A readable Canopy link names something in the account (a workspace,
      // a shared session, a team message), not in a project: the control
      // plane resolves it for this account first, then it routes from there.
      if (link.kind === "link") {
        await openReadableLink(link.url, { follow: (next) => followDeepLinkRef.current(next) }).catch((err) =>
          notify(String(err).replace(/^Error:\s*/, ""), "error"),
        );
        return;
      }
      const state = wsRef.current;
      // Team surfaces (chat, transfers, the inbox) are global but rendered
      // inside a project, so they carry no project hint and are perfectly
      // happy in whichever one is in front. A link that *does* name a
      // project and doesn't resolve is a different story — dropping the user
      // into an unrelated project would be worse than saying so.
      const hinted = Boolean(link.projectId || link.path);
      const projectId =
        projectForLink(link, state.projects) ??
        // The cwd-shaped hints (a resources row, an agent's terminal) are
        // routinely worktree paths that sit beside the component root rather
        // than under it; the terminal resolver knows how to fold those.
        (link.path
          ? projectForTerminalCwd(state.projects, link.path)
          : undefined) ??
        // An agent running in a worktree has a cwd (`<repo>-wt-…`) under no
        // component root, so a *path*-hinted link can still fail to resolve.
        // With exactly one project open there is only one place it could mean —
        // the same fallback agent actions already take.
        //
        // Deliberately not offered to a link that names a projectId which is
        // no longer in the workspace: there the link said which project it
        // meant, and "the only one open" is a different project. Landing there
        // is the bug this guard exists to prevent, and one open project is the
        // common case, not an exotic one.
        (hinted
          ? !link.projectId && state.openIds.length === 1
            ? state.openIds[0]
            : undefined
          : (state.activeId ?? state.openIds[0]));
      if (!projectId) {
        notify(
          hinted
            ? "That notification's project isn't in this workspace any more."
            : "Nothing to open — no project is open.",
          "info",
        );
        return;
      }
      await openForActionRef.current(projectId);
      if (link.kind === "project") return;
      // Timer, not rAF — a project that was hibernating has only just
      // mounted its ProjectView, and a listener registered during that
      // mount would miss an event dispatched in the same frame.
      window.setTimeout(
        () =>
          window.dispatchEvent(
            new CustomEvent("canopy:deep-link", {
              detail: { projectId, link },
            }),
          ),
        80,
      );
    },
    [notify],
  );
  useEffect(() => {
    followDeepLinkRef.current = followDeepLink;
  }, [followDeepLink]);
  useEffect(() => {
    if (!loaded) return;
    let un: (() => void) | undefined;
    void ipc
      .onDeepLink((raw) => void followDeepLink(parseDeepLink(raw)))
      .then((u) => {
        un = u;
      });
    return () => un?.();
  }, [loaded, followDeepLink]);

  // In-app deep links (currently native cards in Relay chat) take the same
  // route as an OS banner instead of growing a second navigation path.
  useEffect(() => {
    const follow = (event: Event) => {
      const raw = (event as CustomEvent<{ url?: string }>).detail?.url;
      if (raw) void followDeepLink(parseDeepLink(raw));
    };
    window.addEventListener("canopy:follow-deep-link", follow);
    return () => window.removeEventListener("canopy:follow-deep-link", follow);
  }, [followDeepLink]);

  // A team-chat link to a PR, commit, issue or file that the project in front
  // couldn't open: ask the other open projects, switch to the first that can,
  // and hand it the URL. Same 80ms hand-off as followDeepLink, for the same
  // reason — a woken project has only just mounted its listener.
  useEffect(() => {
    const route = (event: Event) => {
      const d = (event as CustomEvent<RouteGitLinkDetail>).detail;
      if (!d?.url) return;
      event.preventDefault();
      const state = wsRef.current;
      const projects = state.openIds
        .filter((id) => id !== d.from)
        .map((id) => state.projects.find((p) => p.id === id))
        .filter((p): p is Project => !!p)
        .map((p) => ({ id: p.id, repos: p.components.map((c) => c.path) }));
      void projectForGitLink(d.url, projects, ipcGitLinkLookups)
        .catch(() => null)
        .then(async (projectId) => {
          if (!projectId) return d.fallback();
          await openForActionRef.current(projectId);
          window.setTimeout(
            () =>
              window.dispatchEvent(
                new CustomEvent<OpenGitLinkDetail>(OPEN_GIT_LINK_EVENT, {
                  detail: { projectId, url: d.url },
                }),
              ),
            80,
          );
        })
        .catch(() => d.fallback());
    };
    window.addEventListener(ROUTE_GIT_LINK_EVENT, route);
    return () => window.removeEventListener(ROUTE_GIT_LINK_EVENT, route);
  }, []);

  // A share card in team chat that resolved to a checkout: switch to the open
  // project holding it (the one in front if it does) and hand the card over.
  useEffect(() => {
    const route = (event: Event) => {
      const d = (event as CustomEvent<RouteShareActionDetail>).detail;
      if (!d?.action) return;
      event.preventDefault();
      const state = wsRef.current;
      const projects = state.openIds
        .map((id) => state.projects.find((p) => p.id === id))
        .filter((p): p is Project => !!p)
        .map((p) => ({ id: p.id, repos: p.components.map((c) => c.path) }));
      const projectId = projectForRepo(d.action.repo, projects, state.activeId);
      if (!projectId) return d.fallback();
      void openForActionRef.current(projectId).then(() =>
        window.setTimeout(
          () =>
            window.dispatchEvent(
              new CustomEvent<OpenShareActionDetail>(OPEN_SHARE_ACTION_EVENT, {
                detail: { projectId, action: d.action },
              }),
            ),
          80,
        ),
      );
    };
    window.addEventListener(ROUTE_SHARE_ACTION_EVENT, route);
    return () => window.removeEventListener(ROUTE_SHARE_ACTION_EVENT, route);
  }, []);

  // The same link, delivered by a cold start. A reminder's banner is posted by
  // launchd while Canopy is closed (src-tauri/src/remind.rs), so clicking it
  // launches the app with `canopy://note?…` in argv — there was no process to
  // send an event to. The link waited in Rust state through boot; collect it
  // once the workspace is loaded, exactly as `canopy <dir>` does, or resolving
  // the project would race the workspace it resolves against.
  useEffect(() => {
    if (!loaded) return;
    void import("./host").then(({ invoke }) =>
      invoke<string | null>("cli_take_pending_link")
        .then((raw) => (raw ? followDeepLink(parseDeepLink(raw)) : undefined))
        .catch(() => {}),
    );
  }, [loaded, followDeepLink]);

  // An action an agent requested via the MCP context bridge (canopy_start_server
  // / canopy_open_preview). Routed exactly like a phone-spawned PTY: find the
  // project whose component most-specifically contains the action's `route`
  // path, open it, and hand the action to that ProjectView.
  useEffect(() => {
    const norm = (p: string) => p.replace(/\/+$/, "");
    const projectForCwd = (cwd: string): string | undefined => {
      const c = norm(cwd);
      let bestId: string | undefined;
      let bestLen = -1;
      for (const p of wsRef.current.projects) {
        for (const comp of p.components) {
          const r = norm(comp.path);
          if (r && (c === r || c.startsWith(r + "/")) && r.length > bestLen) {
            bestLen = r.length;
            bestId = p.id;
          }
        }
      }
      return bestId;
    };
    let un: (() => void) | undefined;
    void ipc
      .onAgentAction(async (a) => {
        // Keyed by terminal id, not a path: the project owning that pty is
        // already open (its server is running), so just broadcast — the owning
        // ProjectView matches by pty and acts, the rest ignore it.
        // Same routing for an agent closing itself: the tab lives in whichever
        // ProjectView owns that pty, and the terminal is the only address the
        // action has — canopy_close_session takes no arguments at all.
        // A task naming itself (canopy_name_task). Routed like the rest of the
        // pty-keyed actions and deliberately silent: it changes a row's label
        // in a panel the user may not even have open, and a toast for every
        // agent that gets around to introducing itself would be noise.
        if (
          a.kind === "restart_server" ||
          a.kind === "close_session" ||
          a.kind === "task_named"
        ) {
          window.dispatchEvent(
            new CustomEvent("canopy:agent-action", {
              detail: { projectId: null, action: a },
            }),
          );
          return;
        }
        // A micro-task reporting in. Surface the outcome here — the user has
        // likely tabbed away, which is the whole point of a fire-and-forget
        // task — then broadcast by pty like restart_server so the owning
        // ProjectView can close (done) or focus (blocked) the tab.
        if (a.kind === "job_done") {
          const ok = a.status === "done";
          const summary = a.summary ?? "A micro-task finished.";
          const taskKey = a.ptyId != null ? `task:${a.ptyId}` : undefined;
          const run = a.runId
            ? taskRuns().find((candidate) => candidate.id === a.runId)
            : a.ptyId == null
              ? undefined
              : taskRuns().find((candidate) => candidate.ptyId === a.ptyId);
          const attributed = {
            ...a,
            runId: a.runId ?? run?.id,
            attemptId: a.attemptId ?? run?.attemptId,
          };
          // Which project this is about. The run is asked first, because it is
          // the only one that *knows*: `projectId` is stamped on it when the
          // task is launched, from the project it was launched from. `a.route`
          // is where the agent happened to be standing, and a task that made
          // itself a worktree (`raise-pr` and friends do, routinely) stands
          // outside every component root — `projectIdentity` folds `<repo>-wt-…`
          // back, but not a worktree parked anywhere else, and not a route the
          // sidecar never sent. When it fails the item has no project at all,
          // which is how a "Task done" row ended up with no project chip and a
          // click that landed in whichever project was in front.
          const runProject = run
            ? {
                projectId: run.projectId,
                // The workspace's current name where the project is still
                // there; the recorded one otherwise, which outlives it.
                projectName:
                  wsRef.current.projects.find((p) => p.id === run.projectId)
                    ?.name ?? run.projectName,
              }
            : undefined;
          // A blocked task is a *question*, not an FYI, and this is the split
          // the channel exists to close: a task that stops to ask and an agent
          // that stops to ask are the same event to the user, and used to have
          // completely different fates — one a toast that faded, the other a
          // rail badge in a panel. Both post a question now, both are counted,
          // and neither can be retired by a timer.
          //
          // Blocked means the agent is still there, waiting on an answer — send
          // the click to its terminal. Done means the opposite: the ProjectView
          // below is about to kill the pty and close the tab, so the only thing
          // left to look at is the run's row in Tasks.
          if (ok && taskKey) {
            // It asked, then got unstuck on its own (or the user answered in
            // the terminal without ever opening the list). Either way nothing
            // is waiting any more.
            resolveAttentionByKey(taskKey, "withdrawn");
          }
          postAttention({
            kind: ok ? "fyi" : "question",
            tone: ok ? "success" : "warn",
            title: ok ? `Task done: ${summary}` : `Task blocked: ${summary}`,
            body: a.url ?? undefined,
            source: "task",
            ...(runProject ?? projectIdentity(a.route)),
            where:
              !ok && a.ptyId != null
                ? { kind: "terminal", ptyId: a.ptyId, path: a.route }
                : run?.researchId
                  ? { kind: "research", researchId: run.researchId, path: a.route }
                  : run
                    ? { kind: "task", runId: run.id, path: a.route }
                  : { kind: "panel", panel: "tasks", path: a.route },
            ...(ok ? {} : { dedupeKey: taskKey }),
          });
          // A run that was a mesh job owes its submitter the outcome.
          meshJobsRef.current?.runEnded(attributed.runId, ok ? "done" : "blocked", summary);
          window.dispatchEvent(
            new CustomEvent("canopy:agent-action", {
              detail: { projectId: null, action: attributed },
            }),
          );
          return;
        }
        // An agent reaching for the user (canopy_notify) — often one running in
        // a terminal nobody is watching. It doesn't move the app on its own:
        // an agent saying something is not grounds for yanking the user out of
        // what they're doing, so it lands as a notice here. The native banner
        // is the one that carries a target, because by the time it's read the
        // user has already left, and "which terminal said that?" is the entire
        // question. The sidecar stamps the terminal it ran in; without one
        // (an agent outside a Canopy tab) the cwd still names the project.
        if (a.kind === "notify") {
          postAttention({
            kind: "fyi",
            tone: (a.level ?? "info") as NoticeKind,
            title: a.text ?? "",
            source: "agent",
            ...projectIdentity(a.route),
            where:
              a.ptyId != null
                ? { kind: "terminal", ptyId: a.ptyId, path: a.route }
                : { kind: "project", path: a.route },
          });
          return;
        }
        // Reaching whoever raised a pull request. The PR itself says which
        // project this is about — the watcher holds every repo's rows, window
        // wide — and routing it by the caller's directory instead is why a
        // message from the companion, which sits in no directory at all, landed
        // nowhere and said nothing. The caller is holding its tool call open on
        // `opId`, so every path out of here answers it.
        if (a.kind === "message_agent" && a.pr && a.text) {
          const answer = (ok: boolean, note: string) => {
            if (a.opId != null) void ipc.browserResult(a.opId, ok, note);
            else if (!ok) notify(note, "info");
          };
          const number = Number(
            parsePrUrl(a.pr)?.number ?? a.pr.replace(/^#/, ""),
          );
          if (!Number.isSafeInteger(number) || number <= 0) {
            answer(false, `"${a.pr}" isn't a pull request I can look up.`);
            return;
          }
          const row = prWatch.getSnapshot().rows.find((r) => r.number === number);
          // The repo is a checkout root; a component may be that root or a
          // directory inside it, so both directions count as "this project's".
          const target = !row
            ? undefined
            : (projectIdentity(row.repo).projectId ??
              wsRef.current.projects.find((p) =>
                p.components.some((c) => c.path.startsWith(row.repo + "/")),
              )?.id);
          if (!target) {
            answer(
              false,
              row
                ? `PR #${number} is in ${row.repo}, which isn't in any project the user has open — nothing was delivered.`
                : `No open PR #${number} in any of the user's projects — nothing was delivered. Check canopy_workspace_prs for the number.`,
            );
            return;
          }
          await prepareProjectForAgentAction(target, false);
          window.setTimeout(
            () =>
              window.dispatchEvent(
                new CustomEvent("canopy:agent-action", {
                  detail: { projectId: target, action: a },
                }),
              ),
            80,
          );
          return;
        }
        const projectId =
          // A path the action NAMES beats the directory its caller happens to
          // sit in. This is what the companion needs and every agent benefits
          // from: `canopy_start_server({ dir })` says which checkout it means,
          // and honouring the caller's cwd instead sent it to whichever project
          // that cwd fell in — for the companion, which deliberately runs
          // inside no project, that was always the same wrong one.
          (a.dir ? projectForCwd(a.dir) : undefined) ??
          projectForCwd(a.route) ??
          // A worktree the agent runs in follows `<repo>-wt-…`; fall back to the
          // single open project so an action still lands somewhere sensible.
          (wsRef.current.openIds.length === 1
            ? wsRef.current.openIds[0]
            : undefined);
        if (!projectId) {
          notify(
            "An agent asked to act, but its directory isn't in any open project.",
            "info",
          );
          return;
        }
        const askForAttention = getSettings().agentAskForAttention;
        await prepareProjectForAgentAction(
          projectId,
          a.kind === "spawn_agent"
            ? spawnedAgentTakesFocus(askForAttention)
            : askForAttention,
        );
        // Timer, not rAF — see the attach-terminal dispatch above.
        window.setTimeout(
          () =>
            window.dispatchEvent(
              new CustomEvent("canopy:agent-action", {
                detail: { projectId, action: a },
              }),
            ),
          80,
        );
      })
      .then((u) => {
        un = u;
      });
    return () => un?.();
  }, [notify, prepareProjectForAgentAction, projectIdentity]);

  // A browser-control op (canopy_browser_*). Routed like agent:action, but
  // request/response: an op that can't reach a project must answer the bridge
  // now, or the agent's tool call sits on the full timeout for nothing.
  useEffect(() => {
    const norm = (p: string) => p.replace(/\/+$/, "");
    const projectForCwd = (cwd: string): string | undefined => {
      const c = norm(cwd);
      let bestId: string | undefined;
      let bestLen = -1;
      for (const p of wsRef.current.projects) {
        for (const comp of p.components) {
          const r = norm(comp.path);
          if (r && (c === r || c.startsWith(r + "/")) && r.length > bestLen) {
            bestLen = r.length;
            bestId = p.id;
          }
        }
      }
      return bestId;
    };
    let un: (() => void) | undefined;
    void ipc
      .onAgentBrowser(async (op) => {
        if (op.op === "screenshot" && op.scope === "ide") {
          try {
            const width = window.innerWidth;
            const height = window.innerHeight;
            const image = await ipc.webviewSnapshot(0, 0, width, height, op.max ?? undefined);
            void ipc.browserResult(op.id, true, {
              image,
              mimeType: "image/png",
              url: "Canopy",
              width,
              height,
            });
          } catch (err) {
            void ipc.browserResult(op.id, false, String(err));
          }
          return;
        }
        const projectId =
          projectForCwd(op.route) ??
          (wsRef.current.openIds.length === 1
            ? wsRef.current.openIds[0]
            : undefined);
        if (!projectId) {
          void ipc.browserResult(
            op.id,
            false,
            "This session's directory isn't inside any open Canopy project, so there's no preview to drive.",
          );
          return;
        }
        // Driving an existing page is background work. Only the first explicit
        // navigation may ask for attention; snapshots/clicks/eval must never
        // yank the user into another project on every tool call.
        const mayTakeFocus =
          op.op === "navigate" &&
          Boolean(op.url) &&
          getSettings().agentAskForAttention;
        await prepareProjectForAgentAction(projectId, mayTakeFocus);
        // Timer, not rAF: rAF starves while the window is occluded, which held
        // the agent's request open until the bridge's timeout even though the
        // op would have run fine — the whole preview pipeline (React commits,
        // iframe loads, postMessage) works without paints.
        window.setTimeout(
          () =>
            window.dispatchEvent(
              new CustomEvent("canopy:agent-browser", {
                detail: { projectId, op },
              }),
            ),
          80,
        );
      })
      .then((u) => {
        un = u;
      });
    return () => un?.();
  }, [prepareProjectForAgentAction]);

  // Claude Code's IDE link: diffs, diagnostics and the editor's selection
  // between this window and each Claude agent tab's CLI (claudeIdeBridge.ts).
  useEffect(() => startClaudeIdeBridge(), []);

  // The ops only this window can answer (canopy_diagnostics, canopy_references,
  // canopy_definition, canopy_tickets, canopy_reviews, canopy_ask_user). Unlike
  // the browser ops these need no tab, so they're answered here: find the
  // project the agent is working in, hand it the roots and repos, answer.
  useEffect(() => {
    let un: (() => void) | undefined;
    void ipc
      .onAgentUi(async (op) => {
        const norm = (p: string) => p.replace(/\/+$/, "");
        const project =
          wsRef.current.projects.find((p) =>
            p.components.some((c) => {
              const r = norm(c.path);
              const cwd = norm(op.route);
              return r && (cwd === r || cwd.startsWith(r + "/"));
            }),
          ) ??
          (wsRef.current.openIds.length === 1
            ? wsRef.current.projects.find(
                (p) => p.id === wsRef.current.openIds[0],
              )
            : undefined);
        const roots = project?.components.map((c) => c.path) ?? [];
        // An "ask" needs no project — a background agent with a question is
        // exactly the case where its cwd may be a worktree we don't track. The
        // companion's ops are the same case taken further: it deliberately runs
        // inside no project (so it inherits no repo's CLAUDE.md), and every one
        // of them answers ACROSS projects rather than about the one its caller
        // sits in. Requiring a project here rejected the only agent that was
        // never meant to have one.
        if (!roots.length && !PROJECTLESS_OPS.has(op.op)) {
          void ipc.browserResult(
            op.id,
            false,
            "This session's directory isn't inside any open Canopy project, so the IDE has nothing to answer with.",
          );
          return;
        }
        try {
          // Machine requests resolve their own checkout. The selected
          // workspace's Git connection may still be starting or offline.
          const repos = project && op.op !== "machine"
            ? await ipc
                .gitRepos(
                  project.components.map(
                    (c) => [c.label, c.path] as [string, string],
                  ),
                )
                .then((rs) => [...new Set(rs.map((r) => r.path))])
                .catch(() => [])
            : [];
          // An agent's question, which until now was the one attention
          // mechanism with no notification at all: a modal that existed only
          // while you happened to be looking at Canopy, left no trace when
          // answered, and never named the project it came from. The dialog
          // stays — the agent is blocked, so interrupting is right — but the
          // question also goes into the channel, where it is counted, it
          // reaches the OS, and it survives as history.
          const ask = (question: string, options: string[]) =>
            new Promise<string>((resolve) => {
            const label = op.ptyId != null ? terminalLabel(op.ptyId) : undefined;
            const attentionId = postAttention({
                kind: "question",
                tone: "info",
                title: question,
                body: label ? `${label} is asking` : "An agent is asking",
                source: "agent",
                ...projectIdentity(op.route),
                where:
                  op.ptyId != null
                    ? { kind: "terminal", ptyId: op.ptyId, path: op.route }
                    : { kind: "project", path: op.route },
              });
              const item = {
                id: op.id,
                attentionId,
                question,
                options,
                // An answer to an agent running a plan is a decision the
                // plan did not foresee: it goes on the plan (plans/planStore).
                resolve: (answer: string) => {
                  resolve(answer);
                  void notePlanQuestionAnswered({ ptyId: op.ptyId, route: op.route, question, options, answer }).catch(() => {});
                },
              };
              setAskQueue((queue) => [...queue, item]);
            });
          const data = await runUiOp(op, {
            roots,
            repos,
            inbox: relayInboxRef.current,
            ask,
            // The machine channel: this bridge only ever speaks for sessions
            // on this computer, so that is where the request comes from.
            machine: (kind, args, cwd) => handleMachineOp({ kind, args, originId: THIS_MAC, cwd }, ask),
            // The companion's cross-project handlers, read through a ref so
            // this long-lived listener always calls the current ones without
            // re-subscribing on every workspace change. Absent when the
            // companion is off, which is what makes the workspace ops fail
            // honestly for a coding agent instead of answering for one project
            // as though it were all of them.
            ...(companionOpsRef.current ?? {}),
            meshJobs: meshJobsRef.current ?? undefined,
            teamChat: agentChat,
            agentLabel: async (ptyId: number) =>
              (await ipc.ptyStats()).find((s) => s.id === ptyId)?.name ?? null,
            // The page an agent's browser ops are driving, for the vault ops.
            // The tab id comes from the activeView channel; the URL comes from
            // the page itself, because a redirect (every login flow has one)
            // moves it without anything on this side re-rendering.
            preview: async () => {
              const tabId = activeView().nativeTabId;
              if (!tabId) return null;
              const here = await ipc.browserHere(tabId).catch(() => null);
              return here?.url ? { tabId, url: here.url } : null;
            },
          });
          void ipc.browserResult(op.id, true, data);
        } catch (err) {
          void ipc.browserResult(
            op.id,
            false,
            String(err instanceof Error ? err.message : err),
          );
        }
      })
      .then((u) => {
        un = u;
        // Machine ops are held by the bridge until a page says it hears them.
        void ipc.contextUiListening();
      });
    return () => un?.();
  }, [projectIdentity]);

  // Liveness is installed in main.tsx before Monaco/React startup, so a slow
  // editor boot cannot be mistaken for a dead renderer. This effect only
  // surfaces host pressure once the UI exists.
  useEffect(() => {
    return bindMemoryPressure(
      ipc.onMemoryPressure,
      ipc.memoryInfo,
      (p) => {
        shedRendererPressure(p.level);
        setMemPressure(p.level > 0 ? p : null);
      },
    );
  }, []);

  const saveProject = useCallback(
    async (project: Project) => {
      try{await ensureProjectWorkspace();}catch(error){notify(String(error),"error");return;}
      const state = wsRef.current;
      const exists = state.projects.some((p) => p.id === project.id);
      const projects = exists
        ? state.projects.map((p) => (p.id === project.id ? project : p))
        : [...state.projects, project];
      // A project is not saved until its owning host has durably accepted it.
      // Keep the editor open on failure instead of dropping cloned components.
      try {
        await saveWorkspaceStrict({ ...state, projects });
      } catch (error) {
        notify("Project was not saved", "error", { body: String(error) });
        return;
      }
      update({ projects });
      wsRef.current = { ...wsRef.current, projects };
      setDialog(null);
      if (state.openIds.includes(project.id)) {
        // components may have changed; ensure scopes exist
        for (const c of project.components) {
          await ipc.workspaceAdd(c.path).catch(() => {});
        }
      } else {
        // ref may lag one render; recompute from the fresh list
        wsRef.current = { ...state, projects };
        await openProject(project.id);
      }
    },
    [update, openProject, notify],
  );

  saveProjectRef.current = saveProject;

  const deleteProject = useCallback(
    (id: string) => {
      const state = wsRef.current;
      if (state.openIds.includes(id)) void closeProject(id);
      update({ projects: state.projects.filter((p) => p.id !== id) });
    },
    [update, closeProject],
  );

  // Stable titlebar handlers — kept out of render so the memoized TitleBar
  // only re-renders when its data props change, not on every App state tick.
  const selectProject = useCallback(
    (id: string) => update({ activeId: id }),
    [update],
  );
  /** ⌥/Alt held: the project pills wear the digit that jumps to them, the way
   *  ⌘ numbers the tabs inside a project. Two layers, one gesture. */
  const projectHints = useHeldModifier("projects");
  useEffect(() => {
    // Capture phase: a focused terminal or editor would otherwise swallow the
    // digit (and on macOS ⌥3 would type "£" into the shell).
    const onKeydown = (e: KeyboardEvent) => {
      const digit = digitFromEvent(e);
      if (digit === null || !hintModifierOnly(e, "projects")) return;
      const { openIds, projects } = wsRef.current;
      // The same order the pills are drawn in: ids without a project are
      // filtered out of the strip, so they must not be counted here either.
      const id = openIds.filter((i) => projects.some((p) => p.id === i))[
        digit - 1
      ];
      if (!id) return;
      e.preventDefault();
      updateRef.current({ activeId: id });
    };
    window.addEventListener("keydown", onKeydown, true);
    return () => window.removeEventListener("keydown", onKeydown, true);
  }, []);
  const handleCloseProject = useCallback(
    (id: string) => {
      const project = wsRef.current.projects.find((p) => p.id === id);
      if (project) setConfirmClose(project);
    },
    [],
  );
  const stopCollab = useCallback(() => {
    collab.current?.stopAll();
    notify("Collaboration ended.");
  }, [notify]);
  const newProject = useCallback(async () => {try{await ensureProjectWorkspace();setDialog({mode:"new"});}catch(error){notify(String(error),"error");}}, [notify]);
  // A job from another machine names a repository this one has no checkout
  // of: the same new-project dialog, opened on its clone step.
  const cloneProject = useCallback(async (cloneUrl: string) => {try{await ensureProjectWorkspace();setDialog({mode:"new",cloneUrl});}catch(error){notify(String(error),"error");}}, [notify]);
  const editProject = useCallback(
    (p: Project) => setDialog({ mode: "edit", project: p }),
    [],
  );
  const openManager = useCallback(() => setManager(true), []);

  // Update-toast handlers.
  const openDownloadsPage = useCallback(() => {
    void import("@tauri-apps/plugin-opener").then(({ openUrl }) =>
      openUrl("https://canopyide.dev/downloads"),
    );
  }, []);
  const openReleaseNotes = useCallback((info: UpdateInfo) => {
    void import("@tauri-apps/plugin-opener").then(({ openUrl }) =>
      openUrl(info.releaseUrl ?? releaseUrlFor(info.version)),
    );
  }, []);
  const installAndRestart = useCallback(() => {
    setUpdateProgress(0);
    void installUpdate(setUpdateProgress).catch((err) => {
      setUpdateProgress(null);
      setUpdateAvail(null);
      notify(`Update failed: ${err}`, "error");
    });
  }, [notify]);
  const dismissUpdate = useCallback(() => {
    if (updateAvail) dismissedUpdate.current = updateAvail.info.version;
    setUpdateAvail(null);
  }, [updateAvail]);
  const dismissReleaseNotes = useCallback(() => {
    if (releaseNotes) localStorage.setItem("canopy.releaseNotes.seen", releaseNotes.version);
    setReleaseNotes(null);
  }, [releaseNotes]);
  /** Clicking an item, from the toast or from the list.
   *
   *  Follows the target; deliberately does NOT resolve a question. Arriving at
   *  a blocked agent's terminal is not answering it — the agent is still
   *  waiting until something is typed, and the asker is what says so: the
   *  bridge withdraws when the agent moves on, `AskDialog` resolves on answer.
   *  Clearing the count on arrival would put the stall back exactly where it
   *  was, invisible. */
  const followAttention = useCallback(
    async (item: AttentionItem) => {
      dismissToast(item.id);
      await followDeepLink(targetOf(item));
    },
    [followDeepLink],
  );
  const [notifOpen, setNotifOpen] = useState(false);
  const activeBuildMode =
    projectLens(ws.projects.find((project) => project.id === ws.activeId)) === "builder";
  const visibleAttention = useMemo(
    () => (activeBuildMode ? buildAttentionItems(attention) : attention),
    [activeBuildMode, attention],
  );
  const notifBadge = useMemo(() => badgeFor(visibleAttention), [visibleAttention]);
  // Stable, so TitleBar's memo isn't defeated by a fresh closure every tick.
  const openNotifications = useCallback(() => setNotifOpen(true), []);

  // The relay handle every ProjectView shares. Sends append the stamped
  // message locally — the relay never echoes a frame back to its author, so
  // this is the only way our own words reach our own transcript.
  const relaySendChat = useCallback(async (to: string | null, text: string) => {
    const msg = await ipc.relaySendChat(to, text);
    setRelayChat((prev) => [...prev.slice(-499), msg]);
  }, []);
  const relaySendCommand = useCallback(
    async (to: string | null, kind: string, payload: unknown) => {
      await ipc.relaySendCommand(to, kind, payload);
    },
    [],
  );
  // Unread-per-conversation, derived: a message someone else sent, newer than
  // the last time that conversation was read. "" is the team channel; a member
  // id is a DM. Own messages never count.
  const unread = useMemo(() => {
    const self = relayStatus.self_id;
    const counts: Record<string, number> = {};
    for (const m of relayChat) {
      if (m.from === self) continue;
      const key = m.to === null ? "" : m.to === self ? m.from : null;
      if (key === null) continue;
      if (m.ts > (chatSeen[key] ?? 0)) counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }, [relayChat, chatSeen, relayStatus.self_id]);
  // Memoized: this handle is threaded through every ProjectView and beyond,
  // and a fresh object per App render is what used to defeat memo barriers
  // downstream (PaneBar, and now ProjectView itself).
  // A teammate's "Connect" on a desktop-relay card in team chat (src/relayJoin.ts).
  useEffect(() => {
    const onJoin = (event: Event) => {
      const { addr, code, from } = (event as CustomEvent<RelayJoinDetail>).detail ?? {};
      if (!addr || !code) return;
      void (async () => {
        try {
          const me = await teamIdentity();
          setRelayStatus(await ipc.relayConnect(addr, code, me?.name || getSettings().relayName || "Me"));
          notify(`Connected to ${from}'s desktop relay.`, "success");
        } catch (err) {
          notify(`Could not connect to ${from}: ${String(err)}`, "error");
        }
      })();
    };
    const onAccept = (event: Event) => {
      const { to, from, onFail } = (event as CustomEvent<RelayAcceptDetail>).detail ?? {};
      if (!to) return;
      void (async () => {
        try {
          const origin = await ensureInternetLink();
          const me = await teamIdentity();
          const st = await ipc.relayHostStart(me?.name || getSettings().relayName || "Me", "public");
          setRelayStatus(st);
          const target = await accountTeam();
          if (!target || !st.code) throw new Error("Not signed in to a team.");
          const offerId = await postTeamCard(target.team, target.self, { type: "relay-offer", v: 1, addr: origin, code: st.code }, to);
          setActiveOffer({ team: target.team, self: target.self, id: offerId });
          notify(`Sharing your desktop with ${from}.`, "success");
        } catch (err) {
          onFail?.();
          notify(`Could not share your desktop with ${from}: ${String(err)}`, "error");
        }
      })();
    };
    window.addEventListener(RELAY_JOIN_EVENT, onJoin);
    window.addEventListener(RELAY_ACCEPT_EVENT, onAccept);
    return () => {
      window.removeEventListener(RELAY_JOIN_EVENT, onJoin);
      window.removeEventListener(RELAY_ACCEPT_EVENT, onAccept);
    };
  }, [notify]);
  const relay: RelayHandle = useMemo(
    () => ({
      status: relayStatus,
      chat: relayChat,
      inbox: relayInbox,
      transfers: relayTransfers,
      collab: collabMgr,
      collabTick,
      desk,
      deskFrames,
      deskRequest: async (to: string, mode: DeskMode) => {
        await ipc.deskRequest(to, mode);
      },
      deskDismiss: () => dispatchDesk({ type: "dismiss" }),
      hostStart: async (name, visibility, port) => {
        setRelayStatus(await ipc.relayHostStart(name, visibility, port));
      },
      hostStop: async () => {
        relayIntentional.current = true;
        setRelayStatus(await ipc.relayHostStop());
        setRelayChat([]);
      },
      regenerateCode: async () => {
        setRelayStatus(await ipc.relayRegenerateCode());
      },
      connect: async (addr, code, name) => {
        setRelayStatus(await ipc.relayConnect(addr, code, name));
      },
      disconnect: async () => {
        relayIntentional.current = true;
        setRelayStatus(await ipc.relayDisconnect());
        setRelayChat([]);
      },
      sendChat: relaySendChat,
      sendCommand: relaySendCommand,
      dismissInbox: (id) =>
        setRelayInbox((prev) => prev.filter((m) => m.id !== id)),
      reportActiveChat: (peer) => {
        activeChatRef.current = peer;
        // Opening (or having open) a conversation reads it.
        if (peer !== undefined) markSeen(peer);
      },
      unread,
    }),
    [
      relayStatus,
      relayChat,
      relayInbox,
      relayTransfers,
      collabMgr,
      collabTick,
      desk,
      deskFrames,
      relaySendChat,
      relaySendCommand,
      markSeen,
      unread,
    ],
  );

  // "Stop sharing" on the request card in team chat.
  useEffect(() => {
    const onStop = () => {
      void stopSharing(relay).catch((err) => notify(`Could not stop sharing: ${String(err)}`, "error"));
    };
    window.addEventListener(RELAY_STOP_EVENT, onStop);
    return () => window.removeEventListener(RELAY_STOP_EVENT, onStop);
  }, [relay, notify]);

  const openProjects = useMemo(
    () =>
      ws.openIds
        .map((id) => ws.projects.find((p) => p.id === id))
        .filter((p): p is Project => Boolean(p)),
    [ws.openIds, ws.projects],
  );
  // Each open tab's own icon, found in its folders (projectIcon.ts).
  const projectIcons = useProjectIcons(openProjects, hibernated);
  // "All workspaces": every running machine's projects and terminals
  // (environments/allProjects.ts). Projects only other machines have are held
  // here, never in `ws`: `ws` is this machine's saved workspace.
  const allMode = useAllWorkspaces();
  const allPlan = useAllWorkspacesPlan(allMode, openProjects);
  const [visitingActive, setVisitingActive] = useState<string | null>(null);
  /** The machine this window runs on, named the way the strip names machines. */
  const windowMachineName = isWorkspaceHost() ? (activeWorkspace()?.connection.workspaceName ?? "this workspace") : "This Mac";
  const windowMachine = useMemo(
    () => ({
      name: windowMachineName,
      color: workspaceColor(isWorkspaceHost() ? activeWorkspace()?.connection.workspaceId : "local"),
    }),
    [windowMachineName],
  );
  // Choosing one of this machine's projects (a click, a digit, a link) leaves
  // the visiting one.
  useEffect(() => setVisitingActive(null), [ws.activeId]);
  const shownActiveId =
    allMode && visitingActive && allPlan.visiting.some((v) => v.id === visitingActive)
      ? visitingActive
      : ws.activeId;
  const visitingTabs = useMemo(
    () =>
      allMode
        ? allPlan.visiting.map(({ id, name, machines, machineBadges }) => ({
            id,
            name,
            machines,
            machineBadges,
          }))
        : [],
    [allMode, allPlan],
  );
  /** Asleep here, but running on another machine: its live terminals show
   *  instead of the wake screen, and its tab is not drawn frozen. */
  const liveElsewhere = useMemo(
    () =>
      new Set(
        allMode
          ? openProjects.filter((p) => hibernated[p.id] && allPlan.joins.get(p.id)?.length).map((p) => p.id)
          : [],
      ),
    [allMode, allPlan, openProjects, hibernated],
  );
  const chooseShownProject = useCallback(
    (id: string) => {
      if (isVisitingId(id)) {
        // Keep live agent tabs in All workspaces. Only an empty Mac project needs a switch.
        const visitor = allPlan.visiting.find((v) => v.id === id);
        const thisMacId = visitor?.sessions.length ? undefined : visitor?.thisMacId;
        if (thisMacId && isWorkspaceHost()) {
          openOnThisMac(thisMacId).catch((error) => notify(String(error), "error"));
          return;
        }
        setVisitingActive(id);
        return;
      }
      setVisitingActive(null);
      selectProject(id);
    },
    [selectProject, allPlan, notify],
  );
  // The companion's reach: EVERY project, not just the open ones. That is the
  // whole point of it — "which repos have unpushed work" is a question about
  // the workspace, and answering only for the tabs that happen to be open
  // would make it quietly wrong rather than usefully scoped.
  const companionProjects = useMemo(
    () =>
      ws.projects.map((p) => ({
        name: p.name,
        roots: p.components.map((c) => c.path),
        open: ws.openIds.includes(p.id),
        hibernated: Boolean(hibernated[p.id]),
        // The configured commands come along, or canopy_start_server is
        // unusable: it takes a command by name, and nothing else tells the
        // companion what those names are.
        components: p.components.map((c) => ({
          label: c.label,
          path: c.path,
          commands: (c.commands ?? []).map((cmd) => cmd.name),
        })),
      })),
    [ws.projects, ws.openIds, hibernated],
  );
  // Closed and hibernated projects get a minimal snapshot in the context
  // bridge — id, name, component paths, no live state. The bridge resolves
  // `project` arguments (notes, research) against its snapshots, and those
  // used to exist only while a ProjectView was mounted: a companion told it
  // could reach every project got "no project called X" back for exactly the
  // closed ones its brief promised it could read. Open projects are excluded
  // here because their ProjectView publishes the rich snapshot, and this one
  // must not race it; a ProjectView's unmount removes its snapshot before this
  // effect re-runs, so a project that closes is re-covered in the same commit.
  const publishedClosedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const closed = new Set<string>();
    for (const p of ws.projects) {
      // A hibernated tab keeps its place in openIds but mounts no ProjectView
      // (that is the saving), so it needs this cover exactly like a closed one.
      const asleep = Boolean(hibernated[p.id]) && !waking[p.id];
      if (ws.openIds.includes(p.id) && !asleep) continue;
      closed.add(p.id);
      void ipc.contextPublish(
        p.id,
        JSON.stringify({
          id: p.id,
          name: p.name,
          closed: true,
          components: p.components.map((c) => ({ label: c.label, path: c.path })),
        }),
      );
    }
    // A project deleted from the workspace (not merely opened) must not leave
    // a ghost snapshot answering for it.
    for (const id of publishedClosedRef.current) {
      if (!closed.has(id) && !ws.projects.some((p) => p.id === id)) {
        void ipc.contextRemove(id);
      }
    }
    publishedClosedRef.current = closed;
  }, [ws.projects, ws.openIds, hibernated, waking]);
  // One launcher, called by the mount effect, by the install-finished events,
  // and by the Retry button. A second copy would drift from this one the first
  // time a launch argument changed.
  const launchCompanion = useCallback(
    () =>
      checkDesktopClis().then((installed) =>
        startCompanion({
          projects: companionProjectsRef.current,
          installed: (bin) => Boolean(installed[bin]),
          tools: companionToolNames(
            getSettings().disabledTools,
            getSettings().companionAuthority,
          ),
        }),
      ),
    [],
  );
  const startCompanionRef = useRef(launchCompanion);
  // Slack requests arrive from the hub on canopyide.dev for the signed-in
  // account; with nothing linked this only checks every few minutes.
  useEffect(() => startSlack(), []);
  // An agent answering a companion request: back into its Slack thread, or a
  // turn in the companion's panel.
  useEffect(() => startCompanionReplies(), []);
  startCompanionRef.current = launchCompanion;

  const companionOn = useSyncExternalStore(
    subscribeSettings,
    () => getSettings().companionEnabled,
    () => false,
  );
  const { companionVisible, attentionFallbackVisible } = personaBinding(
    companionOn,
    activeBuildMode,
  );
  const companionProjectsRef = useRef(companionProjects);
  companionProjectsRef.current = companionProjects;
  /** A proposal waiting on the user, rendered as a chip in the companion's
   *  chat. One at a time: the agent is blocked on the answer, so it cannot be
   *  asking two things at once. */
  const [proposal, setProposal] = useState<CompanionProposal | null>(null);
  /** The questions whose own dialog is on screen right now. Both of these post
   *  to the attention channel — they must, or a question asked of a project the
   *  user is not looking at is a stall nothing reports — but while their dialog
   *  is up, a toast repeating them is the same question twice on one screen,
   *  and the copy in the corner is the one that cannot answer it. `liveToasts`
   *  drops them from the view and leaves everything else about them alone. */
  const askedInDialog = useMemo(() => {
    const ids = new Set<string>();
    if (ask) ids.add(ask.attentionId);
    if (proposal?.attentionId) ids.add(proposal.attentionId);
    return ids;
  }, [ask, proposal]);
  const toasts = useMemo(
    () => liveToasts(attention, Date.now(), askedInDialog),
    // `toastTick` is the clock this depends on — the items themselves do not
    // change when one merely ages out.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [attention, askedInDialog, toastTick],
  );
  // Delivery surfaces use this view; the notification bell intentionally uses
  // `visibleAttention` below so disabling pop-ups never loses a notice.
  const deliveredToasts = notificationPopupsEnabled ? toasts : [];
  // Depend on the *fact* that something is timed, not on the array. `toasts` is
  // a fresh array every tick, so `[toasts]` tore the interval down and built a
  // new one on each of its own ticks — nine teardown/setup cycles for a 4.5s
  // toast, on top of nine full App re-renders.
  const toastsAreTimed = deliveredToasts.some((t) => toastMs(t) != null);
  useEffect(() => {
    if (!toastsAreTimed) return;
    const t = window.setInterval(() => setToastTick((n) => n + 1), 500);
    return () => window.clearInterval(t);
  }, [toastsAreTimed]);
  /** Start a coding session on a brief, in a project the caller names.
   *
   *  The companion's missing verb. Until this it could see every repo, every
   *  session and every PR, and the only agent it could set in motion was the
   *  one that had already raised a pull request — so work in a repo with no
   *  live session could not be handed off at all, which is most of what a
   *  companion is asked to do.
   *
   *  The run itself belongs to a ProjectView (it owns the tabs, the worktrees
   *  and the task history), so this resolves and opens the project, hands the
   *  brief over, and waits for the answer rather than acking a request it has
   *  not seen land. A handoff the caller cannot verify is the failure this
   *  whole note was about. */
  const startSession = useCallback(
    async (req: {
      project?: string | null;
      dir?: string | null;
      prompt?: string | null;
      label?: string | null;
      agent?: string | null;
    }) => {
      const prompt = (req.prompt ?? "").trim();
      if (!prompt) throw new Error("prompt is required: what the session should do");
      const wanted = (req.project ?? "").trim().toLowerCase();
      const named = wanted
        ? wsRef.current.projects.find((p) => p.name.toLowerCase() === wanted)
        : undefined;
      if (wanted && !named) {
        throw new Error(
          `no project called "${req.project}" — the projects are: ${wsRef.current.projects
            .map((p) => p.name)
            .join(", ")}`,
        );
      }
      // A component path is the precise answer and a project name the coarse
      // one; a project with a single component needs neither spelled out.
      const dir = (req.dir ?? "").trim() || named?.components[0]?.path;
      if (!dir) {
        throw new Error(
          "dir is required: the component to work in, as its path from canopy_workspace",
        );
      }
      const identity = projectIdentity(dir);
      const projectId = named?.id ?? identity.projectId;
      if (!projectId) {
        throw new Error(
          `${dir} isn't inside any of the user's projects — pass a component path from canopy_workspace`,
        );
      }
      const target = wsRef.current.projects.find((p) => p.id === projectId);
      if (named && identity.projectId && identity.projectId !== named.id) {
        throw new Error(
          `${dir} isn't in ${named.name} — it belongs to ${identity.projectName}`,
        );
      }
      // Opened (and woken) first: the ProjectView that runs this is mounted
      // only while its project is open, and a closed project would otherwise
      // swallow the brief in silence. Never in the foreground — starting an
      // agent is background work, and the user is looking at something else.
      await prepareProjectForAgentAction(projectId, false);
      const ticket = nextSessionTicket();
      const answer = new Promise<{ started: boolean; note: string; runId?: string }>((resolve) => {
        const done = (e: Event) => {
          const d = (e as CustomEvent).detail as {
            ticket: number;
            started: boolean;
            note: string;
            runId?: string;
          };
          if (d?.ticket !== ticket) return;
          window.removeEventListener("canopy:start-session-result", done);
          window.clearTimeout(timer);
          resolve({ started: d.started, note: d.note, runId: d.runId });
        };
        // A ProjectView that has just mounted may not be listening yet, and a
        // launch can genuinely take a while (a worktree, a cold CLI). Bounded
        // so the caller is told "unknown" rather than held to its own timeout.
        const timer = window.setTimeout(() => {
          window.removeEventListener("canopy:start-session-result", done);
          resolve({
            started: false,
            note: "Canopy didn't report the launch in time — check canopy_workspace_agents before starting it again.",
          });
        }, 60000);
        window.addEventListener("canopy:start-session-result", done);
      });
      // Announced more than once, because a project that was closed a moment
      // ago is a ProjectView that is still mounting and listening to nothing.
      // Re-announcing is safe: the ticket is the identity, and the ProjectView
      // starts one run per ticket however many times it hears about it.
      const send = () =>
        window.dispatchEvent(
          new CustomEvent("canopy:start-session", {
            detail: {
              projectId,
              ticket,
              dir,
              prompt,
              label: (req.label ?? "").trim() || undefined,
              agent: (req.agent ?? "").trim() || undefined,
            },
          }),
        );
      const retries = [80, 1200, 4000].map((ms) => window.setTimeout(send, ms));
      const { started, note, runId } = await answer;
      for (const t of retries) window.clearTimeout(t);
      return {
        started,
        runId,
        project: target?.name ?? projectId,
        dir,
        note: started
          ? `${note} It runs as a Canopy task: watch it with canopy_workspace_agents, and it reports back to the user when it finishes.`
          : note,
      };
    },
    [prepareProjectForAgentAction, projectIdentity],
  );
  const startSessionRef = useRef(startSession);
  startSessionRef.current = startSession;
  // Live sessions this window opens to teammates hear joiners and turns.
  useEffect(() => startLiveRooms(), []);
  // Teammates' Teams messages for this window's agents, typed in once each
  // agent finishes its turn (teamMessaging/agentInbox.ts).
  useEffect(() => startAgentInbox(), []);
  // Teams chat → agent: "Run as task" and "Send to agent" on a message
  // (teamMessaging/chatHandoff.ts). Everything is read at click time.
  useEffect(
    () =>
      setChatHandoff({
        projects: () => wsRef.current.projects.map((p) => p.name),
        agents: async () =>
          (await ipc.ptyStats())
            .filter((s) => s.agent_hint)
            .map((s) => ({
              ptyId: s.id,
              name: s.name || s.title || `Terminal ${s.id}`,
              cli: s.agent_hint?.bin,
              project: wsRef.current.projects.find((p) =>
                p.components.some((c) => s.cwd === c.path || s.cwd.startsWith(c.path + "/")),
              )?.name,
            })),
        startTask: (project, prompt, label) =>
          startSessionRef.current({ project, prompt, label }),
        sendToAgent: async (ptyId, text, messageId) =>
          ipc.forwardToAgent(ptyId, await ipc.instanceId(), messageId, text),
      }),
    [],
  );
  // Session documents start "Continue in a new agent" through the same door
  // (sessionDoc/launcher.ts).
  useEffect(
    () =>
      registerSessionLauncher({
        start: (req) => startSessionRef.current(req),
        projects: () =>
          wsRef.current.projects.map((p) => ({ name: p.name, dirs: p.components.map((c) => c.path) })),
      }),
    [],
  );
  const companionOpsRef = useRef<CompanionOps | null>(null);
  companionOpsRef.current = useMemo(
    () =>
      companionOn
        ? {
            workspace: (): WorkspaceProject[] => companionProjects,
            confirm: (p: Parameters<CompanionOps["confirm"]>[0]) =>
              new Promise<{ accepted: boolean; note?: string }>((resolve) => {
                // Posted to the attention channel as well as shown, for the
                // same reason an agent's question is: the companion may be
                // asking about a project the user cannot see, and a chip that
                // exists only while they are looking at Canopy is not a
                // question that was actually asked.
                const attentionId = postAttention({
                  kind: "question",
                  tone: "info",
                  title: p.action,
                  body: p.project
                    ? `${companionName()} wants to act in ${p.project}`
                    : `${companionName()} is asking`,
                  source: "agent",
                });
                // A Slack turn asks in its thread as well; the first answer,
                // there or on the chip, is the answer and closes the other.
                const slack = slackConfirm(p);
                let settled = false;
                const answer = (a: { accepted: boolean; note?: string }) => {
                  if (settled) return;
                  settled = true;
                  slack?.cancel(a.accepted);
                  resolve(a);
                };
                setProposal({ ...p, attentionId, resolve: answer });
                void slack?.answer.then((a) => {
                  if (settled) return;
                  resolveAttention(attentionId, a.accepted ? "answered" : "dismissed");
                  setProposal((cur) => (cur?.resolve === answer ? null : cur));
                  answer(a);
                });
              }),
            openProject: async (name: string, why?: string | null) => {
              const target = wsRef.current.projects.find(
                (p) => p.name.toLowerCase() === name.trim().toLowerCase(),
              );
              if (!target) throw new Error(`no project called "${name}"`);
              await openProjectRef.current?.(target.id);
              if (why) notify(`${companionName()}: ${why}`, "info");
              return target.name;
            },
            workspaceGit: (project: string | null | undefined) =>
              workspaceGit(companionProjects, project),
            agents: (project: string | null | undefined) =>
              workspaceAgents(companionProjects, project),
            search: (query: string, limit: number) => workspaceSearch(query, limit),
            startSession: (req) => startSessionRef.current(req),
          }
        : null,
    // `companionProjects` is the only live input; everything else is a ref or
    // a module function.
    [companionOn, companionProjects, notify],
  );
  // Start and stop with the setting, and restart when the workspace changes
  // shape — the brief names every project and the session is given every root,
  // so a project added after launch would otherwise be invisible to it until
  // the app restarted.
  useEffect(() => {
    if (!companionOn) {
      void stopCompanion();
      return;
    }
    let cancelled = false;
    const attempt = () => {
      if (cancelled) return;
      void startCompanionRef.current();
    };
    attempt();
    // Try again when an install finishes. The companion ships on, so a machine
    // with no agent CLI is an ordinary starting state rather than an error —
    // and installing one from Settings has to bring the companion to life
    // there and then. Without this, `unavailable` is a dead end until the app
    // is restarted, which is not something anyone would think to do.
    // `startCompanion` no-ops while one is already running, so a stray event
    // costs a `which` probe and nothing else.
    window.addEventListener(CLI_INSTALLS_CHANGED_EVENT, attempt);
    window.addEventListener(AGENT_CLIS_CHANGED_EVENT, attempt);
    return () => {
      cancelled = true;
      window.removeEventListener(CLI_INSTALLS_CHANGED_EVENT, attempt);
      window.removeEventListener(AGENT_CLIS_CHANGED_EVENT, attempt);
    };
  }, [companionOn, companionProjects]);
  // Quitting must not leave an agent running and billing.
  useEffect(() => () => void stopCompanion(), []);

  const allProjectRoots = useMemo(
    () =>
      openProjects.map((x) => ({
        name: x.name,
        roots: x.components.map((c) => c.path),
        // Carried because the cleanup task must not offer to delete what a wake
        // expects to find (installs, build output) — hibernating is "put away",
        // not "finished with".
        asleep: Boolean(hibernated[x.id]),
      })),
    [openProjects, hibernated],
  );
  const allPending = useMemo(
    () =>
      derivePending(agentEvents).filter((i) => !dismissedPending.has(i.key)),
    [agentEvents, dismissedPending],
  );
  // Agents blocked on the user, into the same queue as everything else.
  //
  // This is the other half of the split the channel closes. A micro-task that
  // stopped to ask raised a toast and a banner; an agent that stopped to ask
  // moved a number on a rail inside its own project — so the identical
  // situation was loud in one case and, in a project you were not looking at,
  // completely silent in the other. Both are questions now, both counted, and
  // an agent blocked in a background project finally reaches the OS.
  //
  // Derived, not posted at the moment it happens: `derivePending` recomputes
  // the whole picture from the hook stream on every event, so the bridge posts
  // under a stable per-session key and withdraws whatever the new picture no
  // longer contains. An agent that moved on withdraws its own question.
  const bridgedAgentKeys = useRef(new Set<string>());
  useEffect(() => {
    // `idle` is an agent that finished and is waiting — worth a calm card in
    // its panel, but nothing is blocked on the user, so it is not a question.
    const blocked = allPending.filter((i) => i.kind !== "idle");
    const live = new Set(blocked.map((i) => `agent:${i.sessionId}`));
    for (const p of blocked) {
      const transientPermission =
        p.kind === "notification" &&
        fidelityFor(p.agent).dwellStructuredBlock;
      postAttention(
        {
          kind: "question",
          tone: "info",
          title:
            p.kind === "question"
              ? (p.questions?.[0]?.question ?? `${p.agent} is asking`)
              : (p.message ?? `${p.agent} needs your attention`),
          body: p.agent,
          source: "agent",
          ...projectIdentity(p.cwd),
          // The terminal it is blocked in is the only place the answer can be
          // typed. Without a pty stamp (codex, an agent outside a Canopy tab)
          // the Agents panel is the nearest true answer.
          where:
            p.pty != null
              ? { kind: "terminal", ptyId: p.pty, path: p.cwd }
              : { kind: "panel", panel: "agents", path: p.cwd },
          dedupeKey: `agent:${p.sessionId}`,
        },
        transientPermission
          ? {
              dwellMs: POLICY.structuredBlockDwellMs,
              collapseMs: POLICY.permissionNoticeCooldownMs,
            }
          : undefined,
      );
    }
    for (const key of bridgedAgentKeys.current) {
      if (!live.has(key)) resolveAttentionByKey(key, "withdrawn");
    }
    bridgedAgentKeys.current = live;
  }, [allPending, projectIdentity]);
  // Resolved rather than asserted: a project can be deleted from the manager
  // while its frost is still forming.
  const freezingProject = freezing
    ? (ws.projects.find((p) => p.id === freezing.id) ?? null)
    : null;
  /** Whether a project's tab shows the wake screen instead of a workspace. It
   *  is asleep and not being woken — except during the freeze itself, where the
   *  ProjectView stays mounted behind the frost until it has finished putting
   *  itself away. */
  const showsWakeScreen = (id: string) =>
    Boolean(hibernated[id]) &&
    !waking[id] &&
    !(freezing?.id === id && !freezing.leaving);
  // Project tabs are draggable; their order is the workspace's own, so it
  // persists with everything else in the workspace file.
  // A pinned tab never ends up behind an unpinned one, however it was dragged.
  const tabDrag = useTabDrag(ws.openIds, (openIds) =>
    update({ openIds: orderWithPins(openIds, wsRef.current.projects) }),
  );
  const togglePinProject = useCallback(
    (id: string) => {
      const { projects, openIds } = wsRef.current;
      const nextProjects = projects.map((p) => (p.id === id ? { ...p, pinned: !p.pinned } : p));
      update({ projects: nextProjects, openIds: orderWithPins(openIds, nextProjects) });
    },
    [update],
  );
  // Tab badges count only what's blocked on the user — an agent that finished
  // and is idling is not urgent. Content-stable: most hook events move no
  // badge, and only a count actually changing should break TitleBar's memo.
  //
  // Read off the channel rather than counted here from the hook stream, which
  // is what made this a fourth independent mechanism. The number now means the
  // same thing everywhere and covers everything that can wait on you in a
  // project — a blocked agent, a micro-task that stopped to ask, an agent's
  // `canopy_ask_user` — where before it saw only the first.
  const pendingCountsSig = JSON.stringify(
    Object.fromEntries(
      openProjects.map((p) => [
        p.id,
        forProject(attention, p.id).filter(isOutstanding).length,
      ]),
    ),
  );
  const pendingCounts = useMemo(
    () => JSON.parse(pendingCountsSig) as Record<string, number>,
    [pendingCountsSig],
  );
  const pendingCount = useCallback(
    (p: Project) => pendingCounts[p.id] ?? 0,
    [pendingCounts],
  );

  // Stable per-project handlers, so memo(ProjectView) isn't defeated by fresh
  // closures. Each reads the current project through wsRef at call time.
  const projectHandlers = useRef(
    new Map<
      string,
      {
        onRestoreStep: (done: number, total: number, label: string) => void;
        onRestored: () => void;
        onEdit: () => void;
        onShareContext: (on: boolean) => void;
        onLinkProject: (env: string, id: string) => void;
        onSaveCustomTasks: (tasks: CustomMicroTask[]) => void;
        onSaveIntegrations: (state: ProjectIntegrationState) => Promise<void>;
        onPersistVibeTarget: (selection: VibeTargetSelection) => Promise<boolean>;
        onPersistVibeSetup: (project: Project) => Promise<boolean>;
      }
    >(),
  );
  const handlersFor = (id: string) => {
    let h = projectHandlers.current.get(id);
    if (!h) {
      const find = () => wsRef.current.projects.find((x) => x.id === id);
      h = {
        onRestoreStep: (done, total, label) =>
          restoreStep(id, done, total, label),
        onRestored: () => restoreDone(id),
        onEdit: () => {
          const p = find();
          if (p) setDialog({ mode: "edit", project: p });
        },
        onShareContext: (on) => {
          const p = find();
          if (p) void saveProject({ ...p, shareContext: on });
        },
        onLinkProject: (env, other) => {
          const p = find();
          if (p) void saveProject(withLink(p, env, other));
        },
        onSaveCustomTasks: (tasks) => {
          const p = find();
          if (p) void saveProject({ ...p, customTasks: tasks });
        },
        onSaveIntegrations: async (integrations) => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const state = wsRef.current;
            const current = state.projects.find((candidate) => candidate.id === id);
            if (!current) throw new Error("The project is no longer open.");
            const projects = state.projects.map((candidate) => candidate.id === id ? { ...current, integrations: mergeIntegrationOperations(current.integrations, integrations) } : candidate);
            const candidate = { ...state, projects };
            await saveWorkspaceStrict(candidate);
            if (wsRef.current !== state) continue;
            wsRef.current = candidate;
            update({ projects });
            return;
          }
          throw new Error("The project changed while saving its integrations. Try again.");
        },
        onPersistVibeTarget: async (selection) => {
          // Re-read after every awaited write. A teammate/project event may
          // update the workspace while inference persists; never overwrite it
          // with the snapshot from before the disk round trip.
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const state = wsRef.current;
            const project = state.projects.find((candidate) => candidate.id === id);
            if (!project) return false;
            const next = applyVibeTargetSelection(project, selection);
            if (!next) return false;
            const projects = state.projects.map((candidate) =>
              candidate.id === id ? next : candidate,
            );
            const candidate = { ...state, projects };
            try {
              await saveWorkspaceStrict(candidate);
            } catch {
              return false;
            }
            if (wsRef.current !== state) continue;
            wsRef.current = candidate;
            update({ projects });
            return true;
          }
          // A continuously changing workspace won the race. Leave disk aligned
          // with the latest in-memory state rather than with our last candidate.
          try {
            await saveWorkspaceStrict(wsRef.current);
          } catch {
            // The caller receives false and keeps the Ash setup state visible.
          }
          return false;
        },
        onPersistVibeSetup: async (configured) => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const state = wsRef.current;
            const current = state.projects.find((candidate) => candidate.id === id);
            if (!current || configured.id !== id) return false;
            const failedDiscovery = configured.vibe?.discovery;
            // A setup proposal was validated against the component identities
            // it observed. If they changed while persistence waited, discard it
            // rather than overwrite newer project structure.
            const observed = current.components.map((component) => `${component.id}:${component.path}`).join("|");
            const proposedFrom = configured.components.map((component) => `${component.id}:${component.path}`).join("|");
            if (!failedDiscovery && observed !== proposedFrom && current.vibe?.setupRevision) return false;
            // Failure is a marker, not a project snapshot. Merge it onto the
            // latest value so a long survey cannot undo edits made while it
            // was running.
            const next = failedDiscovery?.status === "failed"
              ? recordVibeDiscoveryFailure(
                  current,
                  failedDiscovery.message,
                  failedDiscovery.attemptedAt,
                )
              : configured;
            const projects = state.projects.map((candidate) => candidate.id === id ? next : candidate);
            const candidate = { ...state, projects };
            try { await saveWorkspaceStrict(candidate); } catch { return false; }
            if (wsRef.current !== state) continue;
            wsRef.current = candidate;
            update({ projects });
            return true;
          }
          return false;
        },
      };
      projectHandlers.current.set(id, h);
    }
    return h;
  };
  const dismissPending = useCallback((key: string) => {
    // Bail unchanged when already dismissed: the auto-clear effect fires per
    // render, and a fresh Set each time would loop it.
    setDismissedPending((prev) =>
      prev.has(key) ? prev : new Set(prev).add(key),
    );
  }, []);

  if (workspaceLoadError) {
    return (
      <main className="workspace-load-failure">
        <h1>Your workspace was not replaced with an empty one</h1>
        <p>
          Canopy could not safely read either the workspace or its last-known-good
          backup. No workspace changes will be saved until loading succeeds.
        </p>
        <pre>{workspaceLoadError}</pre>
        <button type="button" onClick={() => setWorkspaceLoadAttempt((value) => value + 1)}>
          Retry loading
        </button>
      </main>
    );
  }
  if (!loaded) return null;

  return (
    <div className={`app ${zen ? "zen" : ""}`}>
      <RemoteFileViewer />
      {/* Focus mode: chrome slides away but stays reachable — hovering the top
          edge brings the project tabs and the tab strip back. */}
      {zen && <div className="zen-hotzone" />}
      <DeskOverlay
        desk={desk}
        frames={deskFrames}
        relay={relay}
        onDismiss={() => dispatchDesk({ type: "dismiss" })}
      />
      <SharingBanner relay={relay} onStop={() => void stopSharing(relay).catch(() => {})} />
      {/* Transient zoom level, shown ~1s after Cmd +/-/0. */}
      {zoomPct !== null && <div className="zoom-indicator">{zoomPct}%</div>}
      {cloudWorkspace && <WorkspaceHooksNotice />}
      {memPressure && (
        <div
          className={`mem-banner ${memPressure.level === 2 ? "critical" : "warning"}`}
        >
          <span>{memoryPressureMessage(memPressure, fmtBytes)}</span>
          <button onClick={() => setMemPressure(null)}>Dismiss</button>
        </div>
      )}
      {/* One non-blocking corner stack for the governor question and ordinary
          attention cards. It never takes focus or blocks workbench interaction. */}
      {((pendingGovernor && pendingGovernorQuota && terminalGovernor) ||
        (deliveredToasts.length > 0 && attentionFallbackVisible)) && (
        <div className="notice-stack">
        {pendingGovernor && pendingGovernorQuota && terminalGovernor && (
          <TerminalGovernorCard
          status={pendingGovernor}
          quota={pendingGovernorQuota}
          members={pendingGovernorMembers.map((status) => {
            const session = pendingGovernorSessions.find(
              (candidate) => candidate.id === status.id,
            );
            const title = terminalLabel(status.id);
            return {
              status,
              session:
                session || title
                  ? {
                      title,
                      name: session?.name,
                      agent: identifyAgent(session?.agent_hint) != null,
                    }
                  : undefined,
            };
          })}
          capability={terminalGovernor.capability}
          headroomBytes={terminalGovernor.grantable_headroom_bytes}
          busy={governorBusy}
          error={governorError}
          onMaximumChange={(maxAllowanceBytes) => {
            if (!pendingGovernor.cli_key || governorBusy) return;
            beginGovernorPromptCooldown(pendingGovernor.id);
            setGovernorBusy(true);
            setGovernorError(null);
            void ipc
              .terminalGovernorSetMemoryMaximum(
                pendingGovernor.cli_key,
                maxAllowanceBytes,
              )
              .then(() => {
                // A ceiling change is policy, not the requested grant. Keep
                // this same decision open instead of closing it and then
                // reopening an identical popup against the unchanged allowance.
                refreshTerminalGovernor();
              })
              .catch((error) => setGovernorError(String(error)))
              .finally(() => setGovernorBusy(false));
          }}
          onGrant={(incrementBytes, rememberForCli) => {
            const request = pendingGovernor.grant_request;
            if (!request || governorBusy) return;
            beginGovernorPromptCooldown(pendingGovernor.id);
            setGovernorBusy(true);
            setGovernorError(null);
            void ipc
              .terminalGovernorGrant(
                pendingGovernor.id,
                request.budget_generation,
                request.request_id,
                incrementBytes,
              )
              .then(async (outcome) => {
                setActiveGovernorRequestId(null);
                resolveAttentionByKey(
                  governorAttentionKey(pendingGovernor.id),
                  "answered",
                );
                setTerminalGovernor((current) =>
                  current == null
                    ? current
                    : {
                        ...current,
                        sessions: current.sessions.map((session) =>
                          session.id === outcome.status.id
                            ? outcome.status
                            : session,
                        ),
                      },
                );
                if (rememberForCli) {
                  try {
                    await ipc.terminalGovernorRememberDefault(
                      pendingGovernor.id,
                      request.request_id,
                      request.budget_generation,
                      incrementBytes,
                      true,
                    );
                  } catch (error) {
                    notify(
                      `Allowance raised, but the CLI default was not saved: ${String(error)}`,
                      "warn",
                    );
                  }
                }
                await refreshTerminalGovernor();
              })
              .catch((error) => setGovernorError(String(error)))
              .finally(() => setGovernorBusy(false));
          }}
          onResume={() => {
            if (governorBusy) return;
            beginGovernorPromptCooldown(pendingGovernor.id);
            setGovernorBusy(true);
            setGovernorError(null);
            void ipc
              .terminalGovernorResume(pendingGovernor.id)
              .then(() => {
                refreshTerminalGovernor();
              })
              .catch((error) => setGovernorError(String(error)))
              .finally(() => setGovernorBusy(false));
          }}
          onStop={() => {
            if (governorBusy) return;
            beginGovernorPromptCooldown(pendingGovernor.id);
            setGovernorBusy(true);
            setGovernorError(null);
            void ipc
              .terminalGovernorStop(
                pendingGovernor.id,
                pendingGovernor.budget_generation,
                pendingGovernor.stop_request_id,
              )
              .then(() => {
                setActiveGovernorRequestId(null);
                resolveAttentionByKey(
                  governorAttentionKey(pendingGovernor.id),
                  "answered",
                );
                refreshTerminalGovernor();
              })
              .catch((error) => setGovernorError(String(error)))
              .finally(() => setGovernorBusy(false));
          }}
          onDismiss={() => {
            const request = pendingGovernor.grant_request;
            if (!request) return;
            dismissTerminalMemoryPromptsForWindow();
            beginGovernorPromptCooldown(pendingGovernor.id);
            setActiveGovernorRequestId(null);
            resolveAttentionByKey(
              governorAttentionKey(pendingGovernor.id),
              "dismissed",
            );
            setGovernorError(null);
          }}
          />
        )}
        {attentionFallbackVisible && deliveredToasts.map((t) => (
          <NoticeToast
            key={t.id}
            item={t}
            onDismiss={() => dismissToast(t.id)}
            onFollow={() => void followAttention(t)}
          />
        ))}
        </div>
      )}
      <ProjectWorkspaceProgress/>
      <ShareTerminalHost/>
      <TitleBar
        projects={ws.projects}
        openProjects={openProjects}
        activeId={shownActiveId}
        allMode={allMode}
        windowMachine={windowMachine}
        joinMachines={allMode ? allPlan.joinMachines : undefined}
        visiting={visitingTabs}
        liveElsewhere={liveElsewhere}
        pendingCount={pendingCount}
        collabActive={collabTick >= 0 && (collab.current?.activeCount ?? 0) > 0}
        tabDragId={tabDrag.dragId}
        tabDragOffsetX={tabDrag.dragOffsetX}
        tabDragItemProps={tabDrag.itemProps}
        hibernated={hibernated}
        showHints={projectHints}
        notifCount={notifBadge.count}
        notifUrgency={notifBadge.urgency}
        onOpenNotifications={openNotifications}
        onOpenProject={(id) => void openProject(id)}
        onSelectProject={chooseShownProject}
        onCloseProject={handleCloseProject}
        onHibernateProject={hibernateProject}
        onTogglePinProject={togglePinProject}
        onHibernateWorkspace={hibernateWorkspace}
        onWakeProject={wakeProject}
        onEditProject={editProject}
        onStopCollab={stopCollab}
        onNewProject={newProject}
        onManageProjects={openManager}
        projectIcons={projectIcons}
      />

      <div className="app-body">
        {openProjects.length === 0 && (
          <Welcome
            projects={ws.projects}
            hibernated={hibernated}
            onOpen={(id) => void openProject(id)}
            onNew={() => setDialog({ mode: "new" })}
            onDelete={(id) => {
              const p = wsRef.current.projects.find((x) => x.id === id);
              if (p) setConfirmDelete(p);
            }}
          />
        )}
        {/* A project that is asleep and not being woken has no ProjectView at
            all — that is the saving. It's the frost, and a button. */}
        {openProjects
          .filter((p) => showsWakeScreen(p.id) && !liveElsewhere.has(p.id))
          .map((p) => (
            <div
              key={p.id}
              className="project-view"
              style={{ display: p.id === shownActiveId ? "flex" : "none" }}
            >
              <HibernationView
                project={p}
                snapshot={hibernated[p.id]}
                progress={null}
                onWake={() => wakeProject(p.id)}
                onDiscard={() => discardHibernation(p.id)}
              />
            </div>
          ))}
        {openProjects
          .filter((p) => !showsWakeScreen(p.id))
          .map((p) => (
            <ProjectView
              key={p.id}
              project={p}
              visible={p.id === shownActiveId}
              allSessions={allMode ? (allPlan.joins.get(p.id) ?? NO_SESSIONS) : undefined}
              restore={waking[p.id]?.snapshot ?? null}
              onRestoreStep={handlersFor(p.id).onRestoreStep}
              onRestored={handlersFor(p.id).onRestored}
              zen={zen}
              allProjects={allProjectRoots}
              events={agentEvents}
              hookPath={hookPath}
              terminalGovernor={terminalGovernor}
              onTerminalQuotaGroupsChange={onTerminalQuotaGroupsChange}
              relay={relay}
              dismissedPending={dismissedPending}
              onDismissPending={dismissPending}
              onEdit={handlersFor(p.id).onEdit}
              onNotice={notify}
              onShareContext={handlersFor(p.id).onShareContext}
              onLinkProject={handlersFor(p.id).onLinkProject}
              onSaveCustomTasks={handlersFor(p.id).onSaveCustomTasks}
              onSaveIntegrations={handlersFor(p.id).onSaveIntegrations}
              onPersistVibeTarget={handlersFor(p.id).onPersistVibeTarget}
              onPersistVibeSetup={handlersFor(p.id).onPersistVibeSetup}
            />
          ))}
        {/* "All workspaces": a project asleep here but running elsewhere, and
            projects only other machines have. Terminals only (AllWorkspacesView). */}
        {openProjects
          .filter((p) => liveElsewhere.has(p.id) && showsWakeScreen(p.id))
          .map((p) => {
            const sessions = allPlan.joins.get(p.id) ?? NO_SESSIONS;
            return (
              <AllWorkspacesView
                key={`all:asleep:${p.id}`}
                projectKey={`all:asleep:${p.id}`}
                here={windowMachineName}
                name={p.name}
                machines={[...new Set(sessions.map((s) => s.machineName))]}
                sessions={sessions}
                visible={p.id === shownActiveId}
                onWake={() => wakeProject(p.id)}
              />
            );
          })}
        {allMode &&
          allPlan.visiting.map((v) => (
            <AllWorkspacesView
              key={v.id}
              projectKey={v.id}
              here={windowMachineName}
              name={v.name}
              machines={v.machines}
              sessions={v.sessions}
              visible={v.id === shownActiveId}
            />
          ))}

        {/* The frost, layered over the project area. Going to sleep it forms
            over the live workspace; waking, it stays put while the workspace
            rebuilds underneath and only then dissolves. */}
        {freezing && freezingProject && (
          <div className="hib-layer">
            <FreezeOverlay
              project={freezingProject}
              snapshot={freezing.snapshot}
              leaving={Boolean(freezing.leaving)}
            />
          </div>
        )}
        {Object.entries(waking).map(([id, w]) => {
          const project = ws.projects.find((p) => p.id === id);
          if (!project || id !== shownActiveId) return null;
          return (
            <div key={id} className="hib-layer">
              <HibernationView
                project={project}
                snapshot={w.snapshot}
                progress={w.progress}
              />
            </div>
          );
        })}
      </div>

      {!activeBuildMode && updateAvail && (
        <UpdateToast
          update={updateAvail}
          progress={updateProgress}
          onOpenDownloads={openDownloadsPage}
          onInstall={installAndRestart}
          onOpenReleaseNotes={() => openReleaseNotes(updateAvail.info)}
          onDismiss={dismissUpdate}
        />
      )}
      {!activeBuildMode && releaseNotes && !updateAvail && (
        <ReleaseNotesToast
          release={releaseNotes}
          onOpen={() => openReleaseNotes(releaseNotes)}
          onDismiss={dismissReleaseNotes}
        />
      )}

      {companionVisible && (
        <Companion
          notices={deliveredToasts}
          onDismissNotice={dismissToast}
          onFollowNotice={(item) => void followAttention(item)}
          onInstallCli={openBrainConnect}
          onRetry={() => void launchCompanion()}
          proposal={proposal}
          onAnswerProposal={(accepted) => {
            if (!proposal) return;
            // Answering retires the attention item too. Dismissing the *card*
            // never did — the question was outstanding until answered, which
            // is exactly the distinction attention.ts draws.
            if (proposal.attentionId) {
              resolveAttention(proposal.attentionId, accepted ? "answered" : "dismissed");
            }
            proposal.resolve({ accepted });
            setProposal(null);
          }}
        />
      )}

      {notifOpen && (
        <NotificationCenter
          items={visibleAttention}
          onFollow={(item) => void followAttention(item)}
          onClose={() => setNotifOpen(false)}
        />
      )}

      {manager && (
        <ProjectManager
          projects={ws.projects}
          openIds={ws.openIds}
          hibernated={hibernated}
          onHibernate={hibernateProject}
          onWake={wakeProject}
          onOpen={(id) => void openProject(id)}
          onNew={() => {
            setManager(false);
            setDialog({ mode: "new" });
          }}
          onEdit={(p) => {
            setManager(false);
            setDialog({ mode: "edit", project: p });
          }}
          onRequestDelete={setConfirmDelete}
          onClose={() => setManager(false)}
        />
      )}

      {confirmClose && (() => {
        const roots = confirmClose.components.map((c) => c.path);
        // Agents with something outstanding — a question or a permission
        // prompt. Named for what it is: this list is filtered to agents that
        // are *blocked*, and the sentence below used to call them "actively
        // working", which is the opposite of its own input.
        const blockedAgents = pendingForRoots(allPending, roots).filter(
          (i) => i.kind !== "idle",
        );
        const isAsleep = confirmClose.id in hibernated;
        const metaLine = confirmClose.components
          .map((c) => `${c.label}  ${c.path}`)
          .join("\n");
        const extraActions: import("./components/Dialog").DialogAction[] = [];
        if (!isAsleep) {
          extraActions.push({
            label: "❄ Hibernate",
            onClick: () => {
              const id = confirmClose.id;
              setConfirmClose(null);
              hibernateProject(id);
            },
          });
        }
        extraActions.push({
          label: "Close project",
          primary: true,
          onClick: () => {
            const id = confirmClose.id;
            setConfirmClose(null);
            void closeProject(id);
          },
        });
        return (
          <Dialog
            key={confirmClose.id}
            variant="danger"
            title={`Close ${confirmClose.name}?`}
            body={
              blockedAgents.length > 0
                ? `${blockedAgents.length === 1 ? "1 agent is waiting on you" : `${blockedAgents.length} agents are waiting on you`} — closing will discard ${blockedAgents.length === 1 ? "its question" : "their questions"}. All terminals and servers will be stopped.`
                : "All terminals, agents, and servers in this project will be stopped."
            }
            meta={metaLine}
            dismissLabel="Keep open"
            onDismiss={() => setConfirmClose(null)}
            actions={extraActions}
          />
        );
      })()}

      {confirmDelete && (
        <Dialog
          variant="danger"
          title={`Delete project ${confirmDelete.name}?`}
          body="Removes it from Canopy only — the folders on disk are untouched. If it is open, its terminals (and anything running in them) will be closed."
          dismissLabel="Cancel"
          onDismiss={() => setConfirmDelete(null)}
          actions={[
            {
              label: "Delete",
              primary: true,
              onClick: () => {
                deleteProject(confirmDelete.id);
                setConfirmDelete(null);
              },
            },
          ]}
        />
      )}

      <MeshJobInbox jobs={meshJobs} workspaces={ws.projects.map((p) => p.name)} checkoutsKey={ws.projects.flatMap((p) => p.components.map((c) => c.path)).join("\n")} onClone={cloneProject} />

      <PlanGateHost />

      {ask && (
        <AskDialog
          question={ask.question}
          options={ask.options}
          onAnswer={(answer) => {
            ask.resolve(answer);
            resolveAttention(ask.attentionId, "answered");
            setAskQueue((queue) => queue.filter((item) => item !== ask));
          }}
        />
      )}

      {dialog && (
        <ProjectDialog
          existing={dialog.mode === "edit" ? dialog.project : undefined}
          initialCloneUrl={dialog.mode === "new" ? dialog.cloneUrl : undefined}
          onSave={saveProject}
          onCancel={() => setDialog(null)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          initialTab={settingsOpen.tab}
          onClose={() => setSettingsOpen(null)}
          projects={ws.projects.map((p) => ({ id: p.id, name: p.name, roots: p.components.map((c) => c.path) }))}
          onOpenRules={(id, cwd) => {
            // Bring the project to the front first; its view listens for the
            // open-rules event once it is mounted.
            void openProject(id).then(() => setTimeout(() => openRules({ cwd }), 120));
          }}
        />
      )}
      {helpOpen && (
        <HelpDialog
          onClose={() => setHelpOpen(false)}
          onReplayIntro={() => {
            setHelpOpen(false);
            setOnboarding(true);
          }}
        />
      )}
      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
      {quitStopAll && (
        <QuitStopAllDialog
          ask={quitStopAll}
          onCancel={() => setQuitStopAll(null)}
          onQuit={quitApp}
        />
      )}
      {onboarding && (
        <Onboarding
          onClose={() => {
            markOnboarded();
            setOnboarding(false);
          }}
          onCreateProject={() => {
            markOnboarded();
            setOnboarding(false);
            setDialog({ mode: "new" });
          }}
        />
      )}
      <Dictation notify={notify} />
      <ShareDialogHost />
      {/* The brain's connection: probes at start, re-checks after a sign-in,
          and opens "Connect your brain" for the chip and every call to action. */}
      <BrainConnectHost />
      <SessionDocHost />
      <LiveRoomsHost />
      {/* Last, and once: every `title` in the app is drawn by this one bubble
          instead of the webview's native grey box. */}
      <TooltipLayer />
    </div>
  );
}
