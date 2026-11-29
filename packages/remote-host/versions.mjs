// Version order for canopy-host and the app, shared by the host's updater
// (host-self-update.mjs) and the desktop (src/remoteExecution/ownHostUpdate.ts).
/** -1, 0 or 1. Numeric parts only; a prerelease tag ("-stage") counts as older than its release. */
export function compareVersions(a, b) {
  const parse = v => { const [core, pre] = String(v ?? '').split('-', 2); return { parts: core.split('.').map(n => Number(n) || 0), pre: pre ?? null }; };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  return x.pre === null ? 1 : y.pre === null ? -1 : 0;
}
