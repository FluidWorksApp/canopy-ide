// Pure rules for preserving a project's active tab across project switches,
// background agent events, and workspace remounts/recoveries.

export interface RecoveredTabActivationInput {
  /** Explicit activation flag from the attachment event (`d.activate !== false`). */
  readonly requestedActivate: boolean;
  /** True when the terminal is being reattached from a live host session. */
  readonly recovered: boolean;
  /** Resolved tab id for the incoming terminal (restored saved tabId if matched). */
  readonly tabId: string;
  /** Currently active tab id in this project, if any. */
  readonly currentActiveTabId: string | null;
  /** Tab id that was active in this project before the remount/switch, if known. */
  readonly rememberedActiveTabId: string | null;
  /** True once the user has explicitly selected a tab in this mount. */
  readonly userSelectedTab: boolean;
  /** True once a provisional fallback recovered tab has already been activated. */
  readonly activatedFallback: boolean;
  /** True when this project view is currently the visible project. */
  readonly visible: boolean;
}

export interface RecoveredTabActivationDecision {
  readonly activate: boolean;
  readonly markFallback: boolean;
}

/** Decide whether an attached/recovered terminal should take `activeTabId`.
 *  - A background project (`!visible`) never lets non-recovery events steal focus
 *    from the tab the user left in front.
 *  - During recovery after a remount/workspace switch, restore the exact tab the
 *    user was last on (`rememberedActiveTabId`) once it attaches — unless the
 *    user has already manually picked another tab.
 *  - If no tab is active yet, provisionally activate the first recovered tab so
 *    the screen isn't blank, without clobbering an existing active tab later. */
export function decideAttachedTabActivation(
  input: RecoveredTabActivationInput,
): RecoveredTabActivationDecision {
  if (input.recovered) {
    if (
      !input.userSelectedTab &&
      input.rememberedActiveTabId &&
      input.tabId === input.rememberedActiveTabId
    ) {
      return { activate: true, markFallback: true };
    }
    if (!input.currentActiveTabId && !input.activatedFallback) {
      return { activate: true, markFallback: true };
    }
    return { activate: false, markFallback: false };
  }

  // Non-recovered attachment (e.g. remote/phone spawn): only take focus if
  // explicitly requested AND either this project is currently visible or it
  // has no active tab yet.
  if (input.requestedActivate && (input.visible || !input.currentActiveTabId)) {
    return { activate: true, markFallback: false };
  }
  return { activate: false, markFallback: false };
}

/** Background agent attention events must never change the active tab of a
 *  project the user is not currently looking at. */
export function shouldActivateAgentAction(
  visible: boolean,
  askForAttention: boolean,
): boolean {
  return visible && askForAttention;
}

const VISITING_ACTIVE_KEY = "canopy.visiting-active-tab";

function readVisitingMap(): Record<string, string> {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(VISITING_ACTIVE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Remember which terminal tab was selected inside an AllWorkspacesView project
 *  so switching to another project/machine and coming back lands on the same tab. */
export function rememberVisitingTab(projectKey: string, tabKey: string): void {
  if (!projectKey || !tabKey) return;
  try {
    const map = readVisitingMap();
    map[projectKey] = tabKey;
    sessionStorage.setItem(VISITING_ACTIVE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable — fall back to in-memory selection.
  }
}

export function rememberedVisitingTab(projectKey: string): string | null {
  if (!projectKey) return null;
  return readVisitingMap()[projectKey] ?? null;
}

/** Record that `tabId` was opened/activated from `openerId` so closing `tabId`
 *  returns the user to `openerId` instead of jumping to the end of the strip.
 *  Guards against self-references and ancestor cycles. */
export function recordTabOpener(
  openers: Map<string, string>,
  tabId: string,
  openerId: string | null | undefined,
): void {
  if (!tabId || !openerId || tabId === openerId) return;
  // Break any cycle if `tabId` is already an ancestor of `openerId`.
  let cur: string | undefined = openerId;
  const seen = new Set<string>([tabId]);
  while (cur) {
    const parent = openers.get(cur);
    if (!parent) break;
    if (seen.has(parent)) {
      openers.delete(cur);
      break;
    }
    seen.add(parent);
    cur = parent;
  }
  openers.set(tabId, openerId);
}

/** When the user manually navigates away from `previousId` to an unrelated tab
 *  (not a child opened from `previousId`), drop `previousId`'s transient
 *  return-to-opener link so closing it much later uses normal neighbour order. */
export function handleActiveTabTransition(
  openers: Map<string, string>,
  previousId: string | null,
  nextId: string | null,
  previousStillOpen: boolean,
  nextIsNew: boolean,
): void {
  if (!previousId || !nextId || previousId === nextId) return;
  if (nextIsNew) {
    recordTabOpener(openers, nextId, previousId);
    return;
  }
  if (previousStillOpen && openers.get(nextId) !== previousId) {
    openers.delete(previousId);
  }
}

/** Remove `closedId` from the opener graph, re-parenting any child tab that
 *  was opened from `closedId` onto `closedId`'s own opener so chained link
 *  navigation (`Agent -> File -> Image`) still returns to `Agent`. */
export function pruneClosedTabOpener(
  openers: Map<string, string>,
  closedId: string,
): void {
  const grandOpener = openers.get(closedId);
  openers.delete(closedId);
  for (const [child, parent] of [...openers.entries()]) {
    if (parent !== closedId) continue;
    if (grandOpener && grandOpener !== child) openers.set(child, grandOpener);
    else openers.delete(child);
  }
}

export interface NextTabAfterCloseInput {
  readonly closingId: string;
  readonly closingIndex: number;
  readonly remainingIds: readonly string[];
  readonly nextGroupActive?: string | null;
  readonly openers: ReadonlyMap<string, string>;
}

/** Pick the tab to activate after closing the currently active tab:
 *  1. Surviving sibling pane inside the same split group, if any.
 *  2. The tab this tab was opened from (`openerTabId`), walking past any
 *     already-closed intermediaries, if still open.
 *  3. Adjacent neighbour at `closingIndex` (or new last tab) for predictable
 *     left-to-right closing. */
export function nextActiveTabAfterClose(
  input: NextTabAfterCloseInput,
): string | null {
  const { closingId, closingIndex, remainingIds, nextGroupActive, openers } = input;
  if (nextGroupActive && remainingIds.includes(nextGroupActive)) {
    return nextGroupActive;
  }
  if (remainingIds.length === 0) return null;

  const remaining = new Set(remainingIds);
  const visited = new Set<string>([closingId]);
  let candidate = openers.get(closingId);
  while (candidate && !visited.has(candidate)) {
    if (remaining.has(candidate)) return candidate;
    visited.add(candidate);
    candidate = openers.get(candidate);
  }

  return remainingIds[Math.min(Math.max(closingIndex, 0), remainingIds.length - 1)];
}

