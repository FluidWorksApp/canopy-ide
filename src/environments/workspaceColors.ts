// Consistent per-workspace color coding for "All workspaces".
//
// Local ("This Mac") always gets sky blue. Each remote workspace gets a
// distinct, high-contrast color from a curated palette, chosen deterministically
// without colliding with already-assigned workspaces and persisted locally so
// a machine keeps its color across restarts and reconnects.

const STORAGE_KEY = "canopy:workspace-colors:v1";

export const LOCAL_WORKSPACE_COLOR = "#60a5fa";

export const REMOTE_WORKSPACE_PALETTE = [
  "#f59e0b", // amber
  "#34d399", // emerald
  "#a78bfa", // violet
  "#fb7185", // rose
  "#22d3ee", // cyan
  "#fb923c", // orange
  "#f472b6", // pink
  "#a3e635", // lime
] as const;

function normalizeWorkspaceKey(envOrId: string | null | undefined): string {
  if (!envOrId) return "local";
  const trimmed = envOrId.trim();
  if (!trimmed || trimmed === "local" || trimmed === "primary") return "local";
  return trimmed.startsWith("remote:") ? trimmed.slice("remote:".length) : trimmed;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const assigned = new Map<string, string>();
let loaded = false;

function loadStored(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return;
    const allowed = new Set<string>(REMOTE_WORKSPACE_PALETTE);
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && allowed.has(v)) assigned.set(k, v);
    }
  } catch {
    /* ignore storage errors */
  }
}

function saveStored(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(assigned)));
  } catch {
    /* ignore storage errors */
  }
}

/** Return the consistent accent color for a workspace (`"local"`, `"remote:<id>"`,
 *  or bare `<workspaceId>`). */
export function workspaceColor(envOrId: string | null | undefined): string {
  const key = normalizeWorkspaceKey(envOrId);
  if (key === "local") return LOCAL_WORKSPACE_COLOR;
  loadStored();
  const existing = assigned.get(key);
  if (existing) return existing;
  const used = new Set(assigned.values());
  const start = hashString(key) % REMOTE_WORKSPACE_PALETTE.length;
  let picked: string = REMOTE_WORKSPACE_PALETTE[start];
  for (let offset = 0; offset < REMOTE_WORKSPACE_PALETTE.length; offset++) {
    const candidate = REMOTE_WORKSPACE_PALETTE[(start + offset) % REMOTE_WORKSPACE_PALETTE.length];
    if (!used.has(candidate)) {
      picked = candidate;
      break;
    }
  }
  assigned.set(key, picked);
  saveStored();
  return picked;
}

/** Test seam: clear in-memory and persisted color assignments. */
export function resetWorkspaceColorsForTest(): void {
  assigned.clear();
  loaded = false;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
