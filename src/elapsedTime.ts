// Single source of truth for live elapsed clocks and duration formatting.
//
// Every timestamp in Canopy should be epoch milliseconds (`Date.now()`), and
// `toEpochMs` normalizes legacy epoch-second values (< 1e12) at the boundary
// so a unit mismatch can never silently freeze a timer at "0s".
import { useEffect, useState } from "react";

const EPOCH_MS_THRESHOLD = 1e12;

/** Convert an epoch timestamp (seconds or milliseconds) into milliseconds. */
export function toEpochMs(timestamp: number): number {
  return timestamp < EPOCH_MS_THRESHOLD ? timestamp * 1000 : timestamp;
}

/** Non-negative elapsed milliseconds since `startedAt` (seconds or ms), or
 *  `null` when no valid start timestamp exists. */
export function elapsedMs(
  startedAt: number | null | undefined,
  now: number,
): number | null {
  if (startedAt == null || !Number.isFinite(startedAt)) return null;
  return Math.max(0, now - toEpochMs(startedAt));
}

/** Format a millisecond span concisely: "42s", "3m 05s", "1h 12m". */
export function formatElapsedMs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Ticks once a second while `live` is true, refreshing immediately when
 *  `live` transitions from false to true so running timers never display a
 *  stale timestamp. */
export function useLiveNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [live]);
  return now;
}
