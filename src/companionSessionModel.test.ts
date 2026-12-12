// Changing the model of the companion conversation that is already open.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StructuredRunnerEvent } from "./structuredEvents";

const settings = vi.hoisted(() => ({
  companionAuthority: "confirm",
  companionSessions: {},
  companionModel: "",
}));
const setModel = vi.hoisted(() => vi.fn<(id: string) => Promise<void>>());
let current = "default";
let emit: (e: StructuredRunnerEvent) => void = () => {};

vi.mock("./ipc", () => ({ companionKill: vi.fn(async () => {}) }));
vi.mock("./companion", () => ({
  actionPolicy: () => "confirm",
  companionCli: () => ({ id: "claude", name: "Claude Code", bin: "claude" }),
  companionLaunchRoots: () => [],
  companionModelForCli: () => "",
  companionSessionId: () => "session-1",
  forgetCompanionSession: () => {},
  tierFor: () => "structured",
}));
vi.mock("./companionContext", () => ({ companionSpotlight: () => null, spotlightEnvelope: () => "" }));
vi.mock("./companionPrompt", () => ({ buildCompanionPrompt: () => "brief" }));
vi.mock("./settings", () => ({
  getSettings: () => settings,
  updateSettings: (patch: object) => Object.assign(settings, patch),
}));
vi.mock("./projects", () => ({ shellBin: (b: string) => b, shellQuote: (t: string) => t }));
vi.mock("./profiles", () => ({ brainLaunchEnv: async () => [] }));
vi.mock("./companionTransport", () => ({
  startStructured: async (_id: string, _launch: unknown, sink: { emit: typeof emit }) => {
    emit = sink.emit;
    return {
      send: async () => {},
      stop: async () => {},
      models: () => ({
        current,
        choices: [{ id: "default", label: "Default" }, { id: "sonnet", label: "Sonnet 5.5" }],
      }),
      setModel,
    };
  },
}));

import { companionState, selectCompanionModel, startCompanion, stopCompanion } from "./companionSession";

beforeEach(async () => {
  await stopCompanion();
  settings.companionModel = "";
  current = "default";
  setModel.mockReset();
  setModel.mockImplementation(async (id) => {
    current = id;
  });
});

const start = async () => {
  await startCompanion({ projects: [], installed: () => true, tools: [] });
  emit({ kind: "ready" });
};

describe("selectCompanionModel", () => {
  it("switches the open conversation and remembers the choice", async () => {
    await start();
    expect(companionState().models?.current).toBe("default");
    await selectCompanionModel("sonnet");
    expect(companionState().models?.current).toBe("sonnet");
    expect(settings.companionModel).toBe("sonnet");
    // Clearing it in Settings goes back to the agent's default.
    await selectCompanionModel("");
    expect(setModel).toHaveBeenLastCalledWith("default");
    expect(settings.companionModel).toBe("");
  });

  it("says why and remembers nothing when the agent refuses", async () => {
    await start();
    setModel.mockRejectedValueOnce(new Error("no credits"));
    await selectCompanionModel("sonnet");
    expect(companionState().error).toContain("no credits");
    expect(companionState().models?.current).toBe("default");
    expect(settings.companionModel).toBe("");
  });

  it("keeps the choice for the next launch when nothing is running", async () => {
    await selectCompanionModel("sonnet");
    expect(setModel).not.toHaveBeenCalled();
    expect(settings.companionModel).toBe("sonnet");
  });
});
