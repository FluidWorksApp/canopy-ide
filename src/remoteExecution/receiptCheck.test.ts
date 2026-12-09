import { describe, expect, it, vi } from "vitest";
import { MACHINE_RUN_LATE_MS, workspaceReceiptCheck } from "./receiptCheck";

const sleep = async () => {};

describe("workspaceReceiptCheck", () => {
  it("starts a host job and polls until it finishes", async () => {
    const answers = [{ state: "running" }, { state: "running" }, { state: "done", result: { code: 0 } }];
    const native = vi.fn(async (command: string) => (command === "receipt_check_start" ? { id: "j1" } : answers.shift())) as never;
    await expect(workspaceReceiptCheck(native, { cwd: "/workspace", argv: ["npm", "test"] }, () => false, sleep)).resolves.toEqual({ code: 0 });
    expect((native as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([c]) => c === "receipt_check_status")).toHaveLength(3);
  });

  it("falls back to one long request on an older host", async () => {
    const native = vi.fn(async (command: string) => {
      if (command === "receipt_check_start") throw Error("The workspace host does not support receipt_check_start yet");
      return { code: 1 };
    }) as never;
    await expect(workspaceReceiptCheck(native, {}, () => false, sleep)).resolves.toEqual({ code: 1 });
  });

  it("rides out a reconnect, but reports a failed check and a lost job", async () => {
    let calls = 0;
    const flaky = vi.fn(async (command: string) => {
      if (command === "receipt_check_start") return { id: "j" };
      calls++;
      if (calls < 3) throw Error("network");
      return { state: "failed", error: "Invalid check command" };
    }) as never;
    await expect(workspaceReceiptCheck(flaky, {}, () => false, sleep)).rejects.toThrow("Invalid check command");
    const lost = vi.fn(async (command: string) => {
      if (command === "receipt_check_start") return { id: "j" };
      throw Error("No such check (it finished long ago, or the workspace restarted)");
    }) as never;
    await expect(workspaceReceiptCheck(lost, {}, () => false, sleep)).rejects.toThrow("No such check");
  });
  it("says the command may still be running when the workspace stays out of reach", async () => {
    const down = vi.fn(async (command: string) => {
      if (command === "receipt_check_start") return { id: "j" };
      throw Error("Fetch is aborted");
    }) as never;
    await expect(workspaceReceiptCheck(down, {}, () => false, sleep)).rejects.toThrow(/Lost touch with the workspace.*Fetch is aborted.*may still be running/s);
  });

  it("stops waiting on a machine-channel command its host should have stopped, and says so", async () => {
    let clock = 0;
    const native = vi.fn(async (command: string) => {
      if (command === "receipt_check_start") return { id: "j" };
      clock += 60_000;
      return { state: "running" };
    }) as never;
    await expect(
      workspaceReceiptCheck(native, { lane: "machine", timeoutMs: 5 * 60_000 }, () => false, sleep, () => clock),
    ).rejects.toThrow(/has not reported the end of the command.*may still be running/s);
    // It waited out the command's own time and the grace, no longer.
    expect(clock).toBeGreaterThan(5 * 60_000 + MACHINE_RUN_LATE_MS);
    expect(clock).toBeLessThanOrEqual(5 * 60_000 + MACHINE_RUN_LATE_MS + 60_000);
  });

  it("keeps waiting for a check queued behind others: its wait has no bound", async () => {
    let clock = 0;
    let polls = 0;
    const native = vi.fn(async (command: string) => {
      if (command === "receipt_check_start") return { id: "j" };
      clock += 60_000;
      return ++polls < 60 ? { state: "running" } : { state: "done", result: { code: 0 } };
    }) as never;
    await expect(workspaceReceiptCheck(native, { timeoutMs: 5 * 60_000 }, () => false, sleep, () => clock)).resolves.toEqual({ code: 0 });
  });
});
