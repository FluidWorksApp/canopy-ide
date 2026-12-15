import { beforeEach, describe, expect, it } from "vitest";
import {
  LOCAL_WORKSPACE_COLOR,
  REMOTE_WORKSPACE_PALETTE,
  resetWorkspaceColorsForTest,
  workspaceColor,
} from "./workspaceColors";

describe("workspaceColor", () => {
  beforeEach(() => {
    resetWorkspaceColorsForTest();
  });

  it("assigns the local sky-blue color for local/primary/empty environments", () => {
    expect(workspaceColor("local")).toBe(LOCAL_WORKSPACE_COLOR);
    expect(workspaceColor("primary")).toBe(LOCAL_WORKSPACE_COLOR);
    expect(workspaceColor(undefined)).toBe(LOCAL_WORKSPACE_COLOR);
    expect(workspaceColor(null)).toBe(LOCAL_WORKSPACE_COLOR);
  });

  it("normalizes remote:<id> and bare <id> to the exact same color", () => {
    const a = workspaceColor("remote:ip-172-31-10-189");
    const b = workspaceColor("ip-172-31-10-189");
    expect(a).toBe(b);
    expect(REMOTE_WORKSPACE_PALETTE).toContain(a);
  });

  it("assigns distinct colors to different remote workspaces without collisions", () => {
    const colors = [
      workspaceColor("remote:ws-alpha"),
      workspaceColor("remote:ws-beta"),
      workspaceColor("remote:ws-gamma"),
      workspaceColor("remote:ws-delta"),
    ];
    expect(new Set(colors).size).toBe(4);
    expect(colors).not.toContain(LOCAL_WORKSPACE_COLOR);
  });
});
