import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOST_NEWER_EVENT,
  OWN_HOST_UPDATE_EVENT,
  awaitHostUpdate,
  followAppVersion,
  installCommand,
  ownHostStep,
  pushHostPackage,
  resetHostUpdateClaims,
  claimHostUpdate,
  RETRY_AFTER_MS,
  type HostListing,
  type HostPackage,
} from "./ownHostUpdate";

const pkg: HostPackage = { version: "0.5.24", size: 400_000, sha256: "a".repeat(64) };
const own = (extra: Partial<HostListing> = {}): HostListing => ({ host: "box", scope: "drive", ...extra });

describe("ownHostStep", () => {
  it("updates a canopy-host machine that is older, or too old to say its version", () => {
    expect(ownHostStep(own({ hostVersion: "0.5.23" }), "0.5.24", pkg)).toEqual({ kind: "push", from: "0.5.23", to: "0.5.24" });
    expect(ownHostStep(own(), "0.5.24", pkg)).toEqual({ kind: "push", from: null, to: "0.5.24" });
  });

  it("leaves a current machine, a cloud workspace and a viewer alone", () => {
    expect(ownHostStep(own({ hostVersion: "0.5.24" }), "0.5.24", pkg)).toBeNull();
    expect(ownHostStep({ scope: "drive" }, "0.5.24", pkg)).toBeNull();
    expect(ownHostStep(own({ scope: "view" }), "0.5.24", pkg)).toBeNull();
    // A build without the package, or with one of another version, sends nothing.
    expect(ownHostStep(own(), "0.5.24", null)).toBeNull();
    expect(ownHostStep(own(), "0.5.25", pkg)).toBeNull();
  });

  it("says this app is behind when the machine runs a newer host", () => {
    expect(ownHostStep(own({ hostVersion: "0.5.25", scope: "view" }), "0.5.24", pkg)).toEqual({ kind: "app-behind", version: "0.5.25" });
  });

  it("does not push again over a failure the machine reported for this version", () => {
    expect(ownHostStep(own({ hostVersion: "0.5.23", hostUpdate: { version: "0.5.24", ok: false, error: "npm ERR!", at: 1 } }), "0.5.24", pkg))
      .toEqual({ kind: "failed", version: "0.5.24", error: "npm ERR!" });
  });
});

describe("installCommand", () => {
  it("hands the package to systemd on Linux and launchctl on macOS, and cleans up when it cannot", () => {
    const line = installCommand(".canopy-host-update-0.5.24-ab12.tgz");
    expect(line).toContain("systemd-run --user --collect --unit=canopy-host-update");
    expect(line).toContain("dev.canopyide.canopy-host-update");
    expect(line).toContain("launchctl bootstrap");
    expect(line).toContain('update --from "$PWD/"\'.canopy-host-update-0.5.24-ab12.tgz\'');
    expect(line).toContain("canopy-host-update.XXXXXXXX");
    expect(line.endsWith("|| { rm -f '.canopy-host-update-0.5.24-ab12.tgz'; exit 1; }")).toBe(true);
  });

  it("refuses any other file name", () => {
    expect(() => installCommand("x'; rm -rf ~ #.tgz")).toThrow();
  });
});

describe("pushHostPackage", () => {
  it("uploads in chunks, checks the hash, then starts the install", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const native = vi.fn(async (command: string, args: Record<string, unknown>) => {
      calls.push([command, args]);
      return (command === "fs_upload_begin" ? { id: "u1" } : null) as never;
    });
    const run = vi.fn(async () => 0);
    await pushHostPackage({ pkg, read: async () => "QUJD", native, run, suffix: "s1" });
    expect(calls[0]).toEqual(["fs_upload_begin", { path: ".canopy-host-update-0.5.24-s1.tgz", size: 400_000, mode: 0o600 }]);
    expect(calls.filter(([c]) => c === "fs_upload_chunk").map(([, a]) => a.offset)).toEqual([0, 196_608, 393_216]);
    expect(calls.at(-1)).toEqual(["fs_upload_finish", { id: "u1", sha256: pkg.sha256 }]);
    expect(run).toHaveBeenCalledWith(installCommand(".canopy-host-update-0.5.24-s1.tgz"));
  });

  it("aborts the upload when a chunk fails, and reports a failed start", async () => {
    const seen: string[] = [];
    const native = vi.fn(async (command: string) => {
      seen.push(command);
      if (command === "fs_upload_chunk") throw Error("lost");
      return { id: "u1" } as never;
    });
    await expect(pushHostPackage({ pkg, read: async () => "", native, run: async () => 0 })).rejects.toThrow("lost");
    expect(seen.at(-1)).toBe("fs_upload_abort");
    const ok = vi.fn(async (command: string) => (command === "fs_upload_begin" ? { id: "u1" } : null) as never);
    await expect(pushHostPackage({ pkg, read: async () => "", native: ok, run: async () => 1 })).rejects.toThrow(/could not start/);
  });
});

describe("awaitHostUpdate", () => {
  it("waits through the restart for the new version", async () => {
    const answers: (HostListing | Error)[] = [own({ hostVersion: "0.5.23" }), Error("restarting"), own({ hostVersion: "0.5.24" })];
    const list = async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; };
    expect(await awaitHostUpdate(list, "0.5.24", { sleep: async () => {} })).toEqual({ ok: true });
  });

  it("returns the machine's own reason when the install rolled back", async () => {
    const list = async () => own({ hostVersion: "0.5.23", hostUpdate: { version: "0.5.24", ok: false, error: "did not start", at: 5 } });
    expect(await awaitHostUpdate(list, "0.5.24", { sleep: async () => {} })).toEqual({ ok: false, error: "did not start" });
  });
});

describe("followAppVersion", () => {
  beforeEach(() => resetHostUpdateClaims());
  const base = { read: async () => "", native: async () => ({ id: "u" }) as never, run: async () => 0 };

  it("updates the machine once, and reports each step", async () => {
    const emit = vi.fn();
    const wait = vi.fn(async () => ({ ok: true }) as const);
    const deps = { ...base, endpoint: "http://box:8787", list: async () => own({ hostVersion: "0.5.23" }), appVersion: "0.5.24", pkg, emit, wait };
    await followAppVersion(deps);
    expect(emit.mock.calls.map(([name, detail]) => [name, detail.phase])).toEqual([[OWN_HOST_UPDATE_EVENT, "updating"], [OWN_HOST_UPDATE_EVENT, "updated"]]);
    // A second connection in the same run does not try again.
    await followAppVersion(deps);
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it("tells the app to update itself when the machine is ahead", async () => {
    const emit = vi.fn();
    await followAppVersion({ ...base, endpoint: "http://box:8787", list: async () => own({ hostVersion: "0.5.25" }), appVersion: "0.5.24", pkg, emit });
    expect(emit).toHaveBeenCalledWith(HOST_NEWER_EVENT, { machine: "box", version: "0.5.25" });
  });

  it("reports a failed upload instead of throwing", async () => {
    const emit = vi.fn();
    const native = async () => { throw Error("Workspace is busy"); };
    await followAppVersion({ ...base, native, endpoint: "http://box:8787", list: async () => own(), appVersion: "0.5.24", pkg, emit });
    expect(emit.mock.calls.at(-1)?.[1]).toEqual({ phase: "failed", machine: "box", version: "0.5.24", error: "Workspace is busy" });
  });
});

describe("claimHostUpdate", () => {
  beforeEach(() => resetHostUpdateClaims());
  it("tries a machine and version once, across launches, and again after a while", () => {
    expect(claimHostUpdate("http://box:8787", "0.5.24", 1000)).toBe(true);
    expect(claimHostUpdate("http://box:8787", "0.5.24", 2000)).toBe(false);
    expect(claimHostUpdate("http://other:8787", "0.5.24", 2000)).toBe(true);
    expect(JSON.parse(localStorage.getItem("canopy.ownHostUpdate.tried") ?? "{}")).toHaveProperty(["http://box:8787|0.5.24"], 1000);
    expect(claimHostUpdate("http://box:8787", "0.5.24", 1000 + RETRY_AFTER_MS)).toBe(true);
  });
});
