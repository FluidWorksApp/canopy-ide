// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  decideAttachedTabActivation,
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
