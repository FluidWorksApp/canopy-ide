// Every command the IDE invokes must have a known home in a Linux workspace:
// served by the workspace host, answered by NativeWorkspaceHost itself, run on
// the desktop (LOCAL_UI), or deliberately unsupported with a message. A new
// invoke("…") that is none of these would reach the user as "The Linux
// workspace does not support … yet" — this test fails first instead.
// docs/linux-workspace-parity.md records why each command sits where it does.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isNativeCommand } from "../../packages/remote-host/native-commands.mjs";
import { WORKSPACE_ADAPTER_COMMANDS, isDesktopLocal } from "./NativeWorkspaceHost";
import { UNSUPPORTED_REMOTE } from "./remoteSupport";
import { isHarnessCommand } from "./harnessCommands";

/** Invoked only through `@tauri-apps/api/core` directly (never the workspace
 *  host): the account, workspace switcher and sign-in plumbing of the desktop. */
const DESKTOP_DIRECT = new Set([
  "prepare_workspace_switch", "cancel_workspace_switch",
  "execution_remote_account_candidates", "execution_remote_activate", "execution_remote_forget",
  "execution_remote_import_accounts", "execution_remote_import_git", "execution_remote_list", "execution_remote_login_prepare", "execution_remote_saved_connection",
  // "Set up from this Mac" reads this Mac's repositories; the workspace half goes through the host (mirror_apply_*).
  "execution_mirror_inspect", "execution_mirror_send",
  "canopy_account_cache_key",
  // The preview tunnel lives on this computer; its tickets and teardown go
  // straight there from the workspace host, even once it is disposed.
  "workspace_forward_ticket", "workspace_forward_close",
  // The host package this app carries, read on this computer to update your own machine.
  "canopy_host_package", "canopy_host_package_read",
]);
/** Callers that branch on isRemoteHost() and never send this command to a
 *  workspace (the remote branch asks something else). */
const REMOTE_BRANCHED = new Set([
  // The subscription pool moves local terminals. Its callers check isRemoteHost,
  // because a workspace host cannot yet stop only the agent in a session.
  "pty_stop_foreground", "pty_foreground_running", "profile_carry_trust",
  "profiles_ensure_integration",
  "app_stats", // workspace_metrics remotely (ipc.ts)
  // onPtyExit/onPtySpawned listen for the adapter's pty:exit/pty:spawned events
  // remotely instead of polling for them (ipc.ts).
  "pty_renderer_events",
  // A workspace's git_share_context already reaches every project under
  // /workspace; jobScope.projectCheckouts falls back to it (ipc.ts).
  "git_project_checkouts",
  // ACP file writes: fsWriteFileConfined sends fs_write_file to a workspace host.
  "fs_write_file_confined",
  // The native terminal window opens on this computer; nativeTerm.ts returns
  // false on a remote or workspace host before it asks.
  "native_term_available", "native_term_open",
  // Handing a terminal to a native window, and back: the terminal and the window
  // are on this computer. nativeTerm.ts returns before it asks on a remote or
  // workspace host (the status reads nothing there).
  "native_term_hand_over", "native_term_take_back", "native_term_forget", "native_term_handover_status",
  // fsReadPreview reads this computer's disk, so it rejects on a workspace host.
  "fs_read_preview",
  // The machine channel's desktop file slices: channel.ts sends them only to a
  // machine marked `desktop` (this computer); a workspace gets fs_read_range
  // and fs_upload_* instead.
  "machine_file_read", "machine_file_write",
]);

const SRC = join(__dirname, "..");
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.|\.harness\.|\.d\.ts$/.test(name)) out.push(path);
  }
  return out;
}
/** `invoke("name"` / `invoke<T>("name"` — not invokeDesktop, which always
 *  reaches the desktop. */
function invokedCommands() {
  const found = new Map<string, string>();
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\binvoke\s*(?:<[^()]*?>)?\(\s*["'`]([a-z][a-z0-9_]*)["'`]/g))
      if (!found.has(match[1])) found.set(match[1], file.slice(SRC.length + 1));
  }
  return found;
}

describe("Linux workspace command coverage", () => {
  const invoked = invokedCommands();
  it("finds the IDE's commands", () => {
    expect(invoked.size).toBeGreaterThan(300);
  });
  it("gives every invoked command a home in a workspace", () => {
    const adapter = new Set<string>(WORKSPACE_ADAPTER_COMMANDS);
    const homeless = [...invoked]
      .filter(([command]) =>
        !isNativeCommand(command) && !adapter.has(command) && !isDesktopLocal(command) &&
        !UNSUPPORTED_REMOTE.has(command) && !isHarnessCommand(command) && !DESKTOP_DIRECT.has(command) && !REMOTE_BRANCHED.has(command))
      .map(([command, file]) => `${command} (${file})`)
      .sort();
    expect(homeless).toEqual([]);
  });
  // A host may still answer a command that later moved to the desktop (an
  // older app sends it there); an unsupported one must have no other home.
  it("never marks a served command unsupported", () => {
    const both = [...UNSUPPORTED_REMOTE].filter((command) => isNativeCommand(command) || isDesktopLocal(command));
    expect(both).toEqual([]);
  });
  it("lists only commands the adapter really handles", () => {
    const body = readFileSync(join(__dirname, "NativeWorkspaceHost.ts"), "utf8").split("async invoke<T>")[1];
    for (const command of WORKSPACE_ADAPTER_COMMANDS) expect(body, command).toContain(`'${command}'`);
  });
});
