import { beforeEach, describe, expect, it } from "vitest";
import * as preferences from "./preferences";
import { automaticPreference, inheritPreference, targetPreference } from "./types";

describe("placement preferences", () => {
  beforeEach(() => localStorage.clear());

  it("defaults global placement to Automatic and overrides to Use default", () => {
    expect(preferences.getGlobalPreference()).toEqual(automaticPreference());
    expect(preferences.getProjectPreference("a")).toEqual(inheritPreference());
    expect(preferences.getAgentPreference("claude")).toEqual(inheritPreference());
  });

  it("round-trips concrete targets without collapsing their stable IDs", () => {
    preferences.setGlobalPreference(targetPreference({ kind: "local" }));
    preferences.setProjectPreference("a", targetPreference({ kind: "remote", workspaceId: "workspace-a" }));
    preferences.setAgentPreference("claude", targetPreference({ kind: "remote", workspaceId: "machine-a" }));
    expect(preferences.getGlobalPreference()).toEqual(targetPreference({ kind: "local" }));
    expect(preferences.getProjectPreference("a")).toEqual(targetPreference({ kind: "remote", workspaceId: "workspace-a" }));
    expect(preferences.getAgentPreference("claude")).toEqual(targetPreference({ kind: "remote", workspaceId: "machine-a" }));

    preferences.setProjectPreference("b", targetPreference({ kind: "remote", workspaceId: "workspace-b" }));
    expect(preferences.getProjectPreference("a")).not.toEqual(preferences.getProjectPreference("b"));
  });

  it("Use default clears an override while Automatic remains explicit", () => {
    preferences.setProjectPreference("a", automaticPreference());
    expect(preferences.getProjectPreference("a")).toEqual(automaticPreference());
    preferences.setProjectPreference("a", inheritPreference());
    expect(preferences.getProjectPreference("a")).toEqual(inheritPreference());
  });

  it("migrates legacy values without inventing a generic remote target", () => {
    localStorage.setItem("canopy:placement:v1", JSON.stringify({
      global: "balance",
      projects: { inherited: "auto", automatic: "balance", local: "local", remote: "remote" },
      agents: { remote: "remote" },
    }));
    expect(preferences.getGlobalPreference()).toEqual(automaticPreference());
    expect(preferences.getProjectPreference("inherited")).toEqual(inheritPreference());
    expect(preferences.getProjectPreference("automatic")).toEqual(automaticPreference());
    expect(preferences.getProjectPreference("local")).toEqual(targetPreference({ kind: "local" }));
    expect(preferences.getProjectPreference("remote")).toEqual(inheritPreference());
    expect(preferences.getAgentPreference("remote")).toEqual(inheritPreference());
  });

  it("drops a saved T3 machine choice, which no longer exists", () => {
    localStorage.setItem("canopy:placement:v1", JSON.stringify({
      global: { mode: "target", target: { kind: "t3", machineId: "m1" } },
      projects: { a: { mode: "target", target: { kind: "t3", machineId: "m1" } } },
    }));
    expect(preferences.getGlobalPreference()).toEqual(automaticPreference());
    expect(preferences.getProjectPreference("a")).toEqual(inheritPreference());
  });

  it("maps legacy global auto to Automatic and ignores corrupt values", () => {
    localStorage.setItem("canopy:placement:v1", JSON.stringify({ global: "auto" }));
    expect(preferences.getGlobalPreference()).toEqual(automaticPreference());
    localStorage.setItem("canopy:placement:v1", "{nope");
    expect(preferences.getGlobalPreference()).toEqual(automaticPreference());
    localStorage.setItem("canopy:placement:v1", JSON.stringify({ global: "x", projects: { a: "bogus" }, lastSelected: "bogus" }));
    expect(preferences.getProjectPreference("a")).toEqual(inheritPreference());
    expect(preferences.getLastSelectedPreference()).toBeNull();
  });

  it("remembers the last selected Run on machine across launches", () => {
    const local = { kind: "local" as const };
    const remote = { kind: "remote" as const, workspaceId: "ws-mac-mini" };
    const targets = [
      { target: local, name: "This Mac", online: true },
      { target: remote, name: "CORAAs-Mac-mini.local", online: true },
    ];

    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets })).toEqual(automaticPreference());

    preferences.setLastSelectedPreference(targetPreference(local));
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets })).toEqual(targetPreference(local));
    expect(preferences.initialLaunchPreference({ projectId: "p2", agentKind: "codex", targets })).toEqual(targetPreference(local));

    preferences.setLastSelectedPreference(targetPreference(remote));
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets })).toEqual(targetPreference(remote));

    preferences.setLastSelectedPreference(automaticPreference());
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets })).toEqual(automaticPreference());
  });

  it("falls back when the remembered remote machine is offline or removed", () => {
    const local = { kind: "local" as const };
    const remote = { kind: "remote" as const, workspaceId: "ws-mac-mini" };
    preferences.setLastSelectedPreference(targetPreference(remote));

    const offlineTargets = [
      { target: local, name: "This Mac", online: true },
      { target: remote, name: "CORAAs-Mac-mini.local", online: false },
    ];
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets: offlineTargets })).toEqual(
      automaticPreference(),
    );

    const onlineAgain = [
      { target: local, name: "This Mac", online: true },
      { target: remote, name: "CORAAs-Mac-mini.local", online: true },
    ];
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets: onlineAgain })).toEqual(
      targetPreference(remote),
    );
  });

  it("supersedes the remembered choice only when an explicit default actually changes", () => {
    const local = { kind: "local" as const };
    const remote = { kind: "remote" as const, workspaceId: "ws-1" };
    const targets = [
      { target: local, name: "This Mac", online: true },
      { target: remote, name: "Cloud", online: true },
    ];

    preferences.setLastSelectedPreference(targetPreference(local));
    // Saving an unchanged project override (e.g., editing a project's name) preserves the remembered choice.
    preferences.setProjectPreference("p1", inheritPreference());
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets })).toEqual(targetPreference(local));

    // Explicitly changing the project or global default takes precedence until the user picks again.
    preferences.setProjectPreference("p1", targetPreference(remote));
    expect(preferences.initialLaunchPreference({ projectId: "p1", agentKind: "claude", targets })).toEqual(targetPreference(remote));

    preferences.setLastSelectedPreference(targetPreference(local));
    preferences.setGlobalPreference(targetPreference(remote));
    expect(preferences.initialLaunchPreference({ projectId: "p2", agentKind: "claude", targets })).toEqual(targetPreference(remote));
  });
});
