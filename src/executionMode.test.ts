import { expect, it, vi } from "vitest";
import { canSwitchExecutionMode, registerExecutionModeGuard, setExecutionMode } from "./executionMode";
it("protects unsaved buffers across every mounted project", () => {
  let dirty = true;
  const clean = registerExecutionModeGuard(() => true);
  const editing = registerExecutionModeGuard(() => !dirty);
  try {
    expect(canSwitchExecutionMode()).toBe(false);
    dirty = false;
    expect(canSwitchExecutionMode()).toBe(true);
  } finally { clean(); editing(); }
});
it("fails closed on an unhealthy owner and releases the guard on teardown", () => {
  const release = registerExecutionModeGuard(() => { throw new Error("unavailable"); });
  expect(canSwitchExecutionMode()).toBe(false);
  release();
  expect(canSwitchExecutionMode()).toBe(true);
});

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke }));

it("leaves the saved workspace untouched when a runner is busy", async () => {
  invoke.mockReset().mockRejectedValueOnce(new Error("busy"));
  const activate = vi.fn();
  await expect(setExecutionMode("remote", activate)).rejects.toThrow("busy");
  expect(activate).not.toHaveBeenCalled();
  expect(invoke.mock.calls).toEqual([["prepare_workspace_switch"]]);
});

it("resumes the current runner if activation fails", async () => {
  invoke.mockReset().mockResolvedValueOnce(42).mockResolvedValueOnce(undefined);
  await expect(setExecutionMode("remote", async () => { throw Error("offline"); })).rejects.toThrow("offline");
  expect(invoke.mock.calls).toEqual([
    ["prepare_workspace_switch"],
    ["cancel_workspace_switch", { generation: 42 }],
  ]);
});
