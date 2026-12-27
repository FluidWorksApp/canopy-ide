// Mounted local projects own their unsaved buffers. A client-mode reload may
// detach terminals safely, but must not silently discard those buffers.
const guards = new Set<() => boolean>();
export function registerExecutionModeGuard(canLeave: () => boolean): () => void {
  guards.add(canLeave);
  return () => { guards.delete(canLeave); };
}
export function canSwitchExecutionMode(): boolean {
  for (const canLeave of guards) {
    try { if (!canLeave()) return false; }
    catch { return false; }
  }
  return true;
}

export async function setExecutionMode(
  mode: "local" | "remote",
  activate?: () => Promise<void>,
): Promise<void> {
  const { isTauri, invoke } = await import("@tauri-apps/api/core");
  // Pause before changing the saved workspace. A busy runner must leave
  // both the current page and the next launch on the original workspace.
  const started = performance.now();
  const generation = isTauri() ? await invoke<number>("prepare_workspace_switch") : null;
  try {
    if (!canSwitchExecutionMode()) throw Error("Save or close unsaved files before changing workspace.");
    await activate?.();
    // Leave headroom before the desktop's 30-second recovery timer.
    if (generation !== null && performance.now() - started >= 25000) {
      throw Error("Workspace setup took too long. Try switching again.");
    }
    if (generation !== null) await invoke("execution_mode_set", { mode });
    localStorage.setItem("canopy.execution-mode", mode);
    window.location.reload();
  } catch (error) {
    if (generation !== null) await invoke("cancel_workspace_switch", { generation }).catch(console.warn);
    throw error;
  }
}

export async function savedExecutionMode(): Promise<string | null> {
  const { isTauri, invoke } = await import("@tauri-apps/api/core");
  if (isTauri()) {
    const mode = await invoke<string | null>("execution_mode_get");
    if (mode) return mode;
  }
  return localStorage.getItem("canopy.execution-mode");
}
