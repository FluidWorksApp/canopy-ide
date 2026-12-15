// Persisted placement preferences: a global default, one per project, one per
// agent kind, and the last machine chosen in a launch picker. Stored flat in
// localStorage like src/settings.ts.
import { effectivePreference } from "./balancer";
import {
  automaticPreference,
  inheritPreference,
  preferenceKey,
  sameTarget,
  targetPreference,
  type DisplayTarget,
  type Preference,
  type ResolvedPreference,
  type Target,
} from "./types";

const KEY = "canopy:placement:v1";

type Level = "global" | "override";
interface Stored {
  global: Preference;
  projects: Record<string, Preference>;
  agents: Record<string, Preference>;
  lastSelected?: ResolvedPreference;
}

function target(raw: unknown): Target | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === "local") return { kind: "local" };
  if (value.kind === "remote" && typeof value.workspaceId === "string" && value.workspaceId)
    return { kind: "remote", workspaceId: value.workspaceId };
  return null;
}

export function parsePreference(raw: unknown, level: Level): Preference {
  if (raw && typeof raw === "object") {
    const value = raw as Record<string, unknown>;
    if (value.mode === "automatic") return automaticPreference();
    if (value.mode === "inherit") return level === "global" ? automaticPreference() : inheritPreference();
    if (value.mode === "target") {
      const parsed = target(value.target);
      if (parsed) return targetPreference(parsed);
    }
  }

  // canopy:placement:v1 originally stored broad strings. Keep them readable
  // without pretending a generic remote choice identifies a real machine.
  if (raw === "local") return targetPreference({ kind: "local" });
  if (raw === "balance") return automaticPreference();
  if (raw === "auto") return level === "global" ? automaticPreference() : inheritPreference();
  if (raw === "remote") return level === "global" ? automaticPreference() : inheritPreference();
  return level === "global" ? automaticPreference() : inheritPreference();
}

function parseLastSelected(raw: unknown): ResolvedPreference | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (value.mode === "automatic") return automaticPreference();
  if (value.mode === "target") {
    const parsed = target(value.target);
    if (parsed) return targetPreference(parsed);
  }
  return undefined;
}

export const isPreference = (value: unknown): value is Preference => {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return p.mode === "inherit" || p.mode === "automatic" || (p.mode === "target" && target(p.target) !== null);
};

function clean(raw: unknown): Record<string, Preference> {
  const out: Record<string, Preference> = Object.create(null);
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) {
      const parsed = parsePreference(value, "override");
      if (parsed.mode !== "inherit") out[key] = parsed;
    }
  }
  return out;
}

function load(): Stored {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "null");
    const lastSelected = parseLastSelected(parsed?.lastSelected);
    return {
      global: parsePreference(parsed?.global, "global"),
      projects: clean(parsed?.projects),
      agents: clean(parsed?.agents),
      ...(lastSelected ? { lastSelected } : {}),
    };
  } catch {
    return { global: automaticPreference(), projects: clean(null), agents: clean(null) };
  }
}

function save(stored: Stored) {
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch {
    /* Storage is optional. */
  }
}

export const getGlobalPreference = (): Preference => load().global;
export const getProjectPreference = (id: string): Preference => load().projects[id] ?? inheritPreference();
export const getAgentPreference = (kind: string): Preference => load().agents[kind] ?? inheritPreference();
export const getLastSelectedPreference = (): ResolvedPreference | null => load().lastSelected ?? null;

export function setGlobalPreference(preference: Preference) {
  const stored = load();
  const next: Stored = {
    global: preference.mode === "inherit" ? automaticPreference() : preference,
    projects: stored.projects,
    agents: stored.agents,
  };
  save(next);
}

function setIn(table: "projects" | "agents", id: string, preference: Preference) {
  const stored = load();
  const previous = stored[table][id] ?? inheritPreference();
  const changed = preferenceKey(previous) !== preferenceKey(preference);
  const nextTable = { ...stored[table] };
  if (preference.mode === "inherit") delete nextTable[id];
  else nextTable[id] = preference;
  const next: Stored = {
    global: stored.global,
    projects: table === "projects" ? nextTable : stored.projects,
    agents: table === "agents" ? nextTable : stored.agents,
    ...(!changed && stored.lastSelected ? { lastSelected: stored.lastSelected } : {}),
  };
  save(next);
}

export const setProjectPreference = (id: string, preference: Preference) => setIn("projects", id, preference);
export const setAgentPreference = (kind: string, preference: Preference) => setIn("agents", kind, preference);

export function setLastSelectedPreference(preference: Preference) {
  const stored = load();
  const next: Stored = {
    global: stored.global,
    projects: stored.projects,
    agents: stored.agents,
    ...(preference.mode !== "inherit" ? { lastSelected: preference } : {}),
  };
  save(next);
}

/** Initial "Run on" selection for a launch picker: the last option the user
 *  picked (when still available online), falling back to the effective saved
 *  default (agent > project > global > Automatic). */
export function initialLaunchPreference(input: {
  projectId: string;
  agentKind: string;
  targets?: DisplayTarget[];
}): ResolvedPreference {
  const last = getLastSelectedPreference();
  if (last) {
    if (last.mode === "automatic" || last.target.kind === "local") return last;
    if (!input.targets || input.targets.some((item) => item.online && sameTarget(item.target, last.target))) {
      return last;
    }
  }
  return effectivePreference({
    preference: getGlobalPreference(),
    projectPref: getProjectPreference(input.projectId),
    agentPref: getAgentPreference(input.agentKind),
  });
}
