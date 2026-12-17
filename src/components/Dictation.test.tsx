// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getSettings, updateSettings } from "../settings";
import { Dictation } from "./Dictation";

const seams = vi.hoisted(() => ({
  cancel: vi.fn(async () => {}),
  stop: vi.fn(async () => ""),
  start: vi.fn<() => Promise<string>>(),
}));

vi.mock("../ipc", () => ({
  dictationSupported: () => Promise.resolve(true),
  dictationStart: () => seams.start(),
  dictationStop: seams.stop,
  dictationCancel: seams.cancel,
  onDictationProgress: () => Promise.resolve(() => {}),
  onDictationLevel: () => Promise.resolve(() => {}),
  onDictationPartial: () => Promise.resolve(() => {}),
}));

vi.mock("../insertText", () => ({ insertTextAtCursor: vi.fn() }));
import { insertTextAtCursor } from "../insertText";

describe("Dictation", () => {
  afterEach(cleanup);
  const press = () => fireEvent.keyDown(window, { key: "d", code: "KeyD" });
  const enable = (dictationEnabled: boolean) => act(() => { updateSettings({ dictationEnabled }); });
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    seams.start.mockReset();
    updateSettings({
      dictationTriggerMode: "combo",
      dictationHotkey: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        code: "KeyD",
      },
    });
  });

  it("leaves shortcuts alone while off and restores the saved binding when enabled", async () => {
    enable(false);
    render(<Dictation notify={vi.fn()} />);
    expect(press()).toBe(true);
    expect(seams.start).not.toHaveBeenCalled();
    expect(getSettings().dictationEnabled).toBe(false);
    enable(true);
    seams.start.mockRejectedValueOnce(new Error("test"));
    await act(async () => { press(); });
    expect(seams.start).toHaveBeenCalledTimes(1);
  });

  it("cancels an active recording without transcribing", async () => {
    seams.start.mockResolvedValue("recording");
    render(<Dictation notify={vi.fn()} />);
    await act(async () => { press(); });
    expect(screen.getByRole("status")).toBeTruthy();
    enable(false);
    expect(seams.cancel).toHaveBeenCalledTimes(1);
    expect(seams.stop).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("cancels a cold start and ignores its late response", async () => {
    let finish!: (value: string) => void;
    seams.start.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<Dictation notify={vi.fn()} />);
    press();
    enable(false);
    expect(seams.cancel).toHaveBeenCalledTimes(1);
    await act(async () => { finish("recording"); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("drops an outstanding transcript even after switching back on", async () => {
    let finish!: (value: string) => void;
    seams.start.mockResolvedValue("recording");
    seams.stop.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<Dictation notify={vi.fn()} />);
    await act(async () => { press(); });
    press();
    expect(seams.stop).toHaveBeenCalledTimes(1);
    enable(false);
    enable(true);
    await act(async () => { finish("discard me"); });
    expect(insertTextAtCursor).not.toHaveBeenCalled();
    expect(localStorage.getItem("canopy.dictationHistory")).toBeNull();
  });

  it("notifies in plain language and lets the user retry", async () => {
    const message =
      "Dictation can't load its speech model — the speech runtime wasn't found. Restart Canopy and try again.";
    seams.start.mockRejectedValue(new Error(message));
    const notify = vi.fn();
    render(<Dictation notify={notify} />);

    fireEvent.keyDown(window, { key: "d", code: "KeyD" });

    await waitFor(() => expect(seams.start).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("status")).toHaveTextContent(message);
    expect(notify).toHaveBeenCalledWith(`Error: ${message}`, "error", {
      dedupe: "dictation:engine-load",
    });

    fireEvent.keyDown(window, { key: "d", code: "KeyD" });
    await waitFor(() => expect(seams.start).toHaveBeenCalledTimes(2));
  });
});
