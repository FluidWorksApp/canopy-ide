// A setup that got the code across but could not finish is not a dead end.
// What Canopy could not fix itself (a dependency install that still failed
// after it installed the missing package manager) becomes the first job of the
// next agent started on that machine for that project: the agent has a shell
// there and can read the error, which the setup dialog cannot.
import type { MirrorProgress } from './mirror';

const pending = new Map<string, string[]>();
const key = (machine: string, projectId: string) => `${machine}|${projectId}`;

/** What is left for an agent, or null when the code itself did not get there
 *  (commits, changes or files not applied): an agent cannot work on a project
 *  that is not there, so that stays a failure to fix and run again. */
export function agentFollowUp(progress: MirrorProgress): string[] | null {
  const left: string[] = [];
  for (const project of progress.projects) {
    if (project.state !== 'failed') continue;
    if (project.detail) return null;
    for (const repo of project.repos) {
      if (repo.state !== 'failed') continue;
      const installs = repo.installs.filter((i) => i.state === 'failed');
      // Every problem besides a failed install means the code is not all there.
      if (repo.detail || repo.problems.length > installs.length) return null;
      for (const i of installs)
        left.push(`${repo.name}: \`${i.tool}\` install in ${i.cwd} failed${i.detail ? `: ${i.detail.split('\n').slice(-3).join(' ').slice(0, 400)}` : ''}`);
    }
  }
  return left.length ? left : null;
}

export function leaveSetupFollowUp(machine: string, projectId: string, lines: readonly string[]) {
  if (lines.length) pending.set(key(machine, projectId), [...lines]);
  else pending.delete(key(machine, projectId));
}

/** The brief for the next agent on that machine and project, once. */
export function takeSetupFollowUp(machine: string, projectId: string): string | undefined {
  const lines = pending.get(key(machine, projectId));
  pending.delete(key(machine, projectId));
  return lines ? setupBrief(lines) : undefined;
}

export function setupBrief(lines: readonly string[]): string {
  return [
    'Before anything else: Canopy copied this project to this machine, but setup did not finish.',
    ...lines.map((l) => `- ${l}`),
    'Fix this here: install whatever is missing (in your home directory if you have no root), run the install again, and check the project builds. Then carry on.',
  ].join('\n');
}

/** A brief and the task the agent was started for, in that order. */
export const withSetupFollowUp = (brief: string | undefined, seed: string | undefined) =>
  brief && seed ? `${brief}\n\nThen: ${seed}` : (brief ?? seed);
