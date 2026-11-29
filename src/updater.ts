// Self-update via the Tauri updater plugin.
//
// Sparkle-equivalent, but one mechanism for all three platforms: macOS gets a
// signed .app.tar.gz, Windows an NSIS installer, Linux an AppImage. Every
// artifact is minisign-verified against the pubkey baked into tauri.conf.json
// before a byte of it is executed, so a compromised release host still can't
// ship code to installed copies.
//
// Not automatic on its own schedule: a found update is offered, and the person
// chooses when to install. The one exception is following a newer Canopy: a
// connected machine whose host a newer app already updated means this app is
// behind it, and it installs and restarts at once (App.tsx, HOST_NEWER_EVENT;
// remoteExecution/ownHostUpdate.ts), as the person asked.
//
// Linux note: only the AppImage can self-update. .deb/.rpm installs return no
// update — their package manager owns that, and fighting it corrupts installs.
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export interface UpdateInfo {
  version: string;
  notes?: string;
  date?: string;
  releaseUrl?: string;
}

const RELEASES = "https://github.com/FluidWorksApp/canopy-ide/releases";
const RELEASE_API = "https://api.github.com/repos/FluidWorksApp/canopy-ide/releases";

export const releaseUrlFor = (version: string) => `${RELEASES}/tag/v${version.replace(/^v/, "")}`;

/** Turn a GitHub markdown body into the few scannable lines a small in-app
 * card can carry. The full prose remains one click away on GitHub. */
export function releaseHighlights(notes?: string, limit = 3): string[] {
  if (!notes) return [];
  return notes
    .split(/\r?\n/)
    .filter((line) => !/^\s*#{1,6}\s+/.test(line))
    .map((line) =>
      line
        .trim()
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+[.)]\s+/, "")
        .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
        .replace(/[*_`~]/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^full changelog:?/i.test(line))
    .slice(0, limit);
}

/** Fetch the canonical release body shown after a first install or update.
 * A missing/rate-limited response still yields a useful card and link. */
export async function releaseInfoForVersion(version: string): Promise<UpdateInfo> {
  const clean = version.replace(/^v/, "");
  const fallback: UpdateInfo = { version: clean, releaseUrl: releaseUrlFor(clean) };
  try {
    const res = await fetch(`${RELEASE_API}/tags/v${clean}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) return fallback;
    const rel = (await res.json()) as {
      body?: string;
      published_at?: string;
      html_url?: string;
    };
    return {
      version: clean,
      notes: rel.body,
      date: rel.published_at,
      releaseUrl: rel.html_url ?? fallback.releaseUrl,
    };
  } catch {
    return fallback;
  }
}

/** `auto` installs in place; `manual` can only point at the downloads page
 *  (.deb/.rpm — see the Linux note above). */
export type UpdateAvailability =
  | { kind: "auto"; info: UpdateInfo }
  | { kind: "manual"; info: UpdateInfo }
  | null;

let pending: Update | null = null;

/** Returns the available update, or null when current / unsupported install. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  const update = await check();
  if (!update) return null;
  pending = update;
  return {
    version: update.version,
    notes: update.rawJson?.notes as string | undefined,
    date: update.date,
    releaseUrl: releaseUrlFor(update.version),
  };
}

/**
 * Download, verify and install the pending update, then relaunch.
 * `onProgress` reports 0..1 — updates are ~15-20MB (no delta support), which is
 * long enough on a slow link that silence reads as a hang.
 */
export async function installUpdate(onProgress?: (fraction: number) => void): Promise<void> {
  if (!pending) throw new Error("no update pending — check first");
  let total = 0;
  let got = 0;
  await pending.downloadAndInstall((event) => {
    if (event.event === "Started") {
      total = event.data.contentLength ?? 0;
    } else if (event.event === "Progress") {
      got += event.data.chunkLength;
      if (total > 0) onProgress?.(Math.min(1, got / total));
    } else if (event.event === "Finished") {
      onProgress?.(1);
    }
  });
  // Only reached if install succeeded; a failed verify throws above.
  await relaunch();
}

function newerThan(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/**
 * Update check that also covers installs the plugin can't serve.
 *
 * The plugin reports "no update" both when we're current AND on .deb/.rpm
 * installs it refuses to touch — indistinguishable from here. So on Linux a
 * quiet plugin answer gets a second opinion from the GitHub API (api.github.com
 * sends CORS headers; the release-asset URLs don't, so this is the only feed a
 * webview fetch can read). A version we can see but not install becomes a
 * `manual` availability: notify, and point at the downloads page.
 */
export async function checkForUpdateAnyChannel(): Promise<UpdateAvailability> {
  let pluginFailed = false;
  try {
    const u = await checkForUpdate();
    if (u) return { kind: "auto", info: u };
  } catch {
    pluginFailed = true; // unsupported install type — fall through to the feed
  }
  if (!pluginFailed && !/Linux/.test(navigator.userAgent)) return null;
  try {
    const res = await fetch(
      `${RELEASE_API}/latest`,
      { headers: { Accept: "application/vnd.github+json" } },
    );
    if (!res.ok) return null;
    const rel = (await res.json()) as {
      tag_name?: string;
      published_at?: string;
      body?: string;
      html_url?: string;
    };
    const latest = rel.tag_name?.replace(/^v/, "");
    const { getVersion } = await import("@tauri-apps/api/app");
    const current = await getVersion();
    if (latest && newerThan(latest, current)) {
      return {
        kind: "manual",
        info: {
          version: latest,
          notes: rel.body,
          date: rel.published_at,
          releaseUrl: rel.html_url ?? releaseUrlFor(latest),
        },
      };
    }
  } catch {
    // offline or rate-limited — a background check just stays quiet
  }
  return null;
}
