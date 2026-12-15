// Every agent terminal's current state, across the open projects. Each
// ProjectView works out its own agents' states (shared/agentLife) and
// publishes them here, so window-wide code (the Teams agent inbox) can ask
// whether an agent is mid-turn without reaching into a project.
import type { LifeState } from "../shared/agentLife";

export type AgentLifeEntry = { state: LifeState; quietMs: number | null };

const byProject = new Map<string, Map<number, AgentLifeEntry>>();
const listeners = new Set<() => void>();

/** Replace one project's agents. An empty map (or unmount) removes them. */
export function publishAgentLives(project: string, lives: Map<number, AgentLifeEntry>): void {
  if (lives.size) byProject.set(project, lives);
  else byProject.delete(project);
  listeners.forEach((fn) => fn());
}

export function agentLife(ptyId: number): AgentLifeEntry | undefined {
  for (const lives of byProject.values()) {
    const entry = lives.get(ptyId);
    if (entry) return entry;
  }
  return undefined;
}

export function subscribeAgentLives(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

// Human-visible terminal tab titles (`tabName`), published per mounted
// ProjectView so window-wide surfaces (memory decision cards, attention
// notices, ask dialogs) show what the user actually sees on the tab strip
// instead of an internal generated codename like "Broomstick 11".
const labelsByProject = new Map<string, Map<number, string>>();
const labelListeners = new Set<() => void>();
let labelsVersion = 0;

function labelsEqual(a: Map<number, string> | undefined, b: Map<number, string>): boolean {
  if (!a) return b.size === 0;
  if (a.size !== b.size) return false;
  for (const [k, v] of b) {
    if (a.get(k) !== v) return false;
  }
  return true;
}

/** Replace one project's terminal labels. No-op when unchanged so subscribers
 *  do not re-render on every stats tick. */
export function publishTerminalLabels(project: string, labels: Map<number, string>): void {
  if (labelsEqual(labelsByProject.get(project), labels)) return;
  if (labels.size) labelsByProject.set(project, labels);
  else labelsByProject.delete(project);
  labelsVersion += 1;
  labelListeners.forEach((fn) => fn());
}

/** Human-visible title for a live terminal PTY across open projects, if mounted. */
export function terminalLabel(ptyId: number): string | undefined {
  for (const labels of labelsByProject.values()) {
    const label = labels.get(ptyId);
    if (label) return label;
  }
  return undefined;
}

export function terminalLabelsVersion(): number {
  return labelsVersion;
}

export function subscribeTerminalLabels(fn: () => void): () => void {
  labelListeners.add(fn);
  return () => {
    labelListeners.delete(fn);
  };
}
