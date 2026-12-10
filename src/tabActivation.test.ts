// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  decideAttachedTabActivation,
  handleActiveTabTransition,
  nextActiveTabAfterClose,
  pruneClosedTabOpener,
  recordTabOpener,
  rememberedVisitingTab,
  rememberVisitingTab,
  shouldActivateAgentAction,
} from "./tabActivation";

describe("decideAttachedTabActivation", () => {
  it("restores the exact remembered active tab during recovery even after a provisional fallback", () => {
    // Tab 1 attaches first while remembered tab is tab-3: provisionally activates tab-1.
    const first = decideAttachedTabActivation({
      requestedActivate: false,
      recovered: true,
      tabId: "tab-1",
      currentActiveTabId: null,
      rememberedActiveTabId: "tab-3",
      userSelectedTab: false,
      activatedFallback: false,
      visible: true,
    });
    expect(first).toEqual({ activate: true, markFallback: true });

    // Tab 2 attaches next: does not steal focus from tab-1.
    const second = decideAttachedTabActivation({
      requestedActivate: false,
      recovered: true,
      tabId: "tab-2",
      currentActiveTabId: "tab-1",
      rememberedActiveTabId: "tab-3",
      userSelectedTab: false,
      activatedFallback: true,
      visible: true,
    });
    expect(second).toEqual({ activate: false, markFallback: false });

    // Remembered tab-3 arrives: takes focus to restore the exact tab the user was on.
    const third = decideAttachedTabActivation({
      requestedActivate: false,
      recovered: true,
      tabId: "tab-3",
      currentActiveTabId: "tab-1",
      rememberedActiveTabId: "tab-3",
      userSelectedTab: false,
      activatedFallback: true,
      visible: true,
    });
    expect(third).toEqual({ activate: true, markFallback: true });
  });

  it("never overrides an explicit user tab selection during recovery", () => {
    const decision = decideAttachedTabActivation({
      requestedActivate: false,
      recovered: true,
      tabId: "tab-3",
      currentActiveTabId: "tab-2",
      rememberedActiveTabId: "tab-3",
      userSelectedTab: true,
      activatedFallback: true,
      visible: true,
    });
    expect(decision).toEqual({ activate: false, markFallback: false });
  });

  it("never steals focus from an existing active tab when a late recovered terminal arrives", () => {
    const decision = decideAttachedTabActivation({
      requestedActivate: false,
      recovered: true,
      tabId: "tab-late",
      currentActiveTabId: "file-tab-1",
      rememberedActiveTabId: null,
      userSelectedTab: false,
      activatedFallback: false,
      visible: true,
    });
    expect(decision).toEqual({ activate: false, markFallback: false });
  });

  it("does not steal focus in a hidden project on non-recovered attachments", () => {
    expect(
      decideAttachedTabActivation({
        requestedActivate: true,
        recovered: false,
        tabId: "tab-new",
        currentActiveTabId: "tab-current",
        rememberedActiveTabId: null,
        userSelectedTab: false,
        activatedFallback: false,
        visible: false,
      }),
    ).toEqual({ activate: false, markFallback: false });

    // When visible, requested activation still applies.
    expect(
      decideAttachedTabActivation({
        requestedActivate: true,
        recovered: false,
        tabId: "tab-new",
        currentActiveTabId: "tab-current",
        rememberedActiveTabId: null,
        userSelectedTab: false,
        activatedFallback: false,
        visible: true,
      }),
    ).toEqual({ activate: true, markFallback: false });
  });
});

describe("shouldActivateAgentAction", () => {
  it("only activates agent-initiated actions when the project is visible and setting allows", () => {
    expect(shouldActivateAgentAction(true, true)).toBe(true);
    expect(shouldActivateAgentAction(false, true)).toBe(false);
    expect(shouldActivateAgentAction(true, false)).toBe(false);
    expect(shouldActivateAgentAction(false, false)).toBe(false);
  });
});

describe("visiting tab persistence", () => {
  beforeEach(() => sessionStorage.clear());

  it("remembers and restores selected tab per visiting project", () => {
    expect(rememberedVisitingTab("visit:p1")).toBeNull();
    rememberVisitingTab("visit:p1", "remote:w:42");
    rememberVisitingTab("visit:p2", "local:7");
    expect(rememberedVisitingTab("visit:p1")).toBe("remote:w:42");
    expect(rememberedVisitingTab("visit:p2")).toBe("local:7");
  });
});

describe("tab opener return-on-close", () => {
  it("returns to the originating tab when closing a link/image tab opened at the end of 5 tabs", () => {
    const openers = new Map<string, string>();
    // User is on tab-2 out of [tab-1..tab-5], clicks a link opening image-6 at index 5.
    handleActiveTabTransition(openers, "tab-2", "image-6", true, true);
    expect(openers.get("image-6")).toBe("tab-2");

    // Closing image-6 returns directly to tab-2 instead of tab-5.
    const next = nextActiveTabAfterClose({
      closingId: "image-6",
      closingIndex: 5,
      remainingIds: ["tab-1", "tab-2", "tab-3", "tab-4", "tab-5"],
      openers,
    });
    expect(next).toBe("tab-2");
  });

  it("supports chained links (Agent -> File -> Image) and re-parents if the middle tab closes", () => {
    const openers = new Map<string, string>();
    handleActiveTabTransition(openers, "agent-2", "file-1", true, true);
    handleActiveTabTransition(openers, "file-1", "image-2", true, true);

    // Closing image-2 goes back to file-1; closing file-1 goes back to agent-2.
    expect(
      nextActiveTabAfterClose({
        closingId: "image-2",
        closingIndex: 6,
        remainingIds: ["agent-1", "agent-2", "agent-3", "file-1"],
        openers,
      }),
    ).toBe("file-1");
    pruneClosedTabOpener(openers, "image-2");
    // Returning from closed image-2 to file-1 preserves file-1's opener (agent-2).
    handleActiveTabTransition(openers, "image-2", "file-1", false, false);
    expect(
      nextActiveTabAfterClose({
        closingId: "file-1",
        closingIndex: 3,
        remainingIds: ["agent-1", "agent-2", "agent-3"],
        openers,
      }),
    ).toBe("agent-2");

    // Re-parenting: if middle tab closes while on image-2, closing image-2 returns to agent-2.
    const chained = new Map<string, string>();
    handleActiveTabTransition(chained, "agent-2", "file-1", true, true);
    handleActiveTabTransition(chained, "file-1", "image-2", true, true);
    pruneClosedTabOpener(chained, "file-1");
    expect(
      nextActiveTabAfterClose({
        closingId: "image-2",
        closingIndex: 4,
        remainingIds: ["agent-1", "agent-2", "agent-3"],
        openers: chained,
      }),
    ).toBe("agent-2");
  });

  it("returns to the originating tab when clicking a link to an already-open tab", () => {
    const openers = new Map<string, string>();
    recordTabOpener(openers, "existing-img", "agent-2");
    handleActiveTabTransition(openers, "agent-2", "existing-img", true, false);
    expect(
      nextActiveTabAfterClose({
        closingId: "existing-img",
        closingIndex: 4,
        remainingIds: ["agent-1", "agent-2", "agent-3", "agent-4"],
        openers,
      }),
    ).toBe("agent-2");
  });

  it("clears opener when manually switching away to an unrelated tab and falls back to neighbour", () => {
    const openers = new Map<string, string>();
    handleActiveTabTransition(openers, "agent-2", "image-6", true, true);
    // User clicks away from image-6 to agent-4 (unrelated).
    handleActiveTabTransition(openers, "image-6", "agent-4", true, false);
    expect(openers.has("image-6")).toBe(false);

    // Later closing image-6 at index 2 lands on neighbour tab-4.
    expect(
      nextActiveTabAfterClose({
        closingId: "image-6",
        closingIndex: 2,
        remainingIds: ["tab-1", "tab-2", "tab-4", "tab-5"],
        openers,
      }),
    ).toBe("tab-4");
  });

  it("prevents opener cycles and still prefers a surviving split-pane sibling", () => {
    const openers = new Map<string, string>();
    recordTabOpener(openers, "b", "a");
    recordTabOpener(openers, "a", "b");
    expect(openers.get("a")).toBe("b");
    expect(openers.has("b")).toBe(false);

    expect(
      nextActiveTabAfterClose({
        closingId: "pane-2",
        closingIndex: 1,
        remainingIds: ["tab-1", "pane-1", "tab-3"],
        nextGroupActive: "pane-1",
        openers: new Map([["pane-2", "tab-1"]]),
      }),
    ).toBe("pane-1");
  });
});
