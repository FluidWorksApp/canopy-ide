import { describe, expect, it, vi } from "vitest";
import {
  publishTerminalLabels,
  subscribeTerminalLabels,
  terminalLabel,
  terminalLabelsVersion,
} from "./agentLifeRegistry";

describe("terminal label registry", () => {
  it("publishes, resolves, updates, and clears human tab titles across projects", () => {
    const listener = vi.fn();
    const unsub = subscribeTerminalLabels(listener);
    const v0 = terminalLabelsVersion();

    publishTerminalLabels("proj-a", new Map([[11, "Relay onboarding"]]));
    expect(terminalLabel(11)).toBe("Relay onboarding");
    expect(terminalLabelsVersion()).toBe(v0 + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Publishing identical labels is a no-op so subscribers do not thrash.
    publishTerminalLabels("proj-a", new Map([[11, "Relay onboarding"]]));
    expect(listener).toHaveBeenCalledTimes(1);

    // Updating the title notifies subscribers immediately.
    publishTerminalLabels("proj-a", new Map([[11, "Relay paywall fixes"]]));
    expect(terminalLabel(11)).toBe("Relay paywall fixes");
    expect(listener).toHaveBeenCalledTimes(2);

    // Clearing on project unmount removes the label.
    publishTerminalLabels("proj-a", new Map());
    expect(terminalLabel(11)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);

    unsub();
  });
});
