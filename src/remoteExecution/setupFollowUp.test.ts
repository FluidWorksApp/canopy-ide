import { describe, expect, it } from 'vitest';
import type { MirrorProgress, RepoResult } from './mirror';
import { agentFollowUp, leaveSetupFollowUp, setupBrief, takeSetupFollowUp, withSetupFollowUp } from './setupFollowUp';

const repo = (extra: Partial<RepoResult>): RepoResult => ({ name: 'suprflow.tauri', components: ['.'], state: 'done', carried: [], problems: [], notes: [], installs: [], ...extra });
const progress = (...repos: RepoResult[]): MirrorProgress => ({ steps: [], done: true, projects: [{ name: 'SuprFlow', state: repos.some((r) => r.state === 'failed') ? 'failed' : 'done', repos }] });
const bunFailed = repo({ state: 'failed', problems: ['bun install in . failed: lockfile changed'], installs: [{ cwd: '.', tool: 'bun', state: 'failed', detail: 'error: lockfile had changes' }] });

describe('agentFollowUp', () => {
  it('hands a failed dependency install to the agent', () => {
    expect(agentFollowUp(progress(repo({}), bunFailed))).toEqual(['suprflow.tauri: `bun` install in . failed: error: lockfile had changes']);
  });

  it('is not a hand-off when the code itself did not get there', () => {
    expect(agentFollowUp(progress({ ...bunFailed, problems: ['Commits were not applied', ...bunFailed.problems] }))).toBeNull();
    expect(agentFollowUp(progress(repo({ state: 'failed', detail: 'Setup failed' })))).toBeNull();
    expect(agentFollowUp(progress(repo({})))).toBeNull();
  });
});

describe('the brief', () => {
  it('goes to the next agent on that machine and project, once, ahead of its own task', () => {
    leaveSetupFollowUp('box', 'p1', ['x failed']);
    expect(takeSetupFollowUp('other', 'p1')).toBeUndefined();
    const brief = takeSetupFollowUp('box', 'p1');
    expect(brief).toBe(setupBrief(['x failed']));
    expect(takeSetupFollowUp('box', 'p1')).toBeUndefined();
    expect(withSetupFollowUp(brief, 'Fix ticket 12')).toBe(`${brief}\n\nThen: Fix ticket 12`);
    expect(withSetupFollowUp(undefined, 'Fix ticket 12')).toBe('Fix ticket 12');
  });

  it('a clean rerun clears what an earlier one left', () => {
    leaveSetupFollowUp('box', 'p1', ['x failed']);
    leaveSetupFollowUp('box', 'p1', []);
    expect(takeSetupFollowUp('box', 'p1')).toBeUndefined();
  });
});
