import { describe, expect, it, vi } from "vitest";
import { MachineReads, readMachine, readTargetsInParallel, withTimeout } from "./useAllWorkspacesPlan";
import type { MachineRead } from "./allProjects";

const read = (name: string, env = "remote:a"): MachineRead => ({ env, name, projects: [], openIds: [], sessions: [] });

describe("MachineReads", () => {
  it("keeps a machine's last read through a failed pass, and waits before asking again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let t = 0;
    const reads = new MachineReads<string>(() => t);
    expect((await reads.get("a", async () => ({ read: read("first"), machine: "m" })))?.read.name).toBe("first");
    // Times out: what it showed last time stays.
    expect((await reads.get("a", async () => Promise.reject(new Error("timed out"))))?.read.name).toBe("first");
    // A transient failure gets another chance on the next poll.
    t = 15_000;
    const retry = vi.fn(async () => Promise.reject(new Error("still unavailable")));
    expect((await reads.get("a", retry))?.read.name).toBe("first");
    expect(retry).toHaveBeenCalledOnce();
    // Only repeated failures incur the longer cooldown.
    const run = vi.fn(async () => ({ read: read("second"), machine: "m" }));
    t = 30_000;
    expect((await reads.get("a", run))?.read.name).toBe("first");
    expect(run).not.toHaveBeenCalled();
    t = 76_000;
    expect((await reads.get("a", run))?.read.name).toBe("second");
  });

  it("has nothing for a machine never read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reads = new MachineReads<string>();
    expect(await reads.get("b", async () => Promise.reject(new Error("no")))).toBeUndefined();
  });
});

describe("readMachine", () => {
  it("reads the store text and the live terminals", async () => {
    const invoke = vi.fn(async (command: string) =>
      command === "store_load"
        ? JSON.stringify({ projects: [{ id: "p", name: "P", components: [] }], openIds: ["p"] })
        : [{ id: 4, cwd: "/w/p", title: "agent" }, { id: "bad" }],
    ) as never;
    const got = await readMachine("remote:a", "A very long workspace name", invoke);
    expect(got.name).toBe("A very long wo");
    expect(got.openIds).toEqual(["p"]);
    expect(got.sessions).toEqual([{ id: 4, cwd: "/w/p", title: "agent" }]);
  });

  it("keeps previous agents through a partial failure and clears them on a successful empty list", async () => {
    const previous = { ...read("Mini"), sessions: [{ id: 3, cwd: "/repo" }] };
    const invoke = vi.fn(async (command: string) => {
      if (command === "pty_stats") throw new Error("timeout");
      return { openIds: ["p"] };
    }) as never;
    const partial = await readMachine("remote:a", "Mini", invoke, 100, previous);
    expect(partial.sessions).toEqual(previous.sessions);
    expect(partial.openIds).toEqual(["p"]);
    const fresh = await readMachine("remote:a", "Mini", vi.fn(async () => []) as never, 100, partial);
    expect(fresh.sessions).toEqual([]);
  });

  it("keeps live terminals when store_load fails, and throws only when both fail", async () => {
    const partial = vi.fn(async (command: string) => {
      if (command === "store_load") throw new Error("no store");
      return [{ id: 7, cwd: "/repo/wt", title: "codex" }];
    }) as never;
    const got = await readMachine("remote:a", "linux", partial);
    expect(got.projects).toEqual([]);
    expect(got.sessions).toEqual([{ id: 7, cwd: "/repo/wt", title: "codex" }]);

    const broken = vi.fn(async () => {
      throw new Error("unreachable");
    }) as never;
    await expect(readMachine("remote:a", "linux", broken)).rejects.toThrow("unreachable");
  });
});

describe("readTargetsInParallel", () => {
  it("keeps slow agents visible during a partial refresh", async () => {
    const memory = new MachineReads<string>();
    await memory.get("slow", async () => ({ read: read("Old"), machine: "slow" }));
    const seen: string[][] = [];
    await readTargetsInParallel([
      { key: "fast", env: "local", load: async () => ({ read: read("Mac", "local"), machine: "fast" }) },
      { key: "slow", env: "remote:a", load: async () => {
        await Promise.resolve();
        return { read: read("New"), machine: "slow" };
      } },
    ], memory, (reads) => seen.push(reads.map((r) => r.name)));
    expect(seen).toEqual([["Mac", "Old"], ["Mac", "New"]]);
  });

  it("publishes fast machines immediately without waiting on an offline or hanging host", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const memory = new MachineReads<string>();
    const snapshots: string[][] = [];
    let releaseHanging!: () => void;
    const hanging = new Promise<never>(() => {
      releaseHanging = () => {};
    });
    void releaseHanging;

    const promise = readTargetsInParallel(
      [
        {
          key: "local",
          env: "local",
          load: async () => ({ read: read("This Mac", "local"), machine: "m-local" }),
        },
        {
          key: "offline-mini",
          env: "remote:mini",
          load: () => withTimeout(hanging, 25),
        },
        {
          key: "fast-linux",
          env: "remote:linux",
          load: async () => ({ read: read("Linux", "remote:linux"), machine: "m-linux" }),
        },
      ],
      memory,
      (reads) => {
        snapshots.push(reads.map((r) => r.name));
      },
    );

    // Before the 25ms timeout on offline-mini fires, fast machines must already have published!
    await Promise.resolve();
    await Promise.resolve();
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(snapshots.some((s) => s.includes("This Mac") && s.includes("Linux"))).toBe(true);

    const final = await promise;
    expect(final.reads.map((r) => r.name)).toEqual(["This Mac", "Linux"]);
  });
});
