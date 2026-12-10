// Project model + persistence. A project is the unit of work: a name plus one
// or more labeled component directories (frontend, backend, ...). The whole
// workspace (projects, which are open, which is active) persists via the Rust
// core to ~/.canopy/projects.json.
import { customAcpRunner, type CustomAcpConfig } from "./acp/providers";
import { invoke, invokeDesktop } from "./host";
import type { CustomMicroTask } from "./microTasks";
import type { ProjectIcon } from "./projectIcon";
import { getSettings, updateSettings } from "./settings";
import { defaultLens, withProjectLens } from "./projectLens";
import { checkoutKey } from "./paths";
import { currentPlatform, type Platform } from "./shortcuts";
import { SESSION_ID_TOKEN, type RemoteCli } from "../shared/model";
import { DEFAULT_AGENT_CLI_ID } from "../shared/agentCliIdentity";
import {
  normalizeProjectIntegrationState,
  type ProjectIntegrationState,
} from "./projectIntegrations";
import {
  CLAUDE_ACP_RUNNER,
  CLAUDE_RUNNER,
  CODEX_ACP_RUNNER,
  CURSOR_ACP_RUNNER,
  OPENCODE_ACP_RUNNER,
  CODEX_RUNNER,
  CURSOR_RUNNER,
  KIRO_RUNNER,
  type StructuredRunner,
} from "./structuredRunners";
import {
  MODEL_SWITCH,
  modelSwitchFor as legacyModelSwitchFor,
  type ModelSwitch,
} from "./agentModels";

export interface RunCommand {
  id: string;
  name: string;
  command: string;
  /** Agent-proposed setup commands stay argv-native. `command` remains the
   * legacy/display spelling until every old project has migrated. */
  argv?: string[];
  cwd?: string;
  purpose?: "serve" | "check" | "worker" | "setup";
  /** Setup discovered by Build is automatic only when it is local and
   * reversible (installing declared dependencies, applying a local migration).
   * A managed database migration is deliberately recorded but never run just
   * because the project was opened. */
  automatic?: boolean;
  readiness?:
    | { kind: "http"; path: string; timeoutMs?: number }
    | { kind: "port"; timeoutMs?: number }
    | { kind: "process-alive"; timeoutMs?: number }
    | { kind: "one-shot"; timeoutMs: number };
}

/** What a component is, as established by project setup rather than guessed
 *  from its directory name. Optional because most projects predate setup and
 *  because a person may add a component by hand; absent means unknown, which
 *  callers must treat as "say nothing", never as "web". */
export type ComponentRole =
  | "web" | "api" | "worker" | "database" | "mobile"
  | "library" | "tooling" | "other";

export interface Component {
  id: string;
  label: string;
  path: string;
  /** Named run commands (dev server, worker, ...) launched in this dir. */
  commands?: RunCommand[];
  role?: ComponentRole;
}

export interface VibeConfig {
  version: 1;
  enabled: boolean;
  /** A discovery that finished without a persistable setup. This is durable
   *  because failure is still an outcome: reopening the app must not launch
   *  another billed repository survey unless the person explicitly retries. */
  discovery?: {
    status: "failed" | "stale";
    attemptedAt: number;
    message: string;
  };
  componentId?: string;
  runCommandId?: string;
  setupRevision?: string;
  requiredProcesses?: Array<{
    componentId: string;
    runCommandId: string;
    /** Other long-lived runs that must be ready before this one starts. */
    dependsOn?: Array<{ componentId: string; runCommandId: string }>;
    reason?: string;
    requiredFor?: "preview" | "project";
  }>;
  /** Observed runtime/data flow. This is evidence for Build and repair, not a
   * permission to edit the other component. */
  componentLinks?: Array<{
    fromComponentId: string;
    toComponentId: string;
    kind: "http" | "queue" | "database" | "library" | "other";
    description: string;
  }>;
  dataStores?: Array<{
    id: string;
    label: string;
    engine: "postgresql" | "mysql" | "sqlite" | "other";
    mode: "local" | "managed";
    providerId: string | null;
    componentIds: string[];
    schemaPaths: string[];
    migrationPaths: string[];
    latestMigration: string | null;
    migrate?: { componentId: string; runCommandId: string };
    status?: { componentId: string; runCommandId: string };
  }>;
  externalServices?: Array<{
    id: string;
    providerId: string | null;
    label: string;
    purpose: string;
    requiredForPreview: boolean;
    componentIds: string[];
    requiredEnvNames: string[];
  }>;
}

export interface Project {
  /** Server-supplied shared project access; UI hint only, host enforces writes. */
  readOnly?: boolean;
  id: string;
  name: string;
  /** On a workspace copy of a project: the id of the project on the Mac it was
   *  mirrored from (src/remoteExecution/mirror.ts). See placement/identity.ts. */
  mirroredFrom?: string;
  /** The mirror stopped partway: this copy is not complete yet. */
  mirrorIncomplete?: boolean;
  /** The same project on other machines: `{env, id}` per machine. Set when a
   *  project that began on a workspace is brought to this Mac (docs/teleport-design.md). */
  linkedTo?: { env: string; id: string }[];
  /** Pinned in the project tab strip: kept at the front, in place, whatever
   *  else is opened, closed or dragged. */
  pinned?: boolean;
  /** The tab icon the user chose (projectIcon.ts). Absent means auto: the
   *  favicon or app icon found in the project's own folders, if any. */
  icon?: ProjectIcon;
  components: Component[];
  /** Let agent sessions in this project see each other's recent work. Off by
   *  default: it puts one session's prompts into another's context, which is
   *  the user's call to make, not ours. */
  shareContext?: boolean;
  /** Micro-tasks the user wrote themselves (Tasks panel). Per project, not
   *  per app: a task is written against one codebase's conventions — "Prod DB
   *  backup", "changelog entry" — and offering it in every other project is
   *  offering a job that doesn't apply there. Lives on the project so it
   *  travels with an exported project file. */
  customTasks?: CustomMicroTask[];
  /** Portable, non-secret configuration for the project's Build lens. */
  vibe?: VibeConfig;
  /** Durable operational facts for linked providers and environments. Secrets
   * stay in the provider/credential store; only safe identifiers, endpoints,
   * observations and deployment history travel with the project. */
  integrations?: ProjectIntegrationState;
}

/** Record only the discovery outcome on the freshest project value. Survey
 * failures can arrive many minutes after they started; replacing the whole
 * captured project here would erase components or settings edited meanwhile. */
export function recordVibeDiscoveryFailure(
  project: Project,
  message: string,
  attemptedAt: number = Date.now(),
): Project {
  return {
    ...project,
    vibe: {
      version: 1,
      enabled: project.vibe?.enabled === true,
      discovery: { status: "failed", attemptedAt, message },
    },
  };
}

export interface WorkspaceState {
  projects: Project[];
  openIds: string[];
  activeId: string | null;
}

export const emptyWorkspace: WorkspaceState = {
  projects: [],
  openIds: [],
  activeId: null,
};

type LegacyVibeConfig = {
  version?: unknown;
  enabled?: unknown;
  component?: unknown;
  runCommand?: unknown;
  componentId?: unknown;
  runCommandId?: unknown;
};

const nonBlankId = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/** A small stable hash for IDs adopted from legacy array entries. These IDs are
 * persisted on the same load, but determinism also makes an interrupted first
 * migration produce exactly the same project structure next time. */
function legacyId(prefix: string, seed: string, reserved: Set<string>): string {
  let attempt = 0;
  while (true) {
    const input = attempt === 0 ? seed : `${seed}\0${attempt}`;
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
      hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193);
    }
    const id = `${prefix}_${(hash >>> 0).toString(36)}`;
    if (!reserved.has(id)) {
      reserved.add(id);
      return id;
    }
    attempt += 1;
  }
}

const idCounts = (values: unknown[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const value of values) {
    const id = nonBlankId(value);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
};

/** Give old project structures durable identity exactly once. Existing unique
 * IDs survive unchanged; missing or duplicate IDs get deterministic replacements.
 * Legacy vibe labels/names migrate only when both matches are unambiguous. */
export function normalizeProjectStructure(project: Project): Project {
  const rawComponents = project.components ?? [];
  const componentCounts = idCounts(rawComponents.map((component) => component.id));
  const commandCounts = idCounts(
    rawComponents.flatMap((component) =>
      (component.commands ?? []).map((command) => command.id),
    ),
  );
  // Reserve duplicate spellings too. They are all replaced, but a generated ID
  // must not accidentally revive an ambiguous reference to the old spelling.
  const reservedComponentIds = new Set(componentCounts.keys());
  const reservedCommandIds = new Set(commandCounts.keys());
  let changed = false;

  const integrations = project.integrations == null
    ? undefined
    : normalizeProjectIntegrationState(project.integrations);
  if (
    project.integrations != null &&
    JSON.stringify(integrations) !== JSON.stringify(project.integrations)
  ) changed = true;

  const components = rawComponents.map((component, componentIndex) => {
    const existingComponentId = nonBlankId(component.id);
    const id =
      existingComponentId && componentCounts.get(existingComponentId) === 1
        ? existingComponentId
        : legacyId(
            "cmp",
            `${project.id}\0${componentIndex}\0${component.path}`,
            reservedComponentIds,
          );
    if (id !== component.id) changed = true;

    let commandsChanged = false;
    const commands = component.commands?.map((command, commandIndex) => {
      const existingCommandId = nonBlankId(command.id);
      const commandId =
        existingCommandId && commandCounts.get(existingCommandId) === 1
          ? existingCommandId
          : legacyId(
              "run",
              `${project.id}\0${id}\0${commandIndex}\0${command.name}\0${command.command}`,
              reservedCommandIds,
            );
      if (commandId === command.id) return command;
      commandsChanged = true;
      changed = true;
      return { ...command, id: commandId };
    });
    if (!commandsChanged && id === component.id) return component;
    return { ...component, id, commands };
  });

  const rawVibe = project.vibe as LegacyVibeConfig | undefined;
  let vibe = project.vibe;
  if (rawVibe?.version === 1) {
    // Duplicate command IDs in different components are globally invalid, but
    // an existing v1 pair can still name one exact command. Carry that pair to
    // its replacement ID rather than orphaning a previously usable config.
    const componentId = nonBlankId(rawVibe.componentId);
    const componentIndexes = componentId
      ? rawComponents.flatMap((component, index) =>
          component.id === componentId ? [index] : [],
        )
      : [];
    const componentIndex = componentIndexes.length === 1 ? componentIndexes[0] : null;
    const runCommandId = nonBlankId(rawVibe.runCommandId);
    const commandIndexes =
      componentIndex != null && runCommandId
        ? (rawComponents[componentIndex].commands ?? []).flatMap((command, index) =>
            command.id === runCommandId ? [index] : [],
          )
        : [];
    const commandIndex = commandIndexes.length === 1 ? commandIndexes[0] : null;
    if (componentIndex != null && commandIndex != null) {
      const nextComponentId = components[componentIndex].id;
      const nextRunCommandId = components[componentIndex].commands?.[commandIndex].id;
      if (
        nextRunCommandId &&
        (nextComponentId !== componentId || nextRunCommandId !== runCommandId)
      ) {
        vibe = {
          ...(project.vibe ?? {}),
          version: 1,
          enabled: project.vibe?.enabled === true,
          componentId: nextComponentId,
          runCommandId: nextRunCommandId,
        };
        changed = true;
      }
    }
  } else if (rawVibe && rawVibe.version == null) {
    const componentLabel =
      typeof rawVibe.component === "string" ? rawVibe.component : null;
    const componentMatches = componentLabel
      ? components.filter((component) => component.label === componentLabel)
      : [];
    const selectedComponent =
      componentMatches.length === 1 ? componentMatches[0] : undefined;
    const commandName =
      typeof rawVibe.runCommand === "string" ? rawVibe.runCommand : null;
    const commandMatches =
      selectedComponent && commandName
        ? (selectedComponent.commands ?? []).filter(
            (command) => command.name === commandName,
          )
        : [];
    const selectedCommand = commandMatches.length === 1 ? commandMatches[0] : undefined;
    vibe = {
      version: 1,
      enabled: rawVibe.enabled === true,
      componentId: selectedComponent?.id,
      runCommandId: selectedCommand?.id,
    };
    changed = true;
  }

  // This setup format has not shipped yet. Development builds briefly wrote a
  // target-only v1 shape before agent-owned setup made v1 complete (topology,
  // repository fingerprint, dependencies and services). There is no released
  // compatibility contract to preserve: carrying those partial IDs into state
  // makes Build show the old setup path and lets a later save resurrect them.
  // Reset only the incomplete setup payload; keep the person's enabled choice
  // and every project/component/run command intact. App persists this
  // normalization before rendering the workspace.
  if (vibe) {
    const required = Array.isArray(vibe.requiredProcesses)
      ? vibe.requiredProcesses
      : [];
    const runnableComponents = components.filter((component) =>
      component.commands?.some(
        (command) => command.purpose === "serve" || command.purpose === "worker",
      ),
    );
    const completeRuntime = runnableComponents.every((component) =>
      required.some((process) => process.componentId === component.id),
    ) && required.every((process) => {
      const component = components.find((candidate) => candidate.id === process.componentId);
      const command = component?.commands?.find(
        (candidate) => candidate.id === process.runCommandId,
      );
      if (!component || !command) return false;
      return (process.dependsOn ?? []).every((dependency) => {
        const dependencyComponent = components.find(
          (candidate) => candidate.id === dependency.componentId,
        );
        return dependencyComponent?.commands?.some(
          (candidate) => candidate.id === dependency.runCommandId,
        ) === true;
      });
    });
    const complete =
      vibe.version === 1 &&
      Boolean(nonBlankId(vibe.setupRevision)) &&
      Boolean(nonBlankId(vibe.componentId)) &&
      Boolean(nonBlankId(vibe.runCommandId)) &&
      Array.isArray(vibe.requiredProcesses) &&
      vibe.requiredProcesses.length > 0 &&
      completeRuntime &&
      Array.isArray(vibe.componentLinks) &&
      Array.isArray(vibe.dataStores) &&
      Array.isArray(vibe.externalServices);
    if (!complete) {
      const discovery = vibe.discovery;
      const recordedDiscovery =
        (discovery?.status === "failed" || discovery?.status === "stale") &&
        Number.isFinite(discovery.attemptedAt) &&
        discovery.attemptedAt > 0 &&
        typeof discovery.message === "string" &&
        discovery.message.trim()
          ? discovery
          : nonBlankId(vibe.setupRevision)
            ? {
                status: "stale" as const,
                attemptedAt: 1,
                message: "The saved project setup needs a refresh. Retry discovery when you want Canopy to inspect it again.",
              }
            : undefined;
      const reset: VibeConfig = {
        version: 1,
        enabled: vibe.enabled === true,
        ...(recordedDiscovery ? { discovery: recordedDiscovery } : {}),
      };
      if (
        JSON.stringify(vibe) !== JSON.stringify(reset)
      ) {
        vibe = reset;
        changed = true;
      }
    } else if (vibe.discovery) {
      // A complete setup supersedes the last failed attempt. Keeping both
      // makes a successful project look failed to any surface that reads the
      // durable outcome directly.
      const { discovery: _discovery, ...ready } = vibe;
      vibe = ready;
      changed = true;
    }
  }

  return changed ? { ...project, components, vibe, integrations } : project;
}

/** A missing lens means this project predates the per-project switch. Adopt
 * the onboarding choice once, then persist it with the project so later global
 * changes never override an individual project's selection. */
export function adoptDefaultProjectLens(project: Project): Project {
  if (project.vibe) return project;
  return withProjectLens(project, defaultLens());
}

/** State-level migration seam, mirroring adoptLegacyCustomTasks: stable
 * structure IDs and an initial lens are both adopted once and saved by App. */
export function adoptProjectStructureIds(state: WorkspaceState): WorkspaceState {
  let changed = false;
  const projects = state.projects.map((project) => {
    const normalized = adoptDefaultProjectLens(normalizeProjectStructure(project));
    if (normalized !== project) changed = true;
    return normalized;
  });
  return changed ? { ...state, projects } : state;
}

export async function loadWorkspace(): Promise<WorkspaceState> {
  const raw = await invoke<string>("store_load");
  const parsed = JSON.parse(raw);
  if (parsed == null) return emptyWorkspace;
  if (!Array.isArray(parsed.projects)) {
    throw new Error("saved workspace has no projects array");
  }
  return {
    projects: parsed.projects,
    openIds: Array.isArray(parsed.openIds) ? parsed.openIds : [],
    activeId: parsed.activeId ?? null,
  };
}

/** Custom tasks used to be app-wide, kept in settings. They're a project's
 *  now, so anything left in the old home is handed to the project that was
 *  active when the app last quit — the one it was almost certainly written in —
 *  and the old key is emptied so this runs exactly once. Returns the state
 *  unchanged (same object) when there's nothing to move, which is the case for
 *  everyone after the first launch. */
export function adoptLegacyCustomTasks(state: WorkspaceState): WorkspaceState {
  const legacy = getSettings().customMicroTasks;
  if (legacy.length === 0) return state;
  // Whichever project the tasks land in has to be one that still exists; a
  // stale activeId would otherwise drop them on the floor.
  const has = (id: string | null) => Boolean(id && state.projects.some((p) => p.id === id));
  const home = has(state.activeId)
    ? state.activeId
    : (state.openIds.find(has) ?? state.projects[0]?.id ?? null);
  if (!home) return state;
  const projects = state.projects.map((p) =>
    p.id === home ? { ...p, customTasks: [...(p.customTasks ?? []), ...legacy] } : p,
  );
  updateSettings({ customMicroTasks: [] });
  return { ...state, projects };
}

let workspaceSaveQueue: Promise<void> = Promise.resolve();

export function saveWorkspaceStrict(state: WorkspaceState): Promise<void> {
  const data = JSON.stringify(state, null, 2);
  const write = workspaceSaveQueue.then(() =>
    invoke<void>("store_save", { data }),
  );
  // Keep the queue alive after a failed strict caller; that caller still gets
  // the rejection, while the next autosave is allowed to repair the store.
  workspaceSaveQueue = write.catch(() => {});
  return write;
}

export async function saveWorkspace(state: WorkspaceState): Promise<void> {
  try {
    await saveWorkspaceStrict(state);
  } catch (err) {
    console.warn("workspace save failed", err);
  }
}

// ---------- explicit export / import ----------
// The workspace already auto-persists; these back the File menu so a workspace
// can be moved between machines or checked into a repo.

interface WorkspaceFile {
  kind: "canopy.workspace";
  version: 1;
  projects: Project[];
  openIds: string[];
}

interface ProjectFile {
  kind: "canopy.project";
  version: 1;
  project: Project;
}

export const exportWorkspace = (path: string, state: WorkspaceState) =>
  invoke<void>("workspace_export", {
    path,
    data: JSON.stringify(
      {
        kind: "canopy.workspace",
        version: 1,
        projects: state.projects,
        // activeId is deliberately omitted: which tab you were on is a property
        // of a session, not of the workspace being shared.
        openIds: state.openIds,
      } satisfies WorkspaceFile,
      null,
      2,
    ),
  });

export const exportProject = (path: string, project: Project) =>
  invoke<void>("workspace_export", {
    path,
    data: JSON.stringify(
      { kind: "canopy.project", version: 1, project } satisfies ProjectFile,
      null,
      2,
    ),
  });

/** Read a workspace or single-project file. Throws with a readable message
 *  rather than silently importing something that isn't ours. */
export async function importFile(
  path: string,
): Promise<{ projects: Project[]; openIds: string[] }> {
  const raw = await invoke<string>("workspace_import", { path });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Not a canopy file (invalid JSON)");
  }
  // The two file kinds have conflicting `kind` literals, so widen rather than
  // intersect before narrowing.
  const obj = parsed as {
    kind?: string;
    project?: Project;
    projects?: Project[];
    openIds?: string[];
  };
  if (obj?.kind === "canopy.project" && obj.project) {
    const project = adoptDefaultProjectLens(normalizeProjectStructure(obj.project));
    return { projects: [project], openIds: [project.id] };
  }
  if (obj?.kind === "canopy.workspace" && Array.isArray(obj.projects)) {
    return {
      projects: obj.projects.map((project) =>
        adoptDefaultProjectLens(normalizeProjectStructure(project)),
      ),
      openIds: Array.isArray(obj.openIds) ? obj.openIds : [],
    };
  }
  throw new Error("Not a canopy workspace or project file");
}

export const newProjectId = () =>
  `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export const newComponentId = () =>
  `cmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export const newRunCommandId = () =>
  `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

// ---------- Agent CLI launcher registry ----------

/** Where an unattended run lands, for the CLIs whose working mode depends on it.
 *
 *  Empty for a task that runs in the checkout it was launched from: there is
 *  nothing outside the cwd it needs. */
export interface UnattendedContext {
  /** Directories the run must be able to write to besides its own cwd. Today
   *  this is the git common directory of a worktree — `<repo>/.git`, which holds
   *  the index, the refs and the objects of every linked worktree — because a
   *  task that cannot write there cannot stage, commit or branch. Not the repo's
   *  working files: isolating the task from those is the reason it is in a
   *  worktree at all. */
  writableRoots?: readonly string[];
}

export interface AgentCli {
  id: string;
  /** Historical registry ids accepted when reading durable state. Display-name
   * changes never belong here; `name` can change without a migration. */
  aliases?: readonly string[];
  name: string;
  /**
   * The executable to run. This is the *resolved* binary: an entry the user has
   * rebound (Settings → Agents) carries their command here, not the name the
   * vendor ships. Read it freely — every consumer gets the override for free,
   * which is the whole point of resolving once at the registry rather than
   * teaching twenty call sites about overrides.
   */
  bin: string;
  /** Fallback glyph for the terminal tab strip; the menu uses the brand SVG
   *  registered under the same `id` in components/icons.tsx. */
  icon: string;
  /** Optional brand accent projected to remote surfaces. */
  brandColor?: string;
  /**
   * One-click install command, when there is a package Canopy knows how to
   * fetch. Absent for an entry the user added themselves: nothing here knows
   * where an in-house CLI comes from, so the launcher must say "not found"
   * rather than offer an install that cannot exist.
   */
  install?: string;
  /**
   * Packages that ship this CLI, as the resolver reports them (see
   * agentid.rs): `npm:<name>` from the nearest package.json, `brew:<formula>`
   * from the Cellar path, `py:<module>` from a console script's entry import.
   *
   * This is what identifies a CLI that was installed under another name — an
   * enterprise build of Claude Code invoked as `acme-claude` still resolves to
   * `npm:@anthropic-ai/claude-code`. Derived from `install` above, so it stays
   * as verified as the rest of the entry; CLIs shipped as opaque single
   * binaries (agy) have no package to name and are matched by `bin` alone.
   */
  pkgs?: string[];
  /**
   * Command that reopens an earlier conversation *by its session id*, or
   * undefined when the CLI cannot do that.
   *
   * Only fill this in for syntax verified against the CLI's own help or arg
   * parser. A wrong flag doesn't error — it silently starts a *fresh* session
   * while the UI claims the context was restored, which is worse than offering
   * nothing. Some CLIs genuinely cannot do this and stay undefined on purpose:
   *   - aider: only `--restore-chat-history`, and it is per-directory.
   *
   * Callers must never invoke this with an empty id: `amp threads continue`
   * with no id silently continues the most recent thread, and `codex resume`
   * with no id opens an interactive picker that just hangs in a PTY nobody is
   * watching. See restoreCommand().
   */
  resume?: (sessionId: string) => string;

  /** True when `bin` came from the user's override rather than the entry's own
   *  name. Suppresses the update badge: `latestUrl` points at the public
   *  registry, and nagging someone to overwrite a sanctioned enterprise build
   *  with a public release is worse than showing no version at all. */
  rebound?: boolean;

  /** True for an entry the user added rather than one Canopy ships (see
   *  CustomAgentCli). Read where "we know nothing else about this CLI" changes
   *  what a surface may claim — there is no installer to offer and no vendor
   *  whose logo it could wear. */
  custom?: boolean;

  /**
   * Command that starts the CLI with an opening prompt already in hand.
   *
   * Same rule as `resume`: only fill this in where the syntax is verified,
   * because a wrong flag doesn't error — it starts a session that silently
   * ignores the prompt, or worse, runs headless and exits. When this is
   * absent Canopy launches the CLI bare and types the prompt into it once
   * the TUI is up, which works everywhere but is a beat slower.
   */
  prompt?: (text: string) => string;

  /**
   * Registry endpoint whose JSON carries the newest published version — npm's
   * `/<pkg>/latest` doc or PyPI's `/pypi/<pkg>/json`. Absent for CLIs shipped
   * by opaque installer scripts (agy, omp): there is no registry to ask, so
   * they simply never show an update badge — never guess a version source.
   */
  latestUrl?: string;

  /**
   * The CLI's own self-update command, when it has one. Preferred over
   * re-running `install`: an npm install can shadow a native install (claude's
   * curl installer vs npm), whereas the self-updater updates in place.
   */
  update?: string;

  /** PyPI distribution that ships a Python CLI (`aider-chat`). Lets the
   *  version probe name the venv-owned upgrade (pipx / uv / that venv's pip)
   *  instead of a `python3 -m pip` that may write somewhere else entirely. */
  pipPackage?: string;

  /** How this CLI is kept current while Settings → Agents → "Keep agent CLIs
   *  up to date" is on — see AgentCliAutoUpdate. Absent (a custom CLI) means
   *  Canopy knows no safe unattended route and never tries one. */
  autoUpdate?: AgentCliAutoUpdate;

  /**
   * The CLI's own "never stop to ask permission" flag, when it has one.
   * Appended to every launch — fresh, prompted, and resumed — while
   * Settings → Agents → "Skip permission prompts" is on.
   *
   * Same rule as `resume`: only syntax verified against the CLI's own --help
   * goes in here, because a guessed flag either refuses to launch or silently
   * means something else. Absent means the CLI simply launches as it always
   * did and keeps asking (amp: its help names no such flag).
   */
  skipPermissions?: string;
  /** Arguments every interactive session of this CLI carries (bare launch,
   *  prompt, resume), whatever the permission settings. */
  sessionArgs?: string;
  /** Subcommand a bare interactive launch must name because the CLI's
   *  session options (`skipPermissions`, `execution` flags) belong to it,
   *  not to the top level. kiro-cli: `--trust-all-tools`, `--model` and
   *  `--effort` are `chat` options, so `kiro-cli --agent canopy
   *  --trust-all-tools` fails with "unexpected argument". */
  launchSubcommand?: string;

  /**
   * Default automatic working mode for every Canopy launch and restore.
   * Prefer the CLI's reviewed/scoped mode; `skipPermissions` remains the
   * explicit override. Only verified CLI syntax belongs here.
   * A function can add sandbox roots for an isolated worktree.
   */
  unattended?: string | ((ctx: UnattendedContext) => string);

  /** Environment required by the automatic mode. Applied whenever the
   * command carries `unattended`, including manual and remote launches. */
  unattendedEnv?: [string, string][];

  /**
   * Workflow-facing capabilities for this agent type. The canvas, schema
   * validator and launcher all read this same descriptor, so supporting a new
   * configurable CLI is one registry change rather than a switch in every
   * consumer. An absent descriptor still permits the CLI as a reusable agent,
   * but exposes no launch-time configuration Canopy cannot verify.
   */
  execution?: AgentExecutionSpec;

  /** Product behavior declared by the CLI adapter. Consumers ask for a
   * capability and never infer it from the vendor id. */
  capabilities?: AgentCliCapabilities;

  /** Verified non-interactive transport, owned by this CLI's adapter. */
  structuredRunner?: StructuredRunner;
  /** The same agent over ACP. Wins over `structuredRunner` unless the person
   *  turned "Use ACP" off (settings.acpAgents). */
  acpRunner?: StructuredRunner;

  /** Verified interactive model control, when this CLI exposes one. */
  modelSwitch?: ModelSwitch;
}

/**
 * Who keeps a CLI up to date, and on what evidence.
 *
 * "native": the CLI updates itself in the background. Canopy leaves that
 * alone while the setting is on (running `update` as well would only race
 * it), and while it is off sets `disableEnv` in every agent process it
 * starts. The exception is an install a package manager owns (Homebrew),
 * which native updaters do not touch: that one Canopy upgrades itself.
 *
 * "canopy": Canopy runs the install-matched command — the package manager
 * that owns the PATH winner when the probe can tell (brew / npm / pnpm /
 * pipx / uv / the venv's pip), else the CLI's own `update` — about once a
 * day, only when outdated (or when there is no registry to ask), and never
 * while the CLI is running. Never `install`: re-running an installer
 * unattended can put a second copy somewhere else on PATH.
 *
 * Only a *documented* "don't update" variable belongs in `disableEnv`, with
 * the evidence grade in `verification.source`; a CLI whose off-switch is a
 * user config file (amp.updates.mode, codex check_for_update_on_startup)
 * gets none — Canopy never rewrites a CLI's own settings file.
 */
export interface AgentCliAutoUpdate {
  mechanism: "native" | "canopy";
  disableEnv?: readonly (readonly [string, string])[];
  verification: { cliVersion: string; checkedOn: string; source: string };
}

export interface AgentCliCapabilities {
  profiles?: true;
  managedIntegration?: true;
  conversationTransfer?: true;
  /** Launch flags a resume must repeat, or the moved session changes model. */
  resumeKeeps?: readonly string[];
  remoteIntegration?: true;
  approvalInput?: "keystroke";
  terminalMinimumContrast?: number;
  eventSessionLookup?: true;
  /** Usage snapshots belong to one conversation and must not fall back to the
   *  newest machine-wide store entry when no active session is known. */
  planUsageRequiresSession?: true;
  /** Conversation history is not safely restorable without a human prompt. */
  restoreRequiresHumanPrompt?: true;
  /** A locally unobservable subscription limit worth disclosing beside usage. */
  usageLimitNote?: {
    text: string;
    command?: string;
  };
  routingModelFamily?: "anthropic" | "openai" | "google";
  /** Family whose launch-time menu may be refined from a donor catalogue. */
  refreshModelCatalog?: "anthropic" | "openai" | "google";
  /** Primary model vendor owned by this single-vendor CLI, used to infer
   *  the CLI when a caller delegates by bare model name (e.g. "sonnet 5.5"). */
  modelProvider?: "anthropic" | "openai" | "google" | "xai";
  /** True when the Rust host allowlists a non-PTY model-list command for this
   *  CLI (`MODEL_DONORS`) so sub-agent spawning can refine names against live
   *  account models. */
  liveModelCatalog?: true;
  /** Human-friendly CLI names/spellings accepted by `canopy_spawn_agent` in
   *  addition to `id`, `name`, `bin`, and historical `aliases`. */
  spawnNames?: readonly string[];
  /** Verified shorthand model aliases accepted verbatim by `--model`. */
  modelAliases?: readonly string[];
  /** Model prefix prepended when stripping the CLI name leaves a bare version
   *  (e.g. `"grok 4.7"` -> `"4.7"` -> `"grok-4.7"`). */
  modelVersionPrefix?: string;
  /** Other instruction namespaces implied when this CLI is installed. */
  instructionCompanions?: readonly string[];
  conversationStore?: {
    path: string;
    note?: string;
    open: "session" | "file";
  };
}

export interface AgentConfigChoice {
  value: string;
  label: string;
  hint?: string;
}

export interface AgentConfigField {
  key: string;
  label: string;
  control: "text" | "select" | "model" | "profile";
  placeholder?: string;
  choices?: readonly AgentConfigChoice[];
  /** Model families are resolved through the live/seed catalogue by the UI. */
  modelFamilies?: readonly ("anthropic" | "openai" | "google")[];
}

export interface AgentLaunchArgument {
  flag: string;
  value: string;
}

export interface AgentExecutionSpec {
  fields: readonly AgentConfigField[];
  /** Convert declarative agent configuration into verified CLI arguments. */
  launchArgs: (config: AgentLaunchOptions) => readonly AgentLaunchArgument[];
}

/** Arbitrary manifest-declared configuration, persisted on a reusable agent. */
export type AgentLaunchOptions = Readonly<Record<string, string | undefined>>;

/**
 * A registry entry as authored, before the user's binary override is applied.
 *
 * `resume` and `prompt` take the binary as a second argument rather than
 * spelling it out, so a rebound entry builds `acme-claude --resume <id>` instead
 * of launching a `claude` that isn't there. Writing the name twice is exactly
 * the drift the resolver exists to prevent — and a resume command naming the
 * wrong binary is the silent-failure mode these entries are documented against.
 */
export interface AgentCliDef extends Omit<AgentCli, "resume" | "prompt" | "rebound"> {
  resume?: (sessionId: string, bin: string) => string;
  prompt?: (text: string, bin: string) => string;
  /** A resume spelling Canopy used to write, read back by resumeSessionId
   *  only, so a terminal remembered from it keeps its session and is rebuilt
   *  with today's `resume`. Never launched. */
  legacyResume?: (sessionId: string, bin: string) => string;
}

/** Single-quote a string for a POSIX shell. */
export const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** A binary as it must appear at the head of a shell command line.
 *
 *  Quoted only when it has to be. A rebound CLI can name a path with a space
 *  in it — `/Applications/Acme CLI/bin/claude`, or the `C:\Program Files\…`
 *  that is the standard enterprise install on Windows — and written raw the
 *  shell reads that as a command plus arguments. Everything else is left
 *  exactly as it was: quoting is per-shell (cmd.exe knows nothing of single
 *  quotes) and a bare `claude` needs none, so the quoting only happens for the
 *  values that cannot launch at all today. */
export function shellBin(bin: string): string {
  if (!/\s/.test(bin)) return bin;
  return currentPlatform() === "windows" ? `"${bin}"` : shellQuote(bin);
}

const modelField = (
  modelFamilies: AgentConfigField["modelFamilies"],
  placeholder?: string,
): AgentConfigField => ({ key: "model", label: "Model", control: "model", modelFamilies, placeholder });
const providerField = (placeholder = "anthropic, openai…"): AgentConfigField => ({
  key: "provider", label: "Provider", control: "text", placeholder,
});
const effortField = (values: readonly string[]): AgentConfigField => ({
  key: "effort",
  label: "Effort",
  control: "select",
  choices: values.map((value) => ({ value, label: value })),
});
const profileField: AgentConfigField = {
  key: "profileId", label: "Account", control: "profile",
};
const option = (flag: string, value?: string): AgentLaunchArgument[] =>
  value?.trim() ? [{ flag, value: value.trim() }] : [];
const qualifiedModel = (config: AgentLaunchOptions) => {
  const model = config.model?.trim();
  const provider = config.provider?.trim();
  return model && provider && !model.includes("/") ? `${provider}/${model}` : model;
};

/** The CLIs Canopy ships knowledge of, under the names their vendors use.
 *  Never read this directly to launch or probe anything — read AGENT_CLIS,
 *  which is this list with the user's overrides applied. */
export const BUILTIN_AGENT_CLIS: AgentCliDef[] = [
  {
    id: DEFAULT_AGENT_CLI_ID,
    name: "Claude Code",
    bin: "claude",
    icon: "✳",
    brandColor: "#d97757",
    capabilities: {
      profiles: true,
      managedIntegration: true,
      conversationTransfer: true,
      resumeKeeps: ["--model", "--effort", "--fallback-model"],
      remoteIntegration: true,
      approvalInput: "keystroke",
      routingModelFamily: "anthropic",
      refreshModelCatalog: "anthropic",
      modelProvider: "anthropic",
      spawnNames: ["claude code", "claude-code", "claudecode", "anthropic"],
      modelAliases: [
        "default",
        "fable",
        "opus",
        "sonnet",
        "haiku",
        "best",
        "opusplan",
        "sonnet[1m]",
        "opus[1m]",
      ],
      restoreRequiresHumanPrompt: true,
      usageLimitNote: {
        text: "Claude also caps some models individually each week; that limit isn't exposed locally",
        command: "/usage",
      },
      conversationStore: { path: "~/.claude/projects/**/*.jsonl", open: "session" },
    },
    structuredRunner: CLAUDE_RUNNER,
    acpRunner: CLAUDE_ACP_RUNNER,
    modelSwitch: MODEL_SWITCH.claude,
    install: "npm install -g @anthropic-ai/claude-code",
    pkgs: ["npm:@anthropic-ai/claude-code"],
    latestUrl: "https://registry.npmjs.org/@anthropic-ai/claude-code/latest",
    // Registry argv re-verified against Claude Code 2.1.226 local --help on
    // 2026-08-09. This stamps syntax only; Build's security caveat lives with
    // the structured runner that consumes the flags.
    // Verified: `claude update` self-updates both the npm and native installs.
    update: "claude update",
    // Native and npm installs update themselves in the background; Homebrew
    // and WinGet installs do not (Canopy runs `brew upgrade` for those).
    // `DISABLE_AUTOUPDATER` stops only the background check — `claude update`
    // still works — which is exactly the "off" the setting means. Not
    // `DISABLE_UPDATES`: that also blocks the user's own manual update.
    autoUpdate: {
      mechanism: "native",
      disableEnv: [["DISABLE_AUTOUPDATER", "1"]],
      verification: {
        cliVersion: "2.1.310",
        checkedOn: "2026-10-26",
        source:
          "docs: code.claude.com/docs/en/setup (Auto-updates, Disable auto-updates); `claude update --help`",
      },
    },
    // Verified: `-r, --resume [value]  Resume a conversation by session ID`.
    resume: (id, bin) => `${bin} --resume ${id}`,
    // Verified: claude takes the opening prompt as a positional argument and
    // stays interactive.
    prompt: (text, bin) => `${bin} ${shellQuote(text)}`,
    // Verified: `--dangerously-skip-permissions  Bypass all permission checks.`
    skipPermissions: "--dangerously-skip-permissions",
    // Verified: `--permission-mode <mode>` takes "acceptEdits", "auto",
    // "bypassPermissions", "manual", "dontAsk", "plan". `auto` is the one that
    // keeps working — it auto-approves with a classifier checking each action
    // against the request, and Anthropic's own docs point at it as the
    // "background safety checks with far fewer permission prompts" answer to
    // bypassPermissions. It is also the only value that undoes both halves of
    // what stalls a task: `manual` (the default, asks first thing) and `plan`
    // (reads only, waits for a plan approval).
    //
    // Not `acceptEdits`: it auto-approves edits but still stops at the first
    // shell command. Not `dontAsk`: it never prompts, but it auto-*denies*
    // everything not pre-approved, which is a task that stops without even
    // saying so.
    //
    // Needs Claude Code v2.1.158 or later (auto mode); an older CLI rejects the
    // value at startup, loudly, in a terminal that is on screen. Auto mode
    // being unavailable to the account or model is not an error: verified
    // against an unsupported model, the session starts and falls back to the
    // configured mode.
    unattended: "--permission-mode auto",
    execution: {
      fields: [
        modelField(["anthropic"]),
        effortField(["low", "medium", "high", "xhigh", "max"]),
        profileField,
      ],
      launchArgs: (config) => [
        ...option("--model", config.model),
        ...option("--effort", config.effort),
      ],
    },
  },
  {
    id: "codex",
    name: "Codex CLI",
    bin: "codex",
    icon: "⌬",
    brandColor: "#7a9dff",
    capabilities: {
      profiles: true,
      managedIntegration: true,
      conversationTransfer: true,
      resumeKeeps: ["--model", "-m"],
      remoteIntegration: true,
      approvalInput: "keystroke",
      planUsageRequiresSession: true,
      terminalMinimumContrast: 4.5,
      routingModelFamily: "openai",
      modelProvider: "openai",
      spawnNames: ["codex cli", "codex-cli", "openai codex", "openai"],
      conversationStore: { path: "~/.codex/sessions/**/rollout-*.jsonl", open: "session" },
    },
    structuredRunner: CODEX_RUNNER,
    acpRunner: CODEX_ACP_RUNNER,
    modelSwitch: MODEL_SWITCH.codex,
    install: "npm install -g @openai/codex",
    pkgs: ["npm:@openai/codex"],
    latestUrl: "https://registry.npmjs.org/@openai/codex/latest",
    // Verified against codex-cli 0.162.1 on 2026-10-26: `codex --help` lists
    // `update  Update Codex to the latest version`, and the binary routes it by
    // install method (npm / bun / pnpm / `brew upgrade --cask codex` /
    // standalone installer). Preferred over `install`, which as an updater
    // would put an npm copy beside a brew or standalone one.
    update: "codex update",
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "0.162.1",
        checkedOn: "2026-10-26",
        source: "`codex --help`; `codex update --help`; install-method routing from binary strings",
      },
    },
    // Registry argv re-verified against codex-cli 0.147.0 local help on
    // 2026-08-09 (`codex --help`, `exec --help`, and `exec resume --help`).
    // Verified: `codex resume <SESSION_ID>` — subcommand, id is positional and
    // takes a UUID or a session name.
    resume: (id, bin) => `${bin} resume ${id}`,
    // Verified: codex takes a positional prompt and stays interactive.
    // (`codex exec` is the headless one — deliberately not that.)
    prompt: (text, bin) => `${bin} ${shellQuote(text)}`,
    // Verified: `--dangerously-bypass-approvals-and-sandbox  Skip all
    // confirmation prompts and execute commands without sandboxing`, and
    // `codex resume --help` lists the same flag, so resumes carry it too.
    skipPermissions: "--dangerously-bypass-approvals-and-sandbox",
    // Verified against codex-cli 0.160.1 `codex --help` and `codex resume
    // --help` on 2026-10-08: `--no-daemon  Run without the shared background
    // server, even if it is already running`. Each Canopy terminal runs its
    // own Codex; sharing one background server across them meant a session
    // from a different Codex version (the workspace image's vs one updated
    // into ~/.local) stopped at "Background server has incompatible feature
    // settings" and offered to restart a server another session was using.
    sessionArgs: "--no-daemon",
    // Verified against codex-cli 0.159.1 --help on 2026-10-01:
    // `--approve-for-me  Route approval requests through automatic review using
    // the workspace-write sandbox` — the TUI's "Approve for me" preset, i.e.
    // on-request approvals with approvals_reviewer=auto_review. Codex's auto
    // mode: routine work proceeds, an escalation is reviewed, and what review
    // won't pass is reported back for a human instead of silently failing.
    // `codex resume --help` lists it too, and it parses alongside `-c`.
    //
    // NOT `--ask-for-approval never --sandbox workspace-write`, which this used
    // to be: under `never` the model is told escalations "will be rejected", so
    // a task could never get a permission it needed and nobody was told. And
    // not combined with `-a`/`-s`: clap accepts the mix but declares no
    // precedence. Network stays explicit — workspace-write disables it.
    //
    // `writable_roots` on top, when the launcher names one: workspace-write
    // grants the cwd and $TMPDIR, and a task Canopy isolates runs in a git
    // worktree whose `.git` is a *file* pointing at `<repo>/.git/worktrees/
    // <name>` — outside the cwd, so every `git add` would otherwise have to go
    // through review as an escalation.
    unattended: ({ writableRoots }: UnattendedContext) =>
      [
        "--approve-for-me -c sandbox_workspace_write.network_access=true",
        ...(writableRoots?.length
          ? [
              `-c ${shellQuote(
                `sandbox_workspace_write.writable_roots=${JSON.stringify([...writableRoots])}`,
              )}`,
            ]
          : []),
      ].join(" "),
    execution: {
      fields: [
        modelField(["openai"]),
        effortField(["low", "medium", "high", "xhigh", "max", "ultra"]),
        profileField,
      ],
      launchArgs: (config) => [
        ...option("-m", config.model),
        ...option(
          "-c",
          config.effort
            ? `model_reasoning_effort=${JSON.stringify(config.effort)}`
            : undefined,
        ),
      ],
    },
  },
  {
    id: "amp",
    name: "Amp",
    bin: "amp",
    icon: "⚡",
    brandColor: "#f34e3f",
    capabilities: { profiles: true, managedIntegration: true, spawnNames: ["ampcode"] },
    install: "npm install -g @ampcode/cli",
    // @sourcegraph/amp remains as the compatibility-package identity.
    pkgs: ["npm:@ampcode/cli", "npm:@sourcegraph/amp"],
    latestUrl: "https://registry.npmjs.org/@ampcode/cli/latest",
    update: "amp update",
    // Amp's own checking is `amp.updates.mode` in its settings file ("warn" /
    // "disabled" / "auto") — a user setting Canopy leaves alone, so there is
    // no disableEnv here.
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "0.0.1790913650",
        checkedOn: "2026-10-26",
        source: "`amp update --help` (update|up, --porcelain); `amp --help` settings (amp.updates.mode)",
      },
    },
    // Verified: `amp threads continue <threadId>`; thread ids look like T-<uuid>.
    resume: (id, bin) => `${bin} threads continue ${id}`,
    // No skipPermissions, verified against the owner's manual: today's Amp
    // does not ask before running tools unless permissions are configured
    // (settings-driven — amp.permissions / amp.dangerouslyAllowAll). The old
    // --dangerously-allow-all flag is gone, so there is nothing to append —
    // and a removed flag would refuse to launch. No `unattended` either, for
    // the same reason and with the happier consequence: a CLI that does not
    // stop to ask is already in the mode a task needs.
    execution: { fields: [profileField], launchArgs: () => [] },
  },
  {
    id: "aider",
    name: "Aider",
    bin: "aider",
    icon: "a",
    brandColor: "#14b014",
    capabilities: {
      managedIntegration: true,
      conversationStore: {
        path: "<project>/.aider.chat.history.md",
        note: "No session ids: a hit opens the history file itself.",
        open: "file",
      },
    },
    modelSwitch: MODEL_SWITCH.aider,
    // `-U` makes this the update command too; only-if-needed keeps a global
    // env's shared deps unbumped (the form aider's own docs use, 2026-08-06).
    install: "python3 -m pip install -U --upgrade-strategy only-if-needed aider-chat",
    // The console script imports `aider`; `aider-chat` is only the
    // distribution name, which nothing on disk states.
    pkgs: ["py:aider"],
    latestUrl: "https://pypi.org/pypi/aider-chat/json",
    pipPackage: "aider-chat",
    // No `update`: `aider --upgrade` asks "Run pip install?" before it does
    // anything, so it cannot run unattended. What it then runs is
    // `<its own python> -m pip install --upgrade --upgrade-strategy
    // only-if-needed aider-chat` (aider/utils.py get_pip_install), and the
    // version probe derives exactly that from the console script's shebang —
    // or `pipx upgrade` / `uv tool upgrade` when one of those owns the venv.
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "0.86.2",
        checkedOn: "2026-10-26",
        source: "`aider --help` (--upgrade); aider/versioncheck.py install_upgrade + utils.py get_pip_install",
      },
    },
    // Registry flags (`--read`, `--restore-chat-history`, `--yes-always`, and
    // `--notifications-command`) re-verified together against aider 0.86.2
    // local --help on 2026-08-09. This reconciles the launcher and notification
    // halves against one installed release.
    // Verified: `--yes-always  Always say yes to every confirmation`.
    skipPermissions: "--yes-always",
    // No classifier mode: confirmation automation is the closest equivalent.
    // Explicit-yes shell confirmations may still be declined by Aider.
    unattended: "--yes-always",
    execution: {
      fields: [
        providerField(),
        modelField(["anthropic", "openai", "google"], "provider/model"),
        effortField(["low", "medium", "high"]),
      ],
      launchArgs: (config) => [
        ...option("--model", qualifiedModel(config)),
        ...option("--reasoning-effort", config.effort),
      ],
    },
  },
  // Gemini CLI is gone from this list on purpose: Google killed its "Login
  // with Google" path for individuals (2026-06-18, "migrate to the Antigravity
  // suite") and Antigravity below is its named successor. Offering both meant
  // new users installed the deprecated one. Terminals running `gemini` are
  // still detected as agents (EXTRA_AGENT_BINS keeps the name).
  // Antigravity ships as a single Go binary — the npm package some guides cite
  // doesn't exist.
  {
    id: "agy",
    // "Antigravity", not "Antigravity CLI": Google's own name for the product,
    // and the launcher card wrapped to two lines with the suffix.
    name: "Antigravity",
    bin: "agy",
    icon: "◇",
    capabilities: {
      managedIntegration: true,
      modelProvider: "google",
      liveModelCatalog: true,
      spawnNames: [
        "antigravity",
        "anti-gravity",
        "anti gravity",
        "antigravity cli",
        "antigravity-cli",
        "google antigravity",
        "gemini",
      ],
      modelVersionPrefix: "gemini",
      instructionCompanions: ["gemini"],
      conversationStore: {
        path: "~/.gemini/antigravity-cli/conversations/*.db",
        note: "Stored as protobuf; snippets may read roughly.",
        open: "session",
      },
    },
    modelSwitch: MODEL_SWITCH.agy,
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    // A background auto-updater ships in the binary (updater/auto_updater.go;
    // changelog: "Fixed a background auto-updater double-spawn race"), and
    // `agy --help` lists an `update` subcommand. The off-switch name comes
    // from the binary's strings beside "Auto-update disabled via environment
    // variable %s" — no published doc names it yet, so this is the weakest
    // stamp in the registry. Setting an unknown variable is harmless if wrong.
    autoUpdate: {
      mechanism: "native",
      disableEnv: [["AGY_CLI_DISABLE_AUTO_UPDATE", "true"]],
      verification: {
        cliVersion: "1.2.14",
        checkedOn: "2026-10-26",
        source: "binary strings + `agy changelog` (not vendor docs); `agy --help` lists `update`",
      },
    },
    // Registry flags re-verified against Antigravity 1.1.11 local --help on
    // 2026-08-09 (`--conversation`, permission bypass, mode, model, add-dir,
    // sandbox, and stream-json output).
    // Verified: `--conversation <uuid>` resumes by id (`-c` takes the most
    // recent). It is NOT `--resume`.
    resume: (id, bin) => `${bin} --conversation ${id}`,
    // Verified: `--dangerously-skip-permissions  Auto-approve all tool
    // permission requests without prompting` — same spelling as claude's.
    skipPermissions: "--dangerously-skip-permissions",
    // Verified: `--mode  Set the agent execution mode for this session
    // (accept-edits, plan)`. Two modes, and one of them is the one that stalls
    // a task — so pinning `accept-edits` is exactly the "not plan" this field
    // exists for. Antigravity keeps asking about commands either way; that is
    // its safety net and this leaves it alone.
    unattended: "--mode accept-edits",
    execution: {
      fields: [
        modelField(["google"]),
        effortField(["low", "medium", "high", "xhigh"]),
      ],
      launchArgs: (config) => [
        ...option("--model", config.model),
        ...option("--effort", config.effort),
      ],
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    bin: "opencode",
    icon: "▣",
    capabilities: {
      profiles: true,
      managedIntegration: true,
      liveModelCatalog: true,
      spawnNames: ["open code", "open-code"],
      eventSessionLookup: true,
      conversationStore: { path: "~/.local/share/opencode/opencode.db", open: "session" },
    },
    // ACP only: there is no vendor runner, so "Use ACP" off leaves it terminal-only.
    acpRunner: OPENCODE_ACP_RUNNER,
    modelSwitch: MODEL_SWITCH.opencode,
    install: "npm install -g opencode-ai",
    pkgs: ["npm:opencode-ai"],
    latestUrl: "https://registry.npmjs.org/opencode-ai/latest",
    // Verified: `opencode upgrade` self-updates regardless of install method.
    update: "opencode upgrade",
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "1.18.34",
        checkedOn: "2026-10-26",
        source: "`opencode upgrade --help` (-m curl|npm|pnpm|bun|brew|choco|scoop; detected when omitted)",
      },
    },
    // Verified: `-s, --session <id>` = "session id to continue". Treat the id as
    // opaque — enumerate via `opencode session list --format json`.
    resume: (id, bin) => `${bin} --session ${id}`,
    // Verified: `--auto  auto-approve permissions that are not explicitly
    // denied (dangerous!)` — a flag of the default TUI command, so it rides
    // along with `--session` resumes as well.
    skipPermissions: "--auto",
    // Verified: `--agent  agent to use`, and `opencode agent list` names both
    // primaries — `build (primary)` and `plan (primary)`. Build is the default
    // and the one with every tool enabled; plan sets file edits and bash to
    // `ask`, which for a detached task is a session that stops. Pinning build
    // is all opencode allows short of `--auto`: its only other control is that
    // per-tool permission table, and `--auto` is the skip-permissions rung.
    unattended: "--agent build",
    // That table is the catch: a repo's own opencode.json (`"bash": "ask"`) is
    // merged over build's defaults and stalls the task. OPENCODE_PERMISSION is
    // merged last of all, so it pins the task's rules. Verified against
    // opencode 1.18.32 with `opencode debug agent build` (no session): under a
    // repo asking for bash and edit, this yields bash/edit allow plus the four
    // ask rules below. Build's own asks (external directories, .env reads,
    // doom loops) are untouched, and each ask raises permission.asked, which
    // Canopy's plugin maps to needs-human-permission.
    unattendedEnv: [
      [
        "OPENCODE_PERMISSION",
        JSON.stringify({
          bash: {
            "*": "allow",
            "rm -rf *": "ask",
            "sudo *": "ask",
            "git push --force*": "ask",
            "git push -f*": "ask",
          },
          edit: "allow",
        }),
      ],
    ],
    execution: {
      fields: [
        providerField(),
        modelField(undefined, "provider/model"),
        profileField,
      ],
      launchArgs: (config) => option("--model", qualifiedModel(config)),
    },
  },
  // oh-my-pi. NB: the bare `omp` npm package is an unrelated squat — the
  // official installer is the omp.sh script.
  {
    id: "omp",
    name: "oh-my-pi",
    bin: "omp",
    icon: "π",
    capabilities: {
      managedIntegration: true,
      liveModelCatalog: true,
      spawnNames: ["oh-my-pi", "oh my pi", "ohmypi"],
      conversationStore: {
        path: "~/.omp/agent/sessions/**/*.jsonl",
        note: "Sub-agent transcripts are indexed under their parent.",
        open: "session",
      },
    },
    modelSwitch: MODEL_SWITCH.omp,
    install: "curl -fsSL https://omp.sh/install | sh",
    // Verified against omp 18.4.10 `omp update --help` on 2026-10-26. It picks
    // its route from the executable's path — nix (refuses), brew, mise, bun,
    // npm, else the installer's binary (download, SHA-256 check, rollback) —
    // per can1357/oh-my-pi update-cli.ts resolveUpdateMethod.
    update: "omp update",
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "18.4.10",
        checkedOn: "2026-10-26",
        source: "`omp update --help`; github.com/can1357/oh-my-pi update-cli.ts",
      },
    },
    // Also published as a Homebrew formula (can1357/tap) and scoped npm CLI.
    pkgs: ["brew:omp", "npm:@oh-my-pi/pi-coding-agent"],
    // Verified: `-r, --resume=<value>  Resume a session (by ID prefix, path...)`.
    resume: (id, bin) => `${bin} --resume ${id}`,
    // Verified: `--auto-approve  Auto-approve all tool calls (skip approval
    // prompts)`. NOT `--approval-mode=yolo`: --auto-approve is the standalone
    // spelling its help gives for exactly this.
    skipPermissions: "--auto-approve",
    // Verified: `--approval-mode=<value>  Override tools.approvalMode for this
    // session (always-ask|write|yolo)`. `write` is the middle rung — writes go
    // through, the rest still asks — and `yolo` is `--auto-approve` by another
    // name, which is the rung above. Pinned rather than left alone because
    // omp's own default is the permissive end, not `always-ask`:
    // `tools.approvalMode` falls back to `yolo` when unset (omp 18.4.10
    // src/tools/approval.ts; docs/approval-mode.md), so a bare `omp` would
    // auto-approve every tool, shell included. Like every CLI's automatic mode
    // this rides on all Canopy launches (fresh, prompted, restored, remote).
    // omp forces its own subagents to `yolo` whatever this says.
    unattended: "--approval-mode=write",
    // `write` still prompts for every bash/eval/task call. The marker asks the
    // PTY layer to add Canopy's overlay (~/.canopy/omp-task-approval.yml)
    // through PI_CONFIG_FILES, which allows those tools while omp's own
    // critical-pattern list keeps prompting (tool_approval_requested → Canopy's
    // extension → needs-human-permission). A marker, not a path, because a
    // missing overlay is a hard startup error and only Rust can check it exists.
    unattendedEnv: [["CANOPY_OMP_TASK_OVERLAY", "1"]],
    execution: {
      fields: [
        providerField(),
        modelField(["anthropic", "openai", "google"]),
        effortField(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]),
      ],
      launchArgs: (config) => [
        ...option("--model", config.model),
        ...option("--provider", config.provider),
        ...option("--thinking", config.effort),
      ],
    },
  },
  {
    id: "cursor",
    name: "Cursor Agent",
    bin: "cursor-agent",
    icon: "⌁",
    brandColor: "#ffffff",
    capabilities: {
      managedIntegration: true,
      liveModelCatalog: true,
      spawnNames: ["cursor agent", "cursor-agent", "cursoragent"],
    },
    structuredRunner: CURSOR_RUNNER,
    acpRunner: CURSOR_ACP_RUNNER,
    modelSwitch: MODEL_SWITCH.cursor,
    install: "curl https://cursor.com/install -fsS | bash",
    update: "cursor-agent update",
    // Cursor's own auto-update switches are undocumented (reverse-engineered
    // config keys / hidden flags), so nothing here relies on them: Canopy
    // runs the documented updater and sets no disableEnv.
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "2026.10.01-e373342",
        checkedOn: "2026-10-26",
        source: "`cursor-agent update --help` (Update Cursor Agent to the latest version)",
      },
    },
    resume: (id, bin) => `${bin} --resume ${id}`,
    prompt: (text, bin) => `${bin} ${shellQuote(text)}`,
    skipPermissions: "--force",
    // Verified against cursor-agent 2026.08.31 --help on 2026-10-01:
    // `--auto-review  Use Auto-review (Smart Auto): a server classifier
    // auto-runs safe tool calls and prompts for the rest`. Parses with
    // `--resume`. Where the account can't use it, cursor falls back to its
    // allowlist rather than failing. It refuses to combine with --force, which
    // withUnattendedMode already guarantees. Known gap: cursor fires no hook
    // while a prompt waits, so a blocked task is not yet raised to the user.
    unattended: "--auto-review",
    execution: {
      fields: [modelField(undefined, "model")],
      launchArgs: (config) => option("--model", config.model),
    },
  },
  {
    id: "grok",
    name: "Grok Build",
    bin: "grok",
    icon: "𝕏",
    brandColor: "#ffffff",
    capabilities: {
      managedIntegration: true,
      modelProvider: "xai",
      liveModelCatalog: true,
      spawnNames: ["grok build", "grok-build"],
      modelVersionPrefix: "grok",
    },
    modelSwitch: MODEL_SWITCH.grok,
    install: "curl -fsSL https://x.ai/cli/install.sh | bash",
    update: "grok update",
    // Grok's user guide: `cli.auto_update` — "Check for CLI updates on launch.
    // Also GROK_DISABLE_AUTOUPDATER to suppress" — and its version-pinning
    // section bounds what "the CLI may auto-update to".
    autoUpdate: {
      mechanism: "native",
      disableEnv: [["GROK_DISABLE_AUTOUPDATER", "1"]],
      verification: {
        cliVersion: "1.0.46",
        checkedOn: "2026-10-26",
        source:
          "docs: ~/.grok/docs/user-guide/26-config-reference.md (cli.auto_update), 05-configuration.md; `grok update --help`",
      },
    },
    resume: (id, bin) => `${bin} --resume ${id}`,
    prompt: (text, bin) => `${bin} ${shellQuote(text)}`,
    skipPermissions: "--always-approve",
    // Verified against grok 1.0.13 --help on 2026-10-01: `--permission-mode
    // <MODE>  [possible values: default, acceptEdits, auto, dontAsk,
    // bypassPermissions, plan]`. Its docs: auto runs what the safety check
    // allows and "surfaces a permission prompt" for the rest, and the
    // dangerous-command list (rm, git push, …) still prompts. That prompt fires
    // the permission_prompt Notification Canopy's hook already maps.
    unattended: "--permission-mode auto",
    execution: {
      fields: [modelField(undefined, "model")],
      launchArgs: (config) => option("--model", config.model),
    },
  },
  {
    id: "kiro",
    name: "Kiro CLI",
    bin: "kiro-cli",
    icon: "◈",
    brandColor: "#9046FF",
    capabilities: {
      managedIntegration: true,
      liveModelCatalog: true,
      spawnNames: ["kiro cli", "kiro-cli"],
    },
    modelSwitch: MODEL_SWITCH.kiro,
    install: "curl -fsSL https://cli.kiro.dev/install | bash",
    update: "kiro-cli update",
    // Kiro updates itself on startup, but its only off-switch is the settings
    // key `app.disableAutoupdates` (`kiro-cli settings list`), not an
    // environment variable, so Canopy cannot suppress it per launch. It runs
    // the documented `kiro-cli update` instead.
    autoUpdate: {
      mechanism: "canopy",
      verification: {
        cliVersion: "3.1.0",
        checkedOn: "2026-10-27",
        source: "`kiro-cli update --help`; `kiro-cli settings list` (app.disableAutoupdates)",
      },
    },
    // Verified against kiro-cli 3.3.0 --help: the top level takes only
    // `--agent` and `--resume-id` as shorthands; `--trust-all-tools`,
    // `--model` and `--effort` are `chat` options and are rejected there
    // ("unexpected argument"). Every interactive launch therefore names `chat`.
    resume: (id, bin) => `${bin} chat --resume-id ${id}`,
    legacyResume: (id, bin) => `${bin} --resume-id ${id}`,
    launchSubcommand: "chat",
    // A bare word at the top level is read as a subcommand, so the opening
    // prompt goes to `chat`, whose [INPUT] is "The first question to ask".
    prompt: (text, bin) => `${bin} chat ${shellQuote(text)}`,
    // Kiro runs hooks only from the active agent's config. Canopy installs a
    // global agent named `canopy` (agents.rs setup_kiro_hooks) that mirrors the
    // default agent and carries the hooks; an unknown agent name falls back to
    // Kiro's default, so a machine without it still launches.
    sessionArgs: "--agent canopy",
    structuredRunner: KIRO_RUNNER,
    skipPermissions: "--trust-all-tools",
    // No reviewed automatic mode is documented: `--trust-tools=<names>` trusts
    // a fixed set rather than classifying calls, so Kiro keeps asking unless
    // the user opts in to skipPermissions.
    execution: {
      fields: [
        modelField(undefined, "auto"),
        effortField(["low", "medium", "high", "xhigh", "max"]),
      ],
      launchArgs: (config) => [
        ...option("--model", config.model),
        ...option("--effort", config.effort),
      ],
    },
  },
];

/** Agents users run by hand that we don't ship a launcher entry for. Their id
 *  is their bin: enough to name a row and pick an icon where one exists. */
const EXTRA_AGENT_BINS = ["gemini", "goose", "copilot", "qwen", "droid"];

/** Last path segment of a command, folded the same way the process resolver
 *  folds what it observes (case, `.exe`), so an override written as a full path
 *  — `/opt/acme/bin/claude`, `C:\acme\Claude.exe` — matches the plain basename
 *  that identification actually has in hand. */
export const binName = (bin: string) =>
  (bin.split(/[/\\]/).pop() ?? bin).replace(/\.exe$/i, "").toLowerCase();

// ---------- CLIs the user adds ----------

/**
 * An agent CLI Canopy ships no knowledge of, described by the person running it
 * — an in-house tool, or a vendor we haven't got to yet.
 *
 * Deliberately a much smaller shape than the entries above, because everything
 * missing from it is something that cannot be discovered and must not be
 * invented. No `install` (there is no package we know how to fetch), no
 * `latestUrl` or `pkgs` (no registry to ask, so no version badge and no
 * package-identity rung), and no hook or MCP wiring at all — those are
 * per-vendor config formats, one arm each in agents.rs, and a wrong guess
 * writes into someone's real config file.
 *
 * What is left is exactly what only the user can state: what to run, what to
 * call it, and the two argument shapes worth knowing. So a custom CLI launches,
 * is recognised while it runs, and resumes if they say how — and its state
 * reaches the Agents rail only once its own hooks point at the bridge file,
 * which stays a thing they do rather than a thing we pretend to have done.
 */
export interface CustomAgentCli {
  /** Stable registry id, assigned when the entry is first named and never
   *  rewritten afterwards — `defaultAgent` and every recorded task run refer to
   *  a CLI by id, so a rename must not orphan them. */
  id: string;
  name: string;
  /** The executable: a command name on PATH, or a full path. */
  bin: string;
  /**
   * Arguments that reopen a session, `{id}` marking where the session id goes
   * — `--resume {id}`, `threads continue {id}`. Blank when the CLI can't do it,
   * which is the honest answer: see AgentCli.resume for why a guessed flag is
   * worse than offering nothing.
   */
  resumeArgs?: string;
  /**
   * Arguments that start it with an opening prompt, `{prompt}` marking the
   * text. Blank means Canopy launches it bare and types the prompt in once the
   * TUI is up — slower, but it works everywhere.
   */
  promptArgs?: string;
  /**
   * Set when this CLI speaks the Agent Client Protocol (`my-agent --acp`):
   * `args` is the argv that puts it in ACP mode, an array and never a shell
   * string. Build then drives it through the ACP transport as a first-class
   * agent instead of a bare terminal.
   */
  acp?: CustomAcpConfig;
}

/** Ids nothing may take: the built-ins, and the bare binaries that already name
 *  themselves. Two entries answering to one id makes identification a coin
 *  toss, and the loser is whichever the user actually launched. */
export function agentIdTaken(id: string): boolean {
  return BUILTIN_AGENT_CLIS.some((d) => d.id === id) || EXTRA_AGENT_BINS.includes(id);
}

/**
 * A registry id for a newly added custom CLI, slugged from its name and
 * uniquified against everything already registered.
 *
 * Slugged rather than opaque so that a CLI whose hooks the user wires by hand
 * can report `agent: "<id>"` and land on their own entry — the same rung that
 * names an enterprise build today (see agentIdentity.ts).
 */
export function newCustomCliId(name: string, existing: string[]): string {
  const base =
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "cli";
  let id = base;
  for (let n = 2; agentIdTaken(id) || existing.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * Put `value` where `token` says, or on the end when the template never
 * mentions it.
 *
 * Appending rather than rejecting, because `--resume` typed on its own plainly
 * means "the id goes after this" — and the alternative is building `acme
 * --resume` with no id at all, which is precisely the silent failure every
 * `resume` entry above is documented against: a *fresh* session, started while
 * the UI says the conversation was restored.
 */
function expandArgs(template: string, token: string, value: string): string {
  const t = template.trim();
  return (t.includes(token) ? t.replaceAll(token, value) : `${t} ${value}`).trim();
}

/** A value that names arguments rather than one executable. `acme run agent`
 *  probes as a single file of that name — so it reports "not found" with
 *  nothing to say why — and would be launched the same way. A path may hold
 *  spaces (`/opt/Acme CLI/agent`); a bare name that does is arguments. */
export const namesArguments = (value: string) =>
  !!value && !/[/\\]/.test(value) && /\s/.test(value);

/**
 * Why a custom entry can't be registered, or null when it can. `earlier` is the
 * entries above it in the list — first one wins, so editing a row can only ever
 * invalidate itself.
 *
 * Only two rules, and both are about what the field has to be rather than what
 * the CLI does: whether the value is one executable, and whether something else
 * already answers to that name. Nothing here can tell you the binary is really
 * an agent, or that the resume flag is right — running an unknown CLI to find
 * out is not a thing a settings field may do, and a guess would be worse than
 * the "✗ not found" the PATH probe gives honestly.
 *
 * A built-in's binary is refused because that entry already launches it and
 * would then be identified as this one. The bare-binary list (gemini, droid, …)
 * is deliberately NOT refused: those name themselves precisely because Canopy
 * ships no launcher for them, so adding one is the point.
 */
export function customCliIssue(
  entry: CustomAgentCli,
  earlier: CustomAgentCli[],
): "arguments" | "duplicate" | null {
  const bin = entry.bin.trim();
  if (!bin) return null;
  if (namesArguments(bin)) return "arguments";
  const name = binName(bin);
  const clash =
    BUILTIN_AGENT_CLIS.some((d) => d.bin === name) ||
    earlier.some((o) => o.bin.trim() && binName(o.bin) === name);
  return clash ? "duplicate" : null;
}

/** The user's own entries, as registry definitions. */
export function customCliDefs(): AgentCliDef[] {
  const all = getSettings().customClis;
  return all.flatMap((c, i): AgentCliDef[] => {
    const id = c.id.trim();
    const bin = c.bin.trim();
    // A half-filled or unusable row never reaches the registry: the settings
    // list keeps the draft so it can be finished, but a launcher entry that
    // runs nothing — or that steals another entry's identity — is worse than no
    // entry at all.
    if (!id || !bin || customCliIssue(c, all.slice(0, i))) return [];
    const name = c.name.trim() || binName(bin);
    const resumeArgs = c.resumeArgs?.trim();
    const promptArgs = c.promptArgs?.trim();
    return [
      {
        id,
        name,
        bin,
        // No brand mark exists for a CLI we've never heard of — AgentIcon falls
        // back to a terminal glyph, and this is the tab strip's fallback: the
        // initial, which at least tells two custom entries apart.
        icon: (name[0] ?? "▷").toUpperCase(),
        custom: true,
        structuredRunner: c.acp ? customAcpRunner(id, name, bin, c.acp) : undefined,
        resume: resumeArgs
          ? (sessionId, b) => `${b} ${expandArgs(resumeArgs, "{id}", sessionId)}`
          : undefined,
        prompt: promptArgs
          ? (text, b) => `${b} ${expandArgs(promptArgs, "{prompt}", shellQuote(text))}`
          : undefined,
      },
    ];
  });
}

/** Every entry as authored — what Canopy ships, then what the user added.
 *  Read this rather than BUILTIN_AGENT_CLIS anywhere the answer has to include
 *  a CLI Canopy has no knowledge of. */
export function agentCliDefs(): AgentCliDef[] {
  return [...BUILTIN_AGENT_CLIS, ...customCliDefs()];
}

/** Bind a definition to the binary this machine actually has. */
function bindCli(def: AgentCliDef, bin: string): AgentCli {
  const { resume, prompt, legacyResume: _legacy, ...rest } = def;
  // `bin` stays raw on the entry — it is the key every probe answer and every
  // identity comparison is looked up under. Only the templates, which build a
  // line for a shell to read, get the quoted form.
  const arg = shellBin(bin);
  return {
    ...rest,
    bin,
    rebound: bin !== def.bin,
    resume: resume && ((id: string) => resume(id, arg)),
    prompt: prompt && ((text: string) => prompt(text, arg)),
  };
}

/**
 * The registry every consumer reads: the built-ins with the user's binary
 * overrides applied.
 *
 * Mutated in place by refreshAgentClis() rather than reassigned, because a
 * couple of dozen modules hold this array by import and would otherwise keep
 * pointing at the pre-override version.
 */
export const AGENT_CLIS: AgentCli[] = [];

/** Resolve durable identity through the registry. `name` is deliberately not
 * consulted: vendors may rename products without changing saved workflows,
 * tasks, profiles, or hooks. Historical ids are explicit aliases. */
export function agentCliFor(id?: string | null): AgentCli | undefined {
  if (!id) return undefined;
  return AGENT_CLIS.find((cli) => cli.id === id || cli.aliases?.includes(id));
}

export function canonicalAgentCliId(id?: string | null): string | null {
  return agentCliFor(id)?.id ?? null;
}

export function agentClisWith(
  capability: keyof AgentCliCapabilities,
): AgentCli[] {
  return AGENT_CLIS.filter((cli) => cli.capabilities?.[capability] !== undefined);
}

/** Whether this agent's ACP runner is in use: it has one and the person has
 *  not turned it off. Only an explicit false disables it. */
export function acpEnabledFor(id?: string | null): boolean {
  const cli = agentCliFor(id);
  return Boolean(cli?.acpRunner) && getSettings().acpAgents[cli!.id] !== false;
}

/** The runner Build and the project runner launch: ACP when the agent has one
 *  and it is enabled, else the vendor runner. */
export function structuredRunnerFor(id?: string | null): StructuredRunner | undefined {
  const cli = agentCliFor(id);
  return acpEnabledFor(id) ? cli?.acpRunner : cli?.structuredRunner;
}

/** The vendor runner, regardless of the ACP setting. One-shot brain and
 *  compaction calls use it: ACP has no one-shot mode, and brain.rs puts the
 *  prompt on argv. An ACP-only agent (Kiro) returns its ACP runner. */
export function legacyRunnerFor(id?: string | null): StructuredRunner | undefined {
  return agentCliFor(id)?.structuredRunner;
}

export function agentModelSwitchFor(id?: string | null): ModelSwitch | null {
  return agentCliFor(id)?.modelSwitch ?? legacyModelSwitchFor(id);
}

export function streamsStructured(id?: string | null): boolean {
  const runner = structuredRunnerFor(id);
  return Boolean(runner?.verification.cliVersion && runner.verification.checkedOn);
}

export function routingAgentClis(): Array<AgentCli & {
  capabilities: AgentCliCapabilities & { routingModelFamily: "anthropic" | "openai" | "google" };
}> {
  return AGENT_CLIS.filter((cli) => cli.capabilities?.routingModelFamily) as Array<AgentCli & {
    capabilities: AgentCliCapabilities & { routingModelFamily: "anthropic" | "openai" | "google" };
  }>;
}

/** Browser-safe projection of the resolved launcher registry. Remote receives
 * commands, availability and verified resume syntax, never installers. */
export function remoteCliMetadata(installed: Record<string, boolean>): RemoteCli[] {
  return AGENT_CLIS.map((cli) => ({
    id: cli.id,
    name: cli.name,
    // Shared launch defaults and the explicit skip-permissions override apply
    // to the remote portal just as they do locally —
    // re-sent on each metadata push, which is when the setting is re-read.
    command: launchCommand(cli),
    icon: cli.icon,
    brandColor: cli.brandColor,
    resumeTemplate: (cli.resume && restoreCommand(cli.id, SESSION_ID_TOKEN)) || undefined,
    launchEnv: cli.unattendedEnv && !(cli.skipPermissions && getSettings().dangerouslySkipPermissions)
      ? cli.unattendedEnv
      : undefined,
    available: !!installed[cli.bin],
    custom: cli.custom,
    restoreRequiresHumanPrompt: cli.capabilities?.restoreRequiresHumanPrompt,
  }));
}

/** Fired after the registry is re-resolved, so open menus re-render with the
 *  new binary rather than waiting for an unrelated state change. */
export const AGENT_CLIS_CHANGED_EVENT = "canopy:agentClis";

/** Fired when an installer or updater finishes, so every launcher re-probes.
 *
 *  A window event rather than a call, because what changed is a property of the
 *  machine and every open project shows its own launcher: installing Amp from
 *  one project used to leave every other project's card saying "install" until
 *  that view was remounted, which reads as the install having failed. */
export const CLI_INSTALLS_CHANGED_EVENT = "canopy:cliInstalls";

/** Announce that what's on PATH may have changed (see the event above). */
export function announceCliInstallsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CLI_INSTALLS_CHANGED_EVENT));
  }
}

/** Re-resolve the registry against the current settings. Called at boot and
 *  whenever an override is edited. */
export function refreshAgentClis(): void {
  const overrides = getSettings().cliBins;
  AGENT_CLIS.splice(
    0,
    AGENT_CLIS.length,
    ...agentCliDefs().map((d) => bindCli(d, overrides[d.id]?.trim() || d.bin)),
  );
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(AGENT_CLIS_CHANGED_EVENT));
  }
}

refreshAgentClis();

/** Executable name -> agent id, matched exactly.
 *
 *  Exactly, and never as a substring or a prefix: this used to be a regex of
 *  alternatives tested against whole executable *paths*, where `\bomp\b` is a
 *  match inside `~/.omp/hooks/run.py` and `startsWith("amp")` is a match for
 *  `ampere`. A near-miss must produce no brand at all — see agentIdentity.ts.
 *
 *  A function rather than the frozen map it replaced: an override can change
 *  which name belongs to which CLI at runtime. Both names resolve — the vendor's
 *  and the user's — because a terminal remembered from before the override was
 *  set still carries the stock command. */
export function agentForBin(bin: string): string | undefined {
  const name = binName(bin);
  // A CLI the user added by hand outranks the bare-binary list: if they have
  // told us what `droid` is on this machine, that is what it is.
  const custom = AGENT_CLIS.find((c) => c.custom && binName(c.bin) === name);
  if (custom) return custom.id;
  if (EXTRA_AGENT_BINS.includes(name)) return name;
  const hit =
    AGENT_CLIS.find((c) => binName(c.bin) === name) ??
    BUILTIN_AGENT_CLIS.find((d) => d.bin === name);
  return hit?.id;
}

/** Package identity -> agent id. The rung that survives renaming: whatever an
 *  enterprise build calls its binary, it still ships from a package we know. */
export function agentForPkg(pkg: string): string | undefined {
  return BUILTIN_AGENT_CLIS.find((d) => (d.pkgs ?? []).includes(pkg))?.id;
}

/** Interactive shells — the process sitting at the root of a plain terminal.
 *  Lets us tell "the shell is idle at a prompt" (only shells running) from "the
 *  shell is doing real work" (a server, a build), so a spent agent shell can be
 *  reaped without closing one you're actively using. Login shells arrive as
 *  "-zsh", hence the optional leading dash. */
export const SHELL_PATTERN = /^-?(zsh|bash|sh|fish|dash|tcsh|csh|ksh|nu|pwsh|powershell|cmd)$/i;

export async function checkInstalledClis(): Promise<Record<string, boolean>> {
  return (await probeInstalledClis()) ?? {};
}

/** The CLIs on the computer showing the IDE, where the companion runs. */
export async function checkDesktopClis(): Promise<Record<string, boolean>> {
  try {
    return await invokeDesktop<Record<string, boolean>>("which_check", {
      commands: AGENT_CLIS.map((c) => c.bin),
    });
  } catch {
    return {};
  }
}

/** The same probe, but `null` when it could not answer (the login shell never
 *  ran, or was refused under load). Surfaces that badge "install" need the
 *  difference: an unanswered probe is not a missing CLI. */
export async function probeInstalledClis(): Promise<Record<string, boolean> | null> {
  return probeCommands(AGENT_CLIS.map((c) => c.bin));
}

async function probeCommands(commands: string[]): Promise<Record<string, boolean> | null> {
  try {
    return await invoke<Record<string, boolean>>("which_check", { commands });
  } catch {
    return null;
  }
}

// ---------- prerequisites (Git, Node/npm) ----------

/** Which OS the webview runs on, for picking a per-platform install command.
 *  Re-exported from the shortcut registry rather than sniffed again here: two
 *  copies of "am I on a Mac?" is how the keyboard map drifted from the install
 *  commands in the first place. */
export { currentPlatform, type Platform };

/** A tool the agent CLIs (and Canopy's git features) depend on but that Canopy
 *  can't bundle — installed once via the platform's own package manager. */
export interface Prereq {
  id: string;
  name: string;
  /** Command to probe on PATH. */
  bin: string;
  /** One line: what needs it. */
  why: string;
  /** The install command to run in a terminal, per platform. */
  install: Record<Platform, string>;
}

/** The foundations the one-click CLI installers themselves rely on: without
 *  Node, `npm install -g …` dies with "'npm' is not recognized". Each `install`
 *  runs in a terminal (visible, interruptible), exactly like a CLI install. */
export const PREREQS: Prereq[] = [
  {
    id: "git",
    name: "Git",
    bin: "git",
    why: "branches, worktrees, diffs and pull requests",
    install: {
      macos: "xcode-select --install",
      windows: "winget install --id Git.Git -e --source winget",
      linux: "sudo apt-get update && sudo apt-get install -y git",
    },
  },
  {
    id: "node",
    name: "Node.js",
    bin: "node",
    why: "installing and running npm-based CLIs (Claude Code, Codex, Amp, OpenCode)",
    install: {
      macos: "brew install node",
      windows: "winget install --id OpenJS.NodeJS.LTS -e --source winget",
      linux: "sudo apt-get update && sudo apt-get install -y nodejs npm",
    },
  },
];

/** Which prerequisites are present on PATH — same probe as the CLIs. `null`
 *  when the probe could not answer, which must never read as "missing". */
export async function checkInstalledPrereqs(): Promise<Record<string, boolean> | null> {
  return probeCommands(PREREQS.map((p) => p.bin));
}

// ---------- CLI update detection ----------

export interface CliUpdate {
  /** Version reported by `<bin> --version`, when parseable. */
  installed?: string;
  /** Newest version the CLI's registry publishes, when it has a registry. */
  latest?: string;
  /** `latest` is strictly newer than `installed` (both sides known). */
  hasUpdate: boolean;
  /** Package manager that owns the install, when detected ("homebrew"). */
  managedBy?: string;
  /** Upgrade command matched to the install source (e.g. `brew upgrade
   *  claude-code`); overrides the CLI's own updater when present. */
  updateCmd?: string;
}

const LATEST_CACHE_KEY = "canopy.cliLatest.v1";
/** Registries publish a handful of releases a day at most; 6h keeps the badge
 *  fresh without a network round-trip on every launcher open. */
const LATEST_TTL_MS = 6 * 60 * 60 * 1000;

/** Dot-segment numeric compare; >0 when `a` is newer. Registry versions and
 *  `--version` output are both plain x.y.z for every CLI in the registry. */
const cmpVersions = (a: string, b: string): number => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/**
 * Installed vs latest version for every registered CLI. Installed versions are
 * probed natively (`<bin> --version` on the login-shell PATH); latest versions
 * come from each CLI's registry, cached for LATEST_TTL_MS so reopening the
 * launcher doesn't hammer npm/PyPI. CLIs without a `latestUrl` never flag an
 * update — unknown is unknown.
 */
export async function checkCliUpdates(
  /** Which machine to probe. The launcher asks the execution host; the
   *  auto-updater always asks the desktop (see cliAutoUpdate.ts). */
  call: typeof invoke = invoke,
): Promise<Record<string, CliUpdate>> {
  let cached: { at: number; latest: Record<string, string> } | null = null;
  try {
    cached = JSON.parse(localStorage.getItem(LATEST_CACHE_KEY) ?? "null");
  } catch {
    // Corrupt cache — treat as absent and re-fetch.
  }
  const fresh =
    cached != null &&
    typeof cached.at === "number" &&
    typeof cached.latest === "object" &&
    cached.latest != null &&
    Date.now() - cached.at < LATEST_TTL_MS;
  try {
    const res = await call<
      Record<
        string,
        {
          installed: string | null;
          latest: string | null;
          managedBy?: string | null;
          update?: string | null;
        }
      >
    >("cli_versions", {
      queries: AGENT_CLIS.map((c) => ({
        bin: c.bin,
        // Lets the backend update the executable that actually wins PATH with
        // its owning node package manager instead of trusting a self-updater
        // that may write a second copy elsewhere.
        npmPackage: c.pkgs
          ?.find((pkg) => pkg.startsWith("npm:"))
          ?.slice("npm:".length) ?? null,
        // A rebound binary is compared against nothing: `latestUrl` is the
        // vendor's public registry, and an enterprise build's version numbering
        // is its own. Probing it anyway would badge a sanctioned install as out
        // of date and offer to overwrite it with a public release.
        latestUrl: fresh || c.rebound ? null : (c.latestUrl ?? null),
        pythonPackage: c.pipPackage ?? null,
      })),
    });
    const latest: Record<string, string> = fresh ? cached!.latest : {};
    if (!fresh) {
      for (const [bin, v] of Object.entries(res)) {
        if (v.latest) latest[bin] = v.latest;
      }
      localStorage.setItem(
        LATEST_CACHE_KEY,
        JSON.stringify({ at: Date.now(), latest }),
      );
    }
    const out: Record<string, CliUpdate> = {};
    for (const [bin, v] of Object.entries(res)) {
      const installed = v.installed ?? undefined;
      const newest = latest[bin];
      out[bin] = {
        installed,
        latest: newest,
        hasUpdate: !!(installed && newest && cmpVersions(newest, installed) > 0),
        managedBy: v.managedBy ?? undefined,
        updateCmd: v.update ?? undefined,
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** The command that updates `cli` — its self-updater when verified, else its
 *  installer (idempotent for npm -g and pip -U). */
export const updateCommand = (cli: AgentCli) => cli.update ?? cli.install;

/** The command a *person* runs to update `cli` from the badge: the one
 *  matched to its install source when the probe found one (`brew upgrade
 *  claude-code`, a venv's pip), else the self-updater, else the installer —
 *  which is acceptable here because it runs in a visible tab. */
export const updateCommandFor = (cli: AgentCli, probed?: CliUpdate) =>
  probed?.updateCmd ?? updateCommand(cli);

/** The command Canopy may run for `cli` *unattended*: install-matched, else
 *  the CLI's own updater — never the installer, which run blind can put a
 *  second copy somewhere else on PATH. Undefined means no safe route. */
export const autoUpdateCommand = (cli: AgentCli, probed?: CliUpdate) =>
  probed?.updateCmd ?? cli.update;

/** The variables that switch off every self-updating CLI's background
 *  updater, or none while the user wants CLIs kept current (`enabled`). Read
 *  from the built-in registry so a rebound binary is covered too: "off"
 *  means off for whatever build of Claude Code is installed. */
export function nativeUpdateOffEnv(enabled: boolean): [string, string][] {
  if (enabled) return [];
  return BUILTIN_AGENT_CLIS.flatMap((d) =>
    (d.autoUpdate?.disableEnv ?? []).map(([k, v]) => [k, v] as [string, string]),
  );
}

/** `command` with `cli`'s skip-permissions flag appended — only while the
 *  dangerouslySkipPermissions setting is on and the CLI has a verified flag.
 *
 *  Read at command-build time rather than resolved into the registry, so
 *  flipping the setting reaches the very next launch without a refresh —
 *  and a session already running keeps the permission mode it started with,
 *  which is the only honest thing a launch flag can promise.
 *
 *  Appended, never inserted: every verified flag is a root-level option of
 *  its CLI's interactive command, legal after positionals (claude, codex) and
 *  after other options (agy, opencode, omp) — whereas inserting before a
 *  subcommand is exactly the unverified-syntax gamble these entries ban. */
function withSkipPermissions(command: string, cli: AgentCli | undefined): string {
  const withSession = cli?.sessionArgs ? `${command} ${cli.sessionArgs}` : command;
  const flag = cli?.skipPermissions;
  return flag && getSettings().dangerouslySkipPermissions ? `${withSession} ${flag}` : withSession;
}

/** The head of a bare interactive launch: the binary, plus the subcommand its
 *  session options belong to when it has one. */
function launchBase(cli: AgentCli): string {
  const bin = shellBin(cli.bin);
  return cli.launchSubcommand ? `${bin} ${cli.launchSubcommand}` : bin;
}

/** Shared default for local launches and the remote portal's registry. */
export function launchCommand(cli: AgentCli, ctx?: UnattendedContext): string {
  return withUnattendedMode(withSkipPermissions(launchBase(cli), cli), cli, ctx);
}

/** Pin automatic mode unless the explicit skip-permissions override applies.
 * Never combine two permission modes: CLI precedence differs by provider. */
function withUnattendedMode(
  command: string,
  cli: AgentCli,
  ctx: UnattendedContext = {},
): string {
  if (cli.skipPermissions && getSettings().dangerouslySkipPermissions) return command;
  if (!cli.unattended) return command;
  const mode =
    typeof cli.unattended === "function" ? cli.unattended(ctx) : cli.unattended;
  return mode ? `${command} ${mode}` : command;
}


/** Apply only arguments declared by the selected agent type's manifest.
 * Values are shell-quoted independently, so committed agent configuration
 * cannot become another shell command. Unknown fields never reach argv: the
 * adapter returns the complete argument list it understands. */
function withAgentLaunchOptions(
  command: string,
  cli: AgentCli,
  options?: AgentLaunchOptions,
): string {
  if (!options || !cli.execution) return command;
  const args = cli.execution.launchArgs(options).flatMap(({ flag, value }) =>
    flag.trim() && value.trim() ? [flag.trim(), shellQuote(value.trim())] : []);
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

/** Start work with a positional prompt when supported, otherwise type it into the TUI. */
export function startCommand(
  agentId: string,
  text: string,
  options?: AgentLaunchOptions,
  /** Where this run lands — see UnattendedContext. Omitted by a caller whose
   *  task runs in the checkout it was launched from. */
  ctx?: UnattendedContext,
): { command: string; typePrompt: boolean } | null {
  const cli = agentCliFor(agentId);
  if (!cli) return null;
  return cli.prompt
    ? {
        command: withAgentLaunchOptions(
          withUnattendedMode(withSkipPermissions(cli.prompt(text), cli), cli, ctx),
          cli,
          options,
        ),
        typePrompt: false,
      }
    : {
        command: withAgentLaunchOptions(
          launchCommand(cli, ctx),
          cli,
          options,
        ),
        typePrompt: true,
      };
}

/** Reopen a conversation with the same automatic defaults as a fresh launch.
 * `task` and `unattended` remain accepted for existing callers. */
export function restoreCommand(
  agentId: string,
  sessionId: string,
  opts: { task?: boolean; unattended?: boolean; ctx?: UnattendedContext } = {},
): string | null {
  const id = sessionId.trim();
  if (!id) return null;
  const cli = agentCliFor(agentId);
  const cmd = cli?.resume?.(id);
  if (!cmd || !cli) return null;
  return withUnattendedMode(withSkipPermissions(cmd, cli), cli, opts.ctx);
}

/** Rebuild remembered agent launches with today's permission preference. */
export function rememberedAgentCommand(command: string | undefined, sessionId?: string): string | undefined {
  if (!command) return command;
  const cli = AGENT_CLIS.find(agent => {
    const bin = shellBin(agent.bin);
    return command === bin || command.startsWith(bin + " ");
  });
  if (!cli) return command;
  const id = sessionId || resumeSessionId(command);
  if (id) return restoreCommand(cli.id, id) || command;
  const bin = shellBin(cli.bin);
  const mode = typeof cli.unattended === "function" ? cli.unattended({}) : cli.unattended;
  // Today's head and, for a CLI that gained a launch subcommand, the bare one
  // it used to be launched with, so those remembered launches are rebuilt.
  const heads = [...new Set([bin, launchBase(cli)])];
  const bases = heads.flatMap(head => [head, ...(cli.sessionArgs ? [`${head} ${cli.sessionArgs}`] : [])]);
  const launches = bases.flatMap(base => [
    base,
    ...(mode ? [`${base} ${mode}`] : []),
    ...(cli.skipPermissions ? [`${base} ${cli.skipPermissions}`] : []),
  ]);
  if (launches.includes(command)) return launchCommand(cli);
  return command;
}

/** The session id a terminal's command carries when it was launched to resume a
 *  conversation, or null for a fresh start. Inverted from each CLI's own `resume`
 *  builder (via a sentinel), so it can never drift from the command that was
 *  actually spawned. This is a restart-proof session identity: the command names
 *  the session outright, so it holds even after a relaunch reassigns pty ids and
 *  before the resumed agent has emitted its first hook event.
 *
 *  Both the resolved and the stock binary are tried, so a terminal remembered
 *  from before an override was set still yields its session id — the command on
 *  disk names whichever binary was current when it was spawned. */
export function resumeSessionId(command: string | null | undefined): string | null {
  const cmd = (command ?? "").trim();
  if (!cmd) return null;
  const SENTINEL = "__CANOPY_SID__";
  const templates = agentCliDefs().flatMap((d) => {
    const bins = new Set([agentCliFor(d.id)?.bin ?? d.bin, d.bin]);
    // Each spelling as written *and* as quoted: a path with a space in it goes
    // to the shell quoted, so that is the form a remembered resume command
    // carries — while an id from before the override is still bare.
    return [...new Set([...bins].flatMap((bin) => [bin, shellBin(bin)]))].flatMap((bin) => {
      const spellings = [d.resume?.(SENTINEL, bin), d.legacyResume?.(SENTINEL, bin)];
      return spellings.flatMap((tmpl) => {
      // The flagged spelling is tried unconditionally, not only while the
      // setting is on: a command remembered from a skip-permissions launch
      // must still yield its session id after the setting is switched off,
      // or every such session stops being resumable the moment it's disabled.
      // Likewise the unattended spelling a resumed task carries.
      // With and without the CLI's session arguments: a command remembered
      // from before they were added still names its session.
      return tmpl
        ? [tmpl, ...(d.sessionArgs ? [`${tmpl} ${d.sessionArgs}`] : [])].flatMap((base) => [
            base,
            ...(d.skipPermissions ? [`${base} ${d.skipPermissions}`] : []),
            ...(d.unattended ? [`${base} ${d.unattended}`] : []),
          ])
        : [tmpl];
      });
    });
  });
  for (const tmpl of templates) {
    if (!tmpl) continue;
    const at = tmpl.indexOf(SENTINEL);
    if (at < 0) continue;
    const prefix = tmpl.slice(0, at);
    const suffix = tmpl.slice(at + SENTINEL.length);
    if (!cmd.startsWith(prefix) || !cmd.endsWith(suffix)) continue;
    const rest = cmd.slice(prefix.length, cmd.length - suffix.length).trim();
    // The id is the first token. Anything after it has to open with a flag: an
    // unattended resume carries its working mode there (`--permission-mode
    // auto`, codex's three sandbox flags and their values), and requiring the
    // whole remainder to be one token meant every such command reported no
    // session at all — which cost the resumed run its identity on the attention
    // axis and in the PR provenance trail. A trailing *word* still rejects the
    // command, which is what keeps this from matching something that merely
    // shares the prefix (a bare `claude`, a `codex resume` with a stray arg).
    const [id, ...trailing] = rest.split(/\s+/);
    if (id && (trailing.length === 0 || trailing[0].startsWith("-"))) return id;
  }
  return null;
}

/**
 * Which of these paths owns a directory — the one question every surface that
 * joins an agent to a repository has to answer, asked in one place.
 *
 * Two rules, both learnt the hard way:
 *
 * 1. **Fold worktrees.** A linked worktree is a sibling of its checkout, so
 *    containment alone cannot see it. The agent-workspace overlay tested
 *    containment only, so a session working in `<repo>-wt-<branch>` resolved to
 *    no repository at all and the view fell back to "showing what the agent
 *    reported" — while the same session, opened from the Agents panel, showed
 *    its real diff. Two surfaces, two answers, one session.
 * 2. **Longest match wins.** With `/repo` and `/repo/packages/app` both
 *    registered, the first containing path is not necessarily the right one;
 *    the most specific is. The Rust resolver has always done this.
 *
 * Returns null when nothing owns it — deliberately, rather than falling back to
 * the first candidate. Attributing an unrelated directory to some repository is
 * a worse answer than admitting there isn't one, and it is unfalsifiable from
 * the UI.
 */
export function componentForPath(
  candidates: readonly { path: string }[],
  cwd: string,
): string | null {
  const owns = (path: string) =>
    candidates
      .filter((c) => path === c.path || path.startsWith(`${c.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]?.path ?? null;
  return owns(cwd) ?? owns(checkoutKey(cwd));
}

// Shared credential slots are provider adapters, separate from CLI launch identities.
export const SHARED_ACCOUNT_SLOTS = ["git", "claude", "codex"] as const;
export const SHARED_ACCOUNT_PROVIDERS = {git: "github", claude: "anthropic", codex: "openai"} as const;

/** The open project order with pinned projects first, each group keeping its own
 *  order. A pinned tab never ends up behind an unpinned one, whether it was
 *  dragged there or something was opened after it. */
export function orderWithPins(openIds: readonly string[], projects: readonly Pick<Project, "id" | "pinned">[]): string[] {
  const pinned = new Set(projects.filter((p) => p.pinned).map((p) => p.id));
  return [...openIds.filter((id) => pinned.has(id)), ...openIds.filter((id) => !pinned.has(id))];
}
