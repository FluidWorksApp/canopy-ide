import { describe, expect, it } from "vitest";
import { elapsedMs, formatElapsedMs, toEpochMs } from "./elapsedTime";

describe("elapsedTime", () => {
  it("normalizes both epoch seconds and epoch milliseconds consistently", () => {
    const nowMs = 1_797_351_000_000;
    const secStart = Math.floor(nowMs / 1000) - 45;
    const msStart = nowMs - 45_000;

    expect(toEpochMs(secStart)).toBe(msStart);
    expect(toEpochMs(msStart)).toBe(msStart);
    expect(elapsedMs(secStart, nowMs)).toBe(45_000);
    expect(elapsedMs(msStart, nowMs)).toBe(45_000);
    expect(formatElapsedMs(elapsedMs(secStart, nowMs)!)).toBe("45s");
  });

  it("formats seconds, minutes, and hours cleanly and clamps negatives to 0s", () => {
    expect(formatElapsedMs(-5_000)).toBe("0s");
    expect(formatElapsedMs(0)).toBe("0s");
    expect(formatElapsedMs(42_000)).toBe("42s");
    expect(formatElapsedMs(125_000)).toBe("2m 05s");
    expect(formatElapsedMs(3_725_000)).toBe("1h 02m");
  });

  it("returns null for missing or non-finite timestamps", () => {
    expect(elapsedMs(undefined, Date.now())).toBeNull();
    expect(elapsedMs(null, Date.now())).toBeNull();
    expect(elapsedMs(Number.NaN, Date.now())).toBeNull();
  });
});
