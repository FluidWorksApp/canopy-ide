import { afterEach, expect, it, vi } from "vitest";
import type { Host } from "../host/contract";
import { EnvironmentRegistry } from "./registry";
import { connectMachine, disconnectMachine } from "./live";
import type { TemporaryDeps } from "../remoteExecution/temporaryWorkspace";

// Your own machine (a canopy-host link) opens through its saved connection and
// /open, which reports the folder its files live in. Stubbed for "own-*" ids.
vi.mock("../remoteExecution/temporaryWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../remoteExecution/temporaryWorkspace")>();
  return {
    ...actual,
    openTemporaryWorkspace: (workspaceId: string, deps?: TemporaryDeps) =>
      workspaceId.startsWith("own-")
        ? actual.openSavedMachine("saved-1", {
            saved: async () => ({ workspaceId, workspaceName: "ip-172-31-10-189", endpoint: "http://127.0.0.1:8787", token: "synthetic-token-0123456789abcdef" }) as never,
            open: async () => ({ root: "/home/ubuntu/work" }),
            makeHost: deps!.makeHost,
          })
        : actual.openTemporaryWorkspace(workspaceId, deps),
  };
});

const fakeDeps = () => {
  const dispose = vi.fn();
  const host = { kind: "socket", readOnly: false, invoke: vi.fn(), listen: vi.fn(), channel: vi.fn(), dispose } as unknown as Host & { dispose: () => void };
  const deps: TemporaryDeps = {
    connect: vi.fn(async (workspaceId: string) => ({ workspaceId, workspaceName: "Workstation", endpoint: "e", token: "t" }) as never),
    clientId: () => "c",
    makeHost: () => host as never,
  };
  return { deps, dispose };
};

afterEach(async () => {
  await disconnectMachine("ws1", new EnvironmentRegistry());
  await disconnectMachine("own-1", new EnvironmentRegistry());
});

it("connects once, reuses the connection and does not become the primary", async () => {
  const registry = new EnvironmentRegistry();
  const { deps } = fakeDeps();
  const a = await connectMachine("ws1", deps, registry);
  const b = await connectMachine("ws1", deps, registry);
  expect(a.env).toBe("remote:ws1");
  expect(b.name).toBe("Workstation");
  expect(deps.connect).toHaveBeenCalledTimes(1);
  expect(registry.get("remote:ws1")?.status).toBe("connected");
  expect(registry.primary).toBeUndefined();
});

it("lets go of a machine: closes it and removes it", async () => {
  const registry = new EnvironmentRegistry();
  const { deps, dispose } = fakeDeps();
  await connectMachine("ws1", deps, registry);
  await disconnectMachine("ws1", registry);
  expect(dispose).toHaveBeenCalled();
  expect(registry.get("remote:ws1")).toBeUndefined();
});

it("a failed connection is not remembered, so the next try connects again", async () => {
  const registry = new EnvironmentRegistry();
  const { deps } = fakeDeps();
  (deps.connect as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));
  await expect(connectMachine("ws1", deps, registry)).rejects.toThrow("offline");
  await expect(connectMachine("ws1", deps, registry)).resolves.toMatchObject({ env: "remote:ws1" });
});

// Setting a project up there (ProjectView's launch on another machine) must
// reach THAT machine and its folder: without them the mirror falls back to the
// window's own workspace and folder (/workspace), and a canopy-host rooted
// elsewhere answers "Path outside selected workspace".
it("hands back the machine's credential and folder for a setup there", async () => {
  const registry = new EnvironmentRegistry();
  const { deps } = fakeDeps();
  const own = await connectMachine("own-1", deps, registry);
  expect(own.root).toBe("/home/ubuntu/work");
  expect(own.target?.()).toMatchObject({ workspaceId: "own-1", endpoint: "http://127.0.0.1:8787" });
  const cloud = await connectMachine("ws1", deps, registry);
  expect(cloud.root).toBeUndefined();
  expect(cloud.target?.()).toMatchObject({ workspaceId: "ws1", endpoint: "e", token: "t" });
});
