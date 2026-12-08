// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { openOnThisMac, takeOpenOnThisMac } from "./openOnThisMac";

afterEach(() => sessionStorage.clear());

it("switches the window to this Mac and hands the project across the reload, once", async () => {
  const switchToMac = vi.fn(async () => {});
  await openOnThisMac("p-coraa", switchToMac);
  expect(switchToMac).toHaveBeenCalledOnce();
  expect(takeOpenOnThisMac()).toBe("p-coraa");
  expect(takeOpenOnThisMac()).toBeNull();
});

it("still switches when storage is blocked", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  const switchToMac = vi.fn(async () => {});
  await openOnThisMac("p", switchToMac);
  expect(switchToMac).toHaveBeenCalledOnce();
  vi.restoreAllMocks();
});
