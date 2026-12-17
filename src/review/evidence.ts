import { queryLedger, type LedgerEntry } from "../ledger";
import * as ipc from "../ipc";
import type { PlanData, TaskClass } from "../plans/plan";

// Was a run's work later undone? Three independent signs, any one enough:
//
//  * a commit whose message carries git's revert trailer, "This reverts
//    commit <sha>", naming one of the run's commits (whatever its subject);
//  * a later commit whose patch is the exact inverse of one of the run's
//    commits, or of the run's whole change — git's patch-id idea (changed
//    lines, whitespace ignored, order ignored), which catches a hand-made
//    revert and the revert of a squash-merged pull request alike;
//  * GitHub's own revert link: a revert PR ("Reverts owner/repo#N", or its
//    `revert-N-…` branch) whose target PR N landed the run's commits (a merge
//    containing them) or the run's change (a squash with the same patch).
//    When a revert's commit names only its own PR, `gh` reads that PR's body.

const REVERT_TTL = 5 * 60_000;
const LOG_DEPTH = 400;

interface LogCommit {
  sha: string;
  parents: string[];
  subject: string;
  body: string;
  files: string[];
}

export interface RevertIndex {
  commits: LogCommit[];
  /** Shas named by a "This reverts commit <sha>" trailer. */
  shas: string[];
  /** Subjects quoted by `Revert "<subject>"`. */
  subjects: Set<string>;
  /** Pull requests GitHub says were reverted. */
  prs: Set<number>;
}

const revertCache = new Map<string, { at: number; value: Promise<RevertIndex> }>();
const planCache = new Map<string, { at: number; value: Promise<boolean> }>();

/** git through the workspace command runner: works the same on this computer and in a
 *  Linux workspace, and a non-zero exit is an answer, not an exception. */
async function gitText(dir: string, args: string[], keepBytes = 1024 * 1024): Promise<string | null> {
  try {
    const r = await ipc.runWorkspaceCommand(dir, ["git", ...args], { timeoutMs: 30_000, head: true, keepBytes });
    return r.code === 0 ? r.stdout : null;
  } catch {
    return null;
  }
}

const RS = "\x1e";
const US = "\x1f";

export function parseLog(log: string, names: string): LogCommit[] {
  const files = new Map<string, string[]>();
  for (const rec of names.split(RS)) {
    const [sha, ...rest] = rec.trim().split("\n");
    if (sha) files.set(sha.trim(), rest.map((l) => l.trim()).filter(Boolean).sort());
  }
  return log
    .split(RS)
    .map((rec) => rec.replace(/^\n+/, ""))
    .filter(Boolean)
    .map((rec) => {
      const [sha = "", parents = "", subject = "", body = ""] = rec.split(US);
      return { sha: sha.trim(), parents: parents.trim().split(/\s+/).filter(Boolean), subject: subject.trim(), body: body.trim(), files: files.get(sha.trim()) ?? [] };
    })
    .filter((c) => /^[0-9a-f]{7,64}$/.test(c.sha));
}

const TRAILER = /this reverts commit ([0-9a-f]{7,64})/gi;
const REVERTS_PR = /\bReverts\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi;
const REVERT_BRANCH = /\brevert-(\d+)-/i;
const OWN_PR = /\(#(\d+)\)\s*$/;

/** The repo's recent history read once for every revert sign. */
export function revertIndex(dir: string): Promise<RevertIndex> {
  const hit = revertCache.get(dir);
  if (hit && Date.now() - hit.at < REVERT_TTL) return hit.value;
  const value = (async (): Promise<RevertIndex> => {
    const [log, names] = await Promise.all([
      gitText(dir, ["log", "-n", String(LOG_DEPTH), "--no-color", `--format=${RS}%H${US}%P${US}%s${US}%b`]),
      gitText(dir, ["log", "-n", String(LOG_DEPTH), "--no-color", `--format=${RS}%H`, "--name-only"]),
    ]);
    const commits = parseLog(log ?? "", names ?? "");
    const shas: string[] = [];
    const subjects = new Set<string>();
    const prs = new Set<number>();
    let asked = 0;
    for (const c of commits) {
      const text = `${c.subject}\n${c.body}`;
      for (const m of text.matchAll(TRAILER)) shas.push(m[1].toLowerCase());
      const quoted = /^Revert "(.+)"/i.exec(c.subject)?.[1];
      if (quoted) subjects.add(quoted.replace(/\s*\(#\d+\)$/, ""));
      const before = prs.size;
      for (const m of text.matchAll(REVERTS_PR)) prs.add(Number(m[1]));
      const branch = REVERT_BRANCH.exec(c.subject)?.[1];
      if (branch) prs.add(Number(branch));
      // A squash-merged revert PR names only itself ("Revert "x" (#124)"):
      // GitHub's body says which PR it undid.
      const own = OWN_PR.exec(c.subject)?.[1];
      if (prs.size === before && own && /^revert\b/i.test(c.subject) && asked < 10) {
        asked++;
        const body = await ipc.ghPrBody(dir, Number(own)).catch(() => "");
        for (const m of (body ?? "").matchAll(REVERTS_PR)) prs.add(Number(m[1]));
      }
    }
    return { commits, shas, subjects, prs };
  })();
  revertCache.set(dir, { at: Date.now(), value });
  return value;
}

/** A patch reduced to what patch-id compares: per file, the changed lines
 *  with whitespace removed, order ignored. `invert` swaps + and -. */
export function patchSignature(patch: string, invert = false): string {
  const byFile = new Map<string, string[]>();
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = /diff --git a\/(.+?) b\/(.+)$/.exec(line)?.[2] ?? line;
      if (!byFile.has(file)) byFile.set(file, []);
      continue;
    }
    if (!file || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line[0] !== "+" && line[0] !== "-") continue;
    const sign = invert ? (line[0] === "+" ? "-" : "+") : line[0];
    byFile.get(file)!.push(sign + line.slice(1).replace(/\s+/g, ""));
  }
  const parts = [...byFile.entries()].filter(([, l]) => l.length).sort(([a], [b]) => a.localeCompare(b));
  return parts.map(([f, l]) => `${f}\n${l.sort().join("\n")}`).join("\n\n");
}

const filesOf = (patch: string) =>
  [...patch.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]).sort();
const sameFiles = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const shaHit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

async function showPatch(dir: string, sha: string): Promise<string> {
  return (await gitText(dir, ["show", "--format=", "--no-color", "--no-ext-diff", sha])) ?? "";
}

/** Did any of the three signs fire for this run's commits? */
export function planReverted(dir: string, plan: PlanData, index: RevertIndex): Promise<boolean> {
  const commits = (plan.commits ?? []).filter((c) => /^[0-9a-f]{7,64}$/.test(c.sha));
  if (!commits.length) return Promise.resolve(false);
  const key = `${dir}\0${plan.planId}\0${commits.map((c) => c.sha).join(",")}`;
  const hit = planCache.get(key);
  if (hit && Date.now() - hit.at < REVERT_TTL) return hit.value;
  const value = (async () => {
    // 1. The revert trailer, or git's own `Revert "<subject>"`.
    if (commits.some((c) => index.shas.some((s) => shaHit(c.sha, s)) || index.subjects.has(c.subject))) return true;
    const ours = new Set(commits.map((c) => c.sha));
    const later = index.commits.filter((c) => c.parents.length <= 1 && ![...ours].some((s) => shaHit(s, c.sha)));
    // The run's patches: each commit, and the whole change (what a squash
    // merge lands, and what reverting that squash undoes).
    const oldest = commits[commits.length - 1].sha;
    const newest = commits[0].sha;
    const whole = await gitText(dir, ["diff", "--no-color", "--no-ext-diff", plan.baseHead ?? `${oldest}^`, newest]);
    const patches = [whole ?? "", ...(await Promise.all(commits.slice(0, 5).map((c) => showPatch(dir, c.sha))))].filter(Boolean);
    // 2. An exact inverse among later commits touching the same files.
    for (const patch of patches) {
      const files = filesOf(patch);
      const inverse = patchSignature(patch, true);
      if (!inverse) continue;
      for (const c of later.filter((x) => sameFiles(x.files, files)).slice(0, 8))
        if (patchSignature(await showPatch(dir, c.sha)) === inverse) return true;
    }
    // 3. GitHub: a reverted PR that landed this run.
    for (const n of index.prs) {
      for (const c of index.commits) {
        if (c.parents.length > 1 && new RegExp(`^Merge pull request #${n}\\b`).test(c.subject)) {
          const landed = (await gitText(dir, ["rev-list", `${c.parents[0]}..${c.sha}`])) ?? "";
          const shas = landed.split("\n").map((x) => x.trim()).filter(Boolean);
          if (shas.some((sha) => [...ours].some((s) => shaHit(sha, s)))) return true;
        } else if (OWN_PR.exec(c.subject)?.[1] === String(n) && whole) {
          if (patchSignature(await showPatch(dir, c.sha)) === patchSignature(whole)) return true;
        }
      }
    }
    return false;
  })().catch(() => false);
  planCache.set(key, { at: Date.now(), value });
  return value;
}

/** Plan ids among `plans` whose work was later reverted. */
export async function revertedPlans(dir: string, plans: LedgerEntry<PlanData>[]): Promise<Set<string>> {
  const out = new Set<string>();
  const withCommits = plans.filter((p) => p.data?.commits?.length).slice(0, 60);
  if (!withCommits.length) return out;
  const index = await revertIndex(dir);
  for (const p of withCommits) if (await planReverted(dir, p.data, index)) out.add(p.data.planId);
  return out;
}

// ------------------------------------------------------- autonomy ledger

export interface TrackRecord {
  taskClass: TaskClass;
  runs: number;
  reverted: number;
}

export function scoreTrackRecord(
  taskClass: TaskClass,
  plans: LedgerEntry<PlanData>[],
  /** Plan ids whose work was later reverted (`revertedPlans`). */
  reverted: Set<string>,
): TrackRecord {
  const rec: TrackRecord = { taskClass, runs: 0, reverted: 0 };
  for (const p of plans) {
    if (p.data?.taskClass !== taskClass || !p.data.sessionId) continue;
    rec.runs++;
    if (reverted.has(p.data.planId)) rec.reverted++;
  }
  return rec;
}

export async function trackRecord(dir: string, taskClass: TaskClass): Promise<TrackRecord> {
  const plans = await queryLedger<PlanData>(dir, { kinds: ["plan"], limit: 2000 }).catch(() => [] as LedgerEntry<PlanData>[]);
  const ofClass = plans.filter((p) => p.data?.taskClass === taskClass && p.data.sessionId);
  const reverted = await revertedPlans(dir, ofClass).catch(() => new Set<string>());
  return scoreTrackRecord(taskClass, plans, reverted);
}

/** Tests only. */
export function resetEvidenceForTests(): void {
  revertCache.clear();
  planCache.clear();
}
