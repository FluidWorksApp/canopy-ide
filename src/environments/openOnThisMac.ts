// "All workspaces" while a remote workspace is the window's machine: a project
// this Mac has is one click from its full view. The click switches the window
// back to this Mac, which reloads it, so the project to open rides across the
// reload in sessionStorage and is opened once the Mac's workspace has loaded.
import { setExecutionMode } from "../executionMode";

const KEY = "canopy.open-on-this-mac";

export function openOnThisMac(projectId: string, switchToMac: () => Promise<void> = () => setExecutionMode("local")): Promise<void> {
  try {
    sessionStorage.setItem(KEY, projectId);
  } catch {
    /* Storage blocked: the window still switches; the project just isn't preselected. */
  }
  return switchToMac();
}

/** The project a switch to this Mac asked for, once. */
export function takeOpenOnThisMac(): string | null {
  try {
    const id = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return id;
  } catch {
    return null;
  }
}
