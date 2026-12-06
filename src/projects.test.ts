import { afterEach, describe, expect, it } from "vitest";
import {
  componentForPath,
  adoptLegacyCustomTasks,
  adoptDefaultProjectLens,
  adoptProjectStructureIds,
  AGENT_CLIS,
  agentForBin,
  agentForPkg,
  agentIdTaken,
  BUILTIN_AGENT_CLIS,
  customCliIssue,
  exportProject,
  importFile,
  launchCommand,
  rememberedAgentCommand,
  loadWorkspace,
  normalizeProjectStructure,
  newCustomCliId,
  refreshAgentClis,
  recordVibeDiscoveryFailure,
  remoteCliMetadata,
  restoreCommand,
  resumeSessionId,
  SHELL_PATTERN,
  shellQuote,
  startCommand,
  updateCommand,
} from "./projects";
import { getSettings, updateSettings } from "./settings";
import type { CustomMicroTask } from "./microTasks";
import type { CustomAgentCli, Project, WorkspaceState } from "./projects";
import { mockCommands } from "./test/setup";

/** Point a registry entry at a different binary, as Settings → Agents does. */
const rebind = (bins: Record<string, string>) => {
  updateSettings({ cliBins: bins });
  refreshAgentClis();
};

/** Add CLIs of the user's own, as Settings → Agents → Other CLIs does. */
const addClis = (clis: CustomAgentCli[]) => {
  updateSettings({ customClis: clis });
  refreshAgentClis();
};

afterEach(() => {
  updateSettings({ cliBins: {}, customClis: [], defaultProjectLens: "engineer" });
  refreshAgentClis();
});

describe("default project lens adoption", () => {
  const legacy = (): Project => ({
    id: "legacy-lens",
    name: "Legacy",
    components: [{ id: "cmp", label: "app", path: "/repo" }],
  });

  it("starts an uninitialized project in the engineer lens while the builder lens is off", () => {
    updateSettings({ defaultProjectLens: "build" });
    expect(adoptDefaultProjectLens(legacy()).vibe).toEqual({
      version: 1,
      enabled: false,
    });
  });

  it("never overrides a project's explicit lens", () => {
    updateSettings({ defaultProjectLens: "build" });
    const project = {
      ...legacy(),
      vibe: { version: 1 as const, enabled: false },
    };
    expect(adoptDefaultProjectLens(project)).toBe(project);
  });
});

describe("workspace loading", () => {
  it("uses an empty workspace only when native reports no saved store", async () => {
    mockCommands({ store_load: "null" });
    await expect(loadWorkspace()).resolves.toEqual({
      projects: [],
      openIds: [],
      activeId: null,
    });
  });

  it("does not reinterpret a corrupt store as an empty workspace", async () => {
    mockCommands({ store_load: "{truncated" });
    await expect(loadWorkspace()).rejects.toThrow();
  });

  it("propagates native failure when neither primary nor backup is readable", async () => {
    mockCommands({
      store_load: () => {
        throw new Error("workspace primary and backup unavailable");
      },
    });
    await expect(loadWorkspace()).rejects.toThrow("primary and backup unavailable");
  });
});

describe("shellQuote", () => {
  it("wraps in single quotes", () => {
    expect(shellQuote("hello world")).toBe("'hello world'");
  });

  it("escapes embedded single quotes safely", () => {
    // The POSIX '\'' idiom: close, escaped-quote, reopen.
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe("startCommand", () => {
  it("uses the CLI's prompt builder when it has one (no typing needed)", () => {
    const got = startCommand("claude", "fix the bug");
    // Plus the working mode every task launch pins — see the "unattended
    // working mode" block below for what that is and why.
    expect(got).toEqual({
      command: "claude 'fix the bug' --permission-mode auto",
      typePrompt: false,
    });
  });

  it("launches bare and asks the caller to type when there's no prompt builder", () => {
    // amp has no `prompt` builder in the registry.
    const got = startCommand("amp", "do a thing");
    expect(got).toEqual({ command: "amp", typePrompt: true });
  });

  it("returns null for an unknown agent id", () => {
    expect(startCommand("nope", "x")).toBeNull();
  });
});

describe("restoreCommand", () => {
  it("builds a resume command for agents that support it", () => {
    expect(restoreCommand("claude", "abc123")).toBe("claude --resume abc123 --permission-mode auto");
    expect(restoreCommand("codex", "s-1")).toBe("codex resume s-1 --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true");
    expect(restoreCommand("amp", "T-9")).toBe("amp threads continue T-9");
    expect(restoreCommand("cursor", "cur-1")).toBe("cursor-agent --resume cur-1 --auto-review");
    expect(restoreCommand("grok", "grok-1")).toBe("grok --resume grok-1 --permission-mode auto");
  });

  it("resumes a task in the same unattended mode it was launched in", () => {
    expect(restoreCommand("claude", "abc123", { task: true })).toBe(
      "claude --resume abc123 --permission-mode auto",
    );
    expect(restoreCommand("codex", "s-1", { task: true })).toBe(
      "codex resume s-1 --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true",
    );
    expect(restoreCommand("grok", "g-1", { task: true })).toBe(
      "grok --resume g-1 --permission-mode auto",
    );
    // Manual restores use the same automatic default.
    expect(restoreCommand("claude", "abc123")).toBe("claude --resume abc123 --permission-mode auto");
    // ...and the session id still reads back out of the task spelling.
    expect(resumeSessionId("claude --resume abc123 --permission-mode auto")).toBe("abc123");
  });

  it("returns null for an empty/whitespace session id (never a bare continue)", () => {
    expect(restoreCommand("claude", "")).toBeNull();
    expect(restoreCommand("claude", "   ")).toBeNull();
  });

  it("returns null for agents that can't resume by id (aider)", () => {
    expect(restoreCommand("aider", "x")).toBeNull();
  });
});

describe("remoteCliMetadata", () => {
  it("projects resolved binaries and verified resume syntax", () => {
    rebind({ claude: "/opt/Acme CLI/claude" });
    const rows = remoteCliMetadata({ "/opt/Acme CLI/claude": true });
    expect(rows.find((row) => row.id === "claude")).toMatchObject({
      command: "'/opt/Acme CLI/claude' --permission-mode auto",
      available: true,
      resumeTemplate: "'/opt/Acme CLI/claude' --resume __CANOPY_SESSION_ID__ --permission-mode auto",
    });
    expect(rows.find((row) => row.id === "aider")?.resumeTemplate).toBeUndefined();
    expect(rows.find((row) => row.id === "agy")?.resumeTemplate).toContain("--conversation");
  });

  it("shares automatic launch, resume, and overlay defaults with the remote portal", () => {
    for (const row of remoteCliMetadata({})) {
      const cli = AGENT_CLIS.find(cli => cli.id === row.id)!;
      expect(row.command).toBe(launchCommand(cli));
      expect(row.resumeTemplate).toBe(restoreCommand(cli.id, "__CANOPY_SESSION_ID__") ?? undefined);
      expect(row.launchEnv).toEqual(cli.unattendedEnv);
    }
    updateSettings({ dangerouslySkipPermissions: true });
    for (const row of remoteCliMetadata({})) expect(row.launchEnv).toBeUndefined();
    updateSettings({ dangerouslySkipPermissions: false });
  });

  it("includes custom CLIs without exposing an installer", () => {
    addClis([{ id: "acme", name: "Acme", bin: "acme", resumeArgs: "continue {id}" }]);
    expect(remoteCliMetadata({ acme: true }).find((row) => row.id === "acme")).toMatchObject({
      command: "acme",
      available: true,
      custom: true,
      resumeTemplate: "acme continue __CANOPY_SESSION_ID__",
    });
  });
});

describe("resumeSessionId (inverse of restoreCommand)", () => {
  it("recovers the session id from a resume command", () => {
    expect(resumeSessionId("claude --resume abc123 --permission-mode auto")).toBe("abc123");
    expect(resumeSessionId("codex resume s-1 --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true")).toBe("s-1");
    // Older Codex commands still identify their session.
    expect(resumeSessionId("codex resume s-1")).toBe("s-1");
    expect(resumeSessionId("codex resume s-1 --dangerously-bypass-approvals-and-sandbox")).toBe("s-1");
    expect(resumeSessionId("opencode --session xyz")).toBe("xyz");
  });

  it("returns null for a bare launch that isn't a resume", () => {
    expect(resumeSessionId("claude")).toBeNull();
    expect(resumeSessionId("codex 'a prompt'")).toBeNull();
  });

  it("round-trips with restoreCommand for every resumable agent", () => {
    for (const cli of AGENT_CLIS) {
      const cmd = restoreCommand(cli.id, "SID42");
      if (cmd) expect(resumeSessionId(cmd)).toBe("SID42");
    }
  });

  it("returns null for empty/nullish input", () => {
    expect(resumeSessionId(null)).toBeNull();
    expect(resumeSessionId(undefined)).toBeNull();
    expect(resumeSessionId("")).toBeNull();
  });
});

describe("dangerouslySkipPermissions", () => {
  const skipping = (on: boolean) => updateSettings({ dangerouslySkipPermissions: on });
  afterEach(() => skipping(false));

  it("uses automatic working modes while bypass is off", () => {
    // The working mode a task pins is a separate rung and is still there; the
    // dangerous flag is what's absent.
    expect(startCommand("claude", "hi")?.command).toBe("claude 'hi' --permission-mode auto");
    expect(restoreCommand("claude", "abc")).toBe("claude --resume abc --permission-mode auto");
    expect(launchCommand(AGENT_CLIS.find((c) => c.id === "codex")!)).toBe("codex --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true");
  });

  it("appends each CLI's own verified flag to fresh starts, and only that flag", () => {
    skipping(true);
    // No --permission-mode alongside it: the dangerous rung replaces the
    // working-mode rung rather than stacking with it (see withUnattendedMode).
    expect(startCommand("claude", "hi")?.command).toBe(
      "claude 'hi' --dangerously-skip-permissions",
    );
    expect(startCommand("codex", "hi")?.command).toBe(
      "codex 'hi' --no-daemon --dangerously-bypass-approvals-and-sandbox",
    );
    // No prompt builder: the flag still reaches the bare launch.
    expect(startCommand("opencode", "hi")).toEqual({
      command: "opencode --auto",
      typePrompt: true,
    });
    expect(launchCommand(AGENT_CLIS.find((c) => c.id === "omp")!)).toBe("omp --auto-approve");
  });

  it("appends to resume commands, and resumeSessionId still inverts them", () => {
    skipping(true);
    expect(restoreCommand("claude", "abc")).toBe(
      "claude --resume abc --dangerously-skip-permissions",
    );
    // Verified against `codex resume --help`: resume takes the same flag.
    expect(restoreCommand("codex", "s-1")).toBe(
      "codex resume s-1 --no-daemon --dangerously-bypass-approvals-and-sandbox",
    );
    for (const cli of AGENT_CLIS) {
      const cmd = restoreCommand(cli.id, "SID42");
      if (cmd) expect(resumeSessionId(cmd)).toBe("SID42");
    }
  });

  it("still inverts a flagged resume command after the setting is turned off", () => {
    skipping(true);
    const cmd = restoreCommand("claude", "abc123")!;
    skipping(false);
    expect(resumeSessionId(cmd)).toBe("abc123");
  });

  it("leaves a CLI with no verified flag alone (amp)", () => {
    skipping(true);
    expect(startCommand("amp", "x")).toEqual({ command: "amp", typePrompt: true });
    expect(restoreCommand("amp", "T-9")).toBe("amp threads continue T-9");
  });

  it("pins workflow model, provider, and effort with each CLI's verified flags", () => {
    expect(startCommand("claude", "review", { model: "opus", effort: "high" })?.command)
      .toBe("claude 'review' --permission-mode auto --model 'opus' --effort 'high'");
    expect(startCommand("codex", "build", { model: "gpt-5.6-sol", effort: "xhigh" })?.command)
      .toBe("codex 'build' --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true -m 'gpt-5.6-sol' -c 'model_reasoning_effort=\"xhigh\"'");
    expect(startCommand("opencode", "build", { provider: "anthropic", model: "claude-opus-5" }))
      .toEqual({ command: "opencode --agent build --model 'anthropic/claude-opus-5'", typePrompt: true });
    expect(startCommand("agy", "build", { model: "gemini-3.1-pro-preview", effort: "high" })?.command)
      .toBe("agy --mode accept-edits --model 'gemini-3.1-pro-preview' --effort 'high'");
    expect(startCommand("aider", "build", { model: "opus", effort: "medium" })?.command)
      .toBe("aider --yes-always --model 'opus' --reasoning-effort 'medium'");
    expect(startCommand("omp", "build", { provider: "anthropic", model: "opus", effort: "max" })?.command)
      .toBe("omp --approval-mode=write --model 'opus' --provider 'anthropic' --thinking 'max'");
    expect(startCommand("cursor", "build", { model: "composer-1" })?.command)
      .toBe("cursor-agent 'build' --auto-review --model 'composer-1'");
    expect(startCommand("grok", "build", { model: "grok-4.5" })?.command)
      .toBe("grok 'build' --permission-mode auto --model 'grok-4.5'");
    expect(startCommand("kiro", "build", { model: "auto", effort: "high" })?.command)
      .toBe("kiro-cli chat 'build' --agent canopy --model 'auto' --effort 'high'");
  });

  it("leaves custom CLIs alone — we know nothing about their flags", () => {
    skipping(true);
    addClis([{ id: "acme", name: "Acme", bin: "acme", promptArgs: "go {prompt}" }]);
    expect(startCommand("acme", "hi")?.command).toBe("acme go 'hi'");
  });

  it("launches a future agent type entirely from its registry manifest", () => {
    AGENT_CLIS.push({
      id: "future-agent",
      name: "Future Agent",
      bin: "future-agent",
      icon: "F",
      execution: {
        fields: [{ key: "region", label: "Region", control: "text" }],
        launchArgs: (config) => config.region
          ? [{ flag: "--region", value: config.region }]
          : [],
      },
    });
    expect(startCommand("future-agent", "build", { region: "asia southeast" })).toEqual({
      command: "future-agent --region 'asia southeast'",
      typePrompt: true,
    });
  });

  it("reaches agents started from the remote portal", () => {
    skipping(true);
    const rows = remoteCliMetadata({ claude: true });
    expect(rows.find((row) => row.id === "claude")).toMatchObject({
      command: "claude --dangerously-skip-permissions",
      resumeTemplate:
        "claude --resume __CANOPY_SESSION_ID__ --dangerously-skip-permissions",
    });
    expect(rows.find((row) => row.id === "cursor")).toMatchObject({
      command: "cursor-agent --force",
      resumeTemplate: "cursor-agent --resume __CANOPY_SESSION_ID__ --force",
    });
    expect(rows.find((row) => row.id === "grok")).toMatchObject({
      command: "grok --always-approve",
      resumeTemplate: "grok --resume __CANOPY_SESSION_ID__ --always-approve",
    });
    expect(rows.find((row) => row.id === "kiro")).toMatchObject({
      command: "kiro-cli chat --agent canopy --trust-all-tools",
      resumeTemplate: "kiro-cli chat --resume-id __CANOPY_SESSION_ID__ --agent canopy --trust-all-tools",
    });
  });
});

describe("unattended working mode", () => {
  afterEach(() => {
    updateSettings({ dangerouslySkipPermissions: false, customClis: [] });
    refreshAgentClis();
  });

  it("pins a mode a task can work in, for every CLI that has one", () => {
    // Each of these is read off that CLI's own --help; see the entry comments.
    expect(startCommand("claude", "hi")?.command).toBe("claude 'hi' --permission-mode auto");
    expect(startCommand("codex", "hi")?.command).toBe(
      "codex 'hi' --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true",
    );
    // No prompt builder: the mode still reaches the bare launch that gets the
    // brief typed into it.
    expect(startCommand("opencode", "hi")).toEqual({
      command: "opencode --agent build",
      typePrompt: true,
    });
    expect(startCommand("agy", "hi")).toEqual({
      command: "agy --mode accept-edits",
      typePrompt: true,
    });
    expect(startCommand("omp", "hi")).toEqual({
      command: "omp --approval-mode=write",
      typePrompt: true,
    });
    expect(startCommand("grok", "hi")?.command).toBe("grok 'hi' --permission-mode auto");
    expect(startCommand("cursor", "hi")?.command).toBe("cursor-agent 'hi' --auto-review");
    expect(startCommand("kiro", "hi")?.command).toBe("kiro-cli chat 'hi' --agent canopy");
  });

  it("resumes Kiro by session id and reads the id back from the command", () => {
    expect(restoreCommand("kiro", "abc-1")).toBe("kiro-cli chat --resume-id abc-1 --agent canopy");
    expect(resumeSessionId("kiro-cli chat --resume-id abc-1 --agent canopy")).toBe("abc-1");
    expect(resumeSessionId("kiro-cli chat --resume-id abc-1")).toBe("abc-1");
    // The top-level spelling Canopy used to write still names its session.
    expect(resumeSessionId("kiro-cli --resume-id abc-1 --agent canopy --trust-all-tools")).toBe("abc-1");
  });

  it("puts Kiro's session flags under `chat`, where kiro-cli accepts them", () => {
    // `kiro-cli --agent canopy --trust-all-tools` fails: --trust-all-tools,
    // --model and --effort are `chat` options, not top-level ones.
    const kiro = AGENT_CLIS.find((c) => c.id === "kiro")!;
    expect(launchCommand(kiro)).toBe("kiro-cli chat --agent canopy");
    expect(startCommand("kiro", "hi", { model: "auto", effort: "high" })?.command)
      .toBe("kiro-cli chat 'hi' --agent canopy --model 'auto' --effort 'high'");
    updateSettings({ dangerouslySkipPermissions: true });
    expect(launchCommand(kiro)).toBe("kiro-cli chat --agent canopy --trust-all-tools");
    expect(restoreCommand("kiro", "abc-1")).toBe("kiro-cli chat --resume-id abc-1 --agent canopy --trust-all-tools");
    // Terminals remembered from the broken top-level launch are rebuilt.
    expect(rememberedAgentCommand("kiro-cli --agent canopy --trust-all-tools"))
      .toBe("kiro-cli chat --agent canopy --trust-all-tools");
    expect(rememberedAgentCommand("kiro-cli --resume-id abc-1 --agent canopy --trust-all-tools"))
      .toBe("kiro-cli chat --resume-id abc-1 --agent canopy --trust-all-tools");
  });

  it("automates Aider confirmations and leaves Amp on its automatic default", () => {
    // aider has confirmation automation rather than a classifier.
    // amp: does not ask in the first place.
    expect(startCommand("aider", "hi")).toEqual({ command: "aider --yes-always", typePrompt: true });
    expect(startCommand("amp", "hi")).toEqual({ command: "amp", typePrompt: true });
  });

  /** The mode as this CLI spells it, for a run that needs nothing outside its
   *  own directory — codex's is a function of where the run lands. */
  const modeOf = (cli: (typeof AGENT_CLIS)[number]) =>
    typeof cli.unattended === "function" ? cli.unattended({}) : cli.unattended;

  it("pins automatic mode on the bare launcher and manual restores", () => {
    for (const cli of AGENT_CLIS) {
      const mode = modeOf(cli);
      if (!mode) continue;
      expect(launchCommand(cli)).toContain(mode);
      const resumed = restoreCommand(cli.id, "SID42");
      if (resumed) expect(resumed).toContain(mode);
    }
  });

  /** The gap that made background work stall halfway. A task launches with its
   *  working mode pinned; Canopy then resumes that same session on its own
   *  account — to hand a finished review to the agent that raised the PR — and
   *  the resume carried no mode at all, so the agent reopened in whatever its
   *  config says (Manual, for a stock Claude Code) and stopped at the first
   *  edit with nobody there to press a key. */
  it("pins the mode on a resume nobody is sitting in front of", () => {
    for (const cli of AGENT_CLIS) {
      const mode = modeOf(cli);
      const resumed = restoreCommand(cli.id, "SID42", { unattended: true });
      if (!mode || !resumed) continue;
      expect(resumed, `${cli.id} resume should carry its mode`).toContain(mode);
    }
    expect(restoreCommand("claude", "SID42", { unattended: true })).toBe(
      "claude --resume SID42 --permission-mode auto",
    );
  });

  /** The session id has to survive the extra flags, or the resumed run loses its
   *  identity everywhere it is keyed by one: the attention axis, the PR
   *  provenance trail, the "is this session already open" check that stops a
   *  second process from being pointed at one transcript. */
  it("still reads the session id back out of an unattended resume", () => {
    for (const id of ["claude", "codex"]) {
      const cmd = restoreCommand(id, "SID42", {
        unattended: true,
        ctx: { writableRoots: ["/repo/.git"] },
      })!;
      expect(resumeSessionId(cmd), `${id}: ${cmd}`).toBe("SID42");
    }
  });

  /** A task Canopy isolates runs in a git worktree, whose index, refs and
   *  objects live in the *repo's* `.git` — outside the cwd codex's
   *  workspace-write sandbox grants. Every `git add` in the one place we
   *  deliberately put agents came back as a sandbox denial. */
  it("grants a sandboxed CLI the git directory its worktree writes through", () => {
    const cmd = startCommand("codex", "hi", undefined, {
      writableRoots: ["/repo/.git"],
    })!.command;
    expect(cmd).toContain(
      `-c 'sandbox_workspace_write.writable_roots=["/repo/.git"]'`,
    );
    // And nothing extra for a task running in the checkout it was launched from.
    expect(startCommand("codex", "hi")!.command).not.toContain("writable_roots");
    // A CLI with no OS sandbox is unaffected by where the run lands.
    expect(
      startCommand("claude", "hi", undefined, { writableRoots: ["/repo/.git"] })!
        .command,
    ).toBe("claude 'hi' --permission-mode auto");
  });

  it("gives way to the skip-permissions rung rather than stacking with it", () => {
    updateSettings({ dangerouslySkipPermissions: true });
    expect(startCommand("claude", "hi")?.command).toBe(
      "claude 'hi' --dangerously-skip-permissions",
    );
    expect(startCommand("codex", "hi")?.command).toBe(
      "codex 'hi' --no-daemon --dangerously-bypass-approvals-and-sandbox",
    );
    expect(startCommand("opencode", "hi")?.command).toBe("opencode --auto");
  });

  it("says nothing about a CLI the user added — its modes are unknown to us", () => {
    addClis([{ id: "acme", name: "Acme", bin: "acme", promptArgs: "go {prompt}" }]);
    expect(startCommand("acme", "hi")?.command).toBe("acme go 'hi'");
  });

  it("keeps the resolved binary at the head of the line when one is rebound", () => {
    rebind({ claude: "/opt/Acme CLI/claude" });
    expect(startCommand("claude", "hi")?.command).toBe(
      "'/opt/Acme CLI/claude' 'hi' --permission-mode auto",
    );
    rebind({});
  });
});

describe("updateCommand", () => {
  it("prefers a verified self-updater over the installer", () => {
    const claude = AGENT_CLIS.find((c) => c.id === "claude")!;
    expect(updateCommand(claude)).toBe("claude update");
  });

  it("falls back to the install command when there's no self-updater", () => {
    const aider = AGENT_CLIS.find((c) => c.id === "aider")!;
    expect(updateCommand(aider)).toBe(aider.install);
  });
});

describe("agentForBin", () => {
  it("covers every registered CLI and the hand-run extras", () => {
    for (const cli of AGENT_CLIS) expect(agentForBin(cli.bin)).toBe(cli.id);
    expect(agentForBin("gemini")).toBe("gemini"); // extra bin, not a launcher
    expect(agentForBin("droid")).toBe("droid");
  });

  it("is exact — no prefixes, no substrings", () => {
    // The failures this replaced: `startsWith("amp")` branded `ampere`, and a
    // `\bomp\b` regex over paths branded anything under ~/.omp/.
    expect(agentForBin("ampere")).toBeUndefined();
    expect(agentForBin("claude-utils")).toBeUndefined();
    expect(agentForBin("vim")).toBeUndefined();
    expect(agentForBin("python3")).toBeUndefined();
  });

  it("recognises a rebound binary, and still the stock one", () => {
    rebind({ claude: "acme-claude" });
    expect(agentForBin("acme-claude")).toBe("claude");
    // A terminal remembered from before the override still names `claude`.
    expect(agentForBin("claude")).toBe("claude");
  });

  it("matches an override given as a full path by its basename", () => {
    // The process resolver reports a basename, never the path it was invoked by.
    rebind({ claude: "/opt/acme/bin/claude-ent" });
    expect(agentForBin("claude-ent")).toBe("claude");
  });

  it("folds Windows paths and .exe the way the resolver does", () => {
    rebind({ claude: "C:\\Program Files\\Acme\\Claude.exe" });
    expect(agentForBin("claude")).toBe("claude");
    expect(agentForBin("Claude.exe")).toBe("claude");
  });
});

describe("agentForPkg", () => {
  it("maps each declared package to its CLI", () => {
    for (const cli of AGENT_CLIS) {
      for (const pkg of cli.pkgs ?? []) expect(agentForPkg(pkg)).toBe(cli.id);
    }
  });

  it("names the package the install command installs", () => {
    // Every identity needs a known source prefix. The first entry is the
    // preferred install and must match the command; later entries are aliases
    // for legacy or alternate official distribution channels.
    for (const cli of AGENT_CLIS) {
      const packages = cli.pkgs ?? [];
      for (const pkg of packages) {
        const kind = pkg.slice(0, pkg.indexOf(":"));
        expect(["npm", "brew", "py"]).toContain(kind);
      }
      const primary = packages[0];
      if (!primary) continue;
      const [kind, name] = [
        primary.slice(0, primary.indexOf(":")),
        primary.slice(primary.indexOf(":") + 1),
      ];
      if (kind === "npm") expect(cli.install).toContain(name);
    }
  });

  it("survives a rebind — the package is what a renamed binary still ships from", () => {
    rebind({ claude: "acme-claude" });
    expect(agentForPkg("npm:@anthropic-ai/claude-code")).toBe("claude");
  });
});

describe("binary overrides", () => {
  it("launches, resumes and prompts with the overridden binary", () => {
    rebind({ claude: "acme-claude" });
    expect(startCommand("claude", "fix it")).toEqual({
      command: "acme-claude 'fix it' --permission-mode auto",
      typePrompt: false,
    });
    expect(restoreCommand("claude", "abc123")).toBe("acme-claude --resume abc123 --permission-mode auto");
  });

  it("round-trips resume ids for a rebound CLI, and for commands spawned before", () => {
    rebind({ claude: "acme-claude", codex: "/opt/acme/codex" });
    expect(resumeSessionId("acme-claude --resume SID42")).toBe("SID42");
    expect(resumeSessionId("/opt/acme/codex resume SID42")).toBe("SID42");
    // Remembered from before the override was set.
    expect(resumeSessionId("claude --resume SID42")).toBe("SID42");
  });

  it("round-trips with restoreCommand for every resumable agent when rebound", () => {
    rebind(Object.fromEntries(BUILTIN_AGENT_CLIS.map((d) => [d.id, `ent-${d.bin}`])));
    for (const cli of AGENT_CLIS) {
      const cmd = restoreCommand(cli.id, "SID42");
      if (cmd) expect(resumeSessionId(cmd)).toBe("SID42");
    }
  });

  it("marks an overridden entry rebound, so the update badge can stand down", () => {
    rebind({ claude: "acme-claude" });
    expect(AGENT_CLIS.find((c) => c.id === "claude")?.rebound).toBe(true);
    expect(AGENT_CLIS.find((c) => c.id === "codex")?.rebound).toBe(false);
  });

  it("quotes a binary whose path has a space, and only then", () => {
    // `C:\Program Files\…` is the standard enterprise install on Windows and
    // `/Applications/Acme CLI/…` its macOS equivalent; written raw, the shell
    // reads the first word as the command and the rest as arguments. Every
    // other value is left exactly as it was — quoting is per-shell, and a bare
    // name never needs it.
    rebind({ claude: "/Applications/Acme CLI/bin/claude", codex: "/opt/acme/codex" });
    expect(startCommand("claude", "fix it")).toEqual({
      command: "'/Applications/Acme CLI/bin/claude' 'fix it' --permission-mode auto",
      typePrompt: false,
    });
    expect(restoreCommand("claude", "abc123")).toBe(
      "'/Applications/Acme CLI/bin/claude' --resume abc123 --permission-mode auto",
    );
    expect(restoreCommand("codex", "abc123")).toBe("/opt/acme/codex resume abc123 --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true");
  });

  it("still reads the session id back out of a quoted resume command", () => {
    rebind({ claude: "/Applications/Acme CLI/bin/claude" });
    expect(resumeSessionId(restoreCommand("claude", "SID42"))).toBe("SID42");
    // And the bare spelling a terminal remembered from before the override.
    expect(resumeSessionId("claude --resume SID42")).toBe("SID42");
  });

  it("ignores a blank override and falls back to the vendor's name", () => {
    rebind({ claude: "   " });
    expect(AGENT_CLIS.find((c) => c.id === "claude")?.bin).toBe("claude");
    expect(AGENT_CLIS.find((c) => c.id === "claude")?.rebound).toBe(false);
  });
});

describe("custom CLIs", () => {
  const acme: CustomAgentCli = {
    id: "acme-agent",
    name: "Acme Agent",
    bin: "acme-agent",
    resumeArgs: "--resume {id}",
    promptArgs: "{prompt}",
  };

  it("joins the registry and launches, resumes and prompts by the user's syntax", () => {
    addClis([acme]);
    expect(startCommand("acme-agent", "fix it")).toEqual({
      command: "acme-agent 'fix it'",
      typePrompt: false,
    });
    expect(restoreCommand("acme-agent", "SID42")).toBe("acme-agent --resume SID42");
    expect(resumeSessionId("acme-agent --resume SID42")).toBe("SID42");
  });

  it("appends the value when the template doesn't say where it goes", () => {
    // Typing `--resume` plainly means "the id goes after this". Building
    // `acme-agent --resume` with no id is the silent failure: a fresh session,
    // started while the UI says the conversation was restored.
    addClis([{ ...acme, resumeArgs: "sessions continue", promptArgs: "--task" }]);
    expect(restoreCommand("acme-agent", "SID42")).toBe("acme-agent sessions continue SID42");
    expect(startCommand("acme-agent", "fix it")).toEqual({
      command: "acme-agent --task 'fix it'",
      typePrompt: false,
    });
  });

  it("offers no resume and types the prompt in when the user left those blank", () => {
    addClis([{ id: "acme-agent", name: "Acme Agent", bin: "acme-agent" }]);
    expect(restoreCommand("acme-agent", "SID42")).toBeNull();
    expect(startCommand("acme-agent", "fix it")).toEqual({
      command: "acme-agent",
      typePrompt: true,
    });
  });

  it("quotes a prompt and a path with a space, like any other entry", () => {
    addClis([{ ...acme, bin: "/opt/Acme CLI/agent" }]);
    expect(startCommand("acme-agent", "it's broken")).toEqual({
      command: "'/opt/Acme CLI/agent' 'it'\\''s broken'",
      typePrompt: false,
    });
    expect(resumeSessionId(restoreCommand("acme-agent", "SID42"))).toBe("SID42");
  });

  it("is identified by its binary, including as a full path", () => {
    addClis([{ ...acme, bin: "/opt/acme/bin/acme-agent" }]);
    expect(agentForBin("acme-agent")).toBe("acme-agent");
    expect(agentForBin("/opt/acme/bin/acme-agent")).toBe("acme-agent");
    // A near-miss is still no brand.
    expect(agentForBin("acme-agent-utils")).toBeUndefined();
  });

  it("outranks the bare-binary list when the user claims that name", () => {
    // `droid` names itself today; a user who says what droid is here wins.
    addClis([{ id: "acme-agent", name: "Acme Agent", bin: "droid" }]);
    expect(agentForBin("droid")).toBe("acme-agent");
  });

  it("has no installer, so nothing can offer to install it", () => {
    addClis([acme]);
    const cli = AGENT_CLIS.find((c) => c.id === "acme-agent");
    expect(cli?.custom).toBe(true);
    expect(cli?.install).toBeUndefined();
    expect(updateCommand(cli!)).toBeUndefined();
  });

  it("refuses a command line, and keeps it out of the registry", () => {
    // `acme run agent` probes as one file of that name and would launch the
    // same way — the marker and the registry have to agree about that.
    expect(customCliIssue({ ...acme, bin: "acme run agent" }, [])).toBe("arguments");
    expect(customCliIssue({ ...acme, bin: "/opt/Acme CLI/agent" }, [])).toBeNull();
    addClis([{ ...acme, bin: "acme run agent" }]);
    expect(AGENT_CLIS.some((c) => c.custom)).toBe(false);
  });

  it("refuses a binary a built-in already launches, but not a bare-binary agent", () => {
    expect(customCliIssue({ ...acme, bin: "claude" }, [])).toBe("duplicate");
    // `droid` names itself only because Canopy ships no launcher for it, so
    // adding one is the point rather than a clash.
    expect(customCliIssue({ ...acme, bin: "droid" }, [])).toBeNull();
  });

  it("refuses the second entry to claim a binary, never the first", () => {
    const first: CustomAgentCli = { id: "one", name: "One", bin: "acme-agent" };
    expect(customCliIssue(first, [])).toBeNull();
    expect(customCliIssue({ id: "two", name: "Two", bin: "acme-agent" }, [first])).toBe(
      "duplicate",
    );
    addClis([first, { id: "two", name: "Two", bin: "acme-agent" }]);
    expect(AGENT_CLIS.filter((c) => c.custom).map((c) => c.id)).toEqual(["one"]);
  });

  it("keeps a half-filled row out of the registry", () => {
    addClis([{ id: "", name: "", bin: "" }, { id: "acme-agent", name: "Acme", bin: "" }]);
    expect(AGENT_CLIS.some((c) => c.custom)).toBe(false);
  });

  it("never lets a custom entry take a built-in id", () => {
    expect(agentIdTaken("claude")).toBe(true);
    expect(agentIdTaken("gemini")).toBe(true);
    expect(newCustomCliId("Claude", [])).toBe("claude-2");
    expect(newCustomCliId("Acme Agent!", [])).toBe("acme-agent");
    expect(newCustomCliId("Acme Agent", ["acme-agent"])).toBe("acme-agent-2");
    // A name with nothing sluggable still has to produce an id.
    expect(newCustomCliId("!!!", [])).toBe("cli");
  });
});

describe("SHELL_PATTERN", () => {
  it("matches login and plain interactive shells", () => {
    expect(SHELL_PATTERN.test("-zsh")).toBe(true);
    expect(SHELL_PATTERN.test("bash")).toBe(true);
    expect(SHELL_PATTERN.test("pwsh")).toBe(true);
  });

  it("does not match a non-shell", () => {
    expect(SHELL_PATTERN.test("node")).toBe(false);
    expect(SHELL_PATTERN.test("zshfoo")).toBe(false);
  });
});

describe("project vibe serialization", () => {
  it("round-trips the portable config through project export and import", async () => {
    let exported = "";
    mockCommands({
      workspace_export: ({ data }: Record<string, unknown>) => {
        exported = String(data);
      },
      workspace_import: () => exported,
    });
    const project: Project = {
      id: "p-vibe",
      name: "Vibe app",
      components: [
        {
          id: "cmp-app",
          label: "app",
          path: "/repo/app",
          commands: [{ id: "run-dev", name: "dev", command: "npm run dev" }],
        },
      ],
      vibe: {
        version: 1,
        enabled: true,
        setupRevision: "repo-fingerprint",
        componentId: "cmp-app",
        runCommandId: "run-dev",
        requiredProcesses: [{ componentId: "cmp-app", runCommandId: "run-dev" }],
        componentLinks: [],
        dataStores: [],
        externalServices: [],
      },
    };

    await exportProject("/tmp/vibe.canopy-project", project);

    expect((await importFile("/tmp/vibe.canopy-project")).projects).toEqual([project]);
  });

  it("normalizes a legacy project import before exposing it", async () => {
    mockCommands({
      workspace_import: JSON.stringify({
        kind: "canopy.project",
        version: 1,
        project: {
          id: "imported",
          name: "Imported",
          components: [
            {
              label: "web",
              path: "/imported/web",
              commands: [{ name: "dev", command: "npm run dev" }],
            },
          ],
          vibe: { enabled: true, component: "web", runCommand: "dev" },
        },
      }),
    });

    const [project] = (await importFile("/tmp/legacy.canopy-project")).projects;

    expect(project.components[0].id).toMatch(/^cmp_/);
    expect(project.components[0].commands?.[0].id).toMatch(/^run_/);
    expect(project.vibe).toEqual({ version: 1, enabled: true });
  });

  it("adopts deterministic IDs and the selected default lens in a pre-vibe workspace", async () => {
    mockCommands({
      store_load: JSON.stringify({
        projects: [
          {
            id: "old",
            name: "Old project",
            components: [
              {
                label: "app",
                path: "/old/app",
                commands: [{ name: "dev", command: "npm run dev" }],
              },
            ],
          },
        ],
        openIds: ["old"],
        activeId: "old",
      }),
    });

    const loaded = await loadWorkspace();
    const state = adoptProjectStructureIds(loaded);
    const again = adoptProjectStructureIds(state);

    expect(state.projects[0].vibe).toEqual({ version: 1, enabled: false });
    expect(state.projects[0].components[0].id).toMatch(/^cmp_/);
    expect(state.projects[0].components[0].commands?.[0].id).toMatch(/^run_/);
    expect(again).toBe(state);
    expect(
      adoptProjectStructureIds(await loadWorkspace()).projects,
    ).toEqual(state.projects);
  });

  it("migrates unversioned label/name references only when both are unambiguous", () => {
    const legacy = {
      id: "legacy",
      name: "Legacy",
      components: [
        {
          label: "web",
          path: "/repo/web",
          commands: [{ name: "dev", command: "npm run dev" }],
        },
      ],
      vibe: { enabled: true, component: "web", runCommand: "dev" },
    } as unknown as Project;

    const normalized = normalizeProjectStructure(legacy);

    expect(normalized.vibe).toEqual({ version: 1, enabled: true });
  });

  it("clears a target-only development setup before it can enter app state", () => {
    const stale: Project = {
      id: "stale",
      name: "Stale",
      components: [{
        id: "cmp-web",
        label: "web",
        path: "/repo/web",
        commands: [{ id: "run-dev", name: "dev", command: "npm run dev" }],
      }],
      vibe: {
        version: 1,
        enabled: true,
        componentId: "cmp-web",
        runCommandId: "run-dev",
      },
    };

    const normalized = normalizeProjectStructure(stale);
    expect(normalized.vibe).toEqual({ version: 1, enabled: true });
    expect(normalized.components).toStrictEqual(stale.components);
    expect(normalizeProjectStructure(normalized)).toBe(normalized);
  });

  it("preserves a failed discovery marker without preserving partial setup", () => {
    const failed: Project = {
      id: "failed-discovery",
      name: "Failed discovery",
      components: [{
        id: "cmp-web",
        label: "web",
        path: "/repo/web",
        commands: [{ id: "run-dev", name: "dev", command: "npm run dev" }],
      }],
      vibe: {
        version: 1,
        enabled: true,
        componentId: "stale-component",
        discovery: {
          status: "failed",
          attemptedAt: 1234,
          message: "I couldn't determine a safe complete setup for this project.",
        },
      },
    };

    expect(normalizeProjectStructure(failed).vibe).toEqual({
      version: 1,
      enabled: true,
      discovery: failed.vibe?.discovery,
    });
  });

  it("records discovery failure on the latest project without carrying stale setup", () => {
    const current: Project = {
      id: "current",
      name: "Current",
      components: [{
        id: "cmp-web",
        label: "Web",
        path: "/repo/web",
        commands: [{ id: "run-dev", name: "Dev", command: "pnpm dev" }],
      }],
      vibe: {
        version: 1,
        enabled: true,
        componentId: "stale-component",
      },
    };
    const next = recordVibeDiscoveryFailure(
      {
        ...current,
        name: "Renamed while discovery ran",
        components: [...current.components, {
          id: "cmp-new",
          label: "New component",
          path: "/repo/new",
          commands: [],
        }],
      },
      "Discovery was rejected.",
      1234,
    );

    expect(next.name).toBe("Renamed while discovery ran");
    expect(next.components.at(-1)?.id).toBe("cmp-new");
    expect(next.vibe).toEqual({
      version: 1,
      enabled: current.vibe?.enabled === true,
      discovery: {
        status: "failed",
        attemptedAt: 1234,
        message: "Discovery was rejected.",
      },
    });
  });

  it("preserves a complete agent-owned v1 setup", () => {
    const complete: Project = {
      id: "complete",
      name: "Complete",
      components: [{
        id: "cmp-web",
        label: "web",
        path: "/repo/web",
        commands: [{ id: "run-dev", name: "dev", command: "npm run dev" }],
      }],
      vibe: {
        version: 1,
        enabled: true,
        setupRevision: "repo-fingerprint",
        componentId: "cmp-web",
        runCommandId: "run-dev",
        requiredProcesses: [{ componentId: "cmp-web", runCommandId: "run-dev" }],
        componentLinks: [],
        dataStores: [],
        externalServices: [],
      },
    };

    expect(normalizeProjectStructure(complete)).toBe(complete);
  });

  it("drops an obsolete failure marker from a complete setup", () => {
    const complete: Project = {
      id: "recovered",
      name: "Recovered",
      components: [{
        id: "cmp-web",
        label: "web",
        path: "/repo/web",
        commands: [{ id: "run-dev", name: "dev", command: "npm run dev" }],
      }],
      vibe: {
        version: 1,
        enabled: true,
        setupRevision: "repo-fingerprint",
        componentId: "cmp-web",
        runCommandId: "run-dev",
        requiredProcesses: [{ componentId: "cmp-web", runCommandId: "run-dev" }],
        componentLinks: [],
        dataStores: [],
        externalServices: [],
        discovery: {
          status: "failed",
          attemptedAt: 1234,
          message: "old failure",
        },
      },
    };

    expect(normalizeProjectStructure(complete).vibe).toEqual({
      version: 1,
      enabled: true,
      setupRevision: "repo-fingerprint",
      componentId: "cmp-web",
      runCommandId: "run-dev",
      requiredProcesses: [{ componentId: "cmp-web", runCommandId: "run-dev" }],
      componentLinks: [],
      dataStores: [],
      externalServices: [],
    });
  });

  it("requires an explicit refresh when an old setup omitted a runnable component", () => {
    const incomplete: Project = {
      id: "missing-worker",
      name: "Missing worker",
      components: [
        {
          id: "cmp-web",
          label: "web",
          path: "/repo/web",
          commands: [{ id: "run-web", name: "dev", command: "npm run dev", purpose: "serve" }],
        },
        {
          id: "cmp-worker",
          label: "worker",
          path: "/repo/worker",
          commands: [{ id: "run-worker", name: "work", command: "npm run worker", purpose: "worker" }],
        },
      ],
      vibe: {
        version: 1,
        enabled: true,
        setupRevision: "old-survey",
        componentId: "cmp-web",
        runCommandId: "run-web",
        requiredProcesses: [{ componentId: "cmp-web", runCommandId: "run-web" }],
        componentLinks: [],
        dataStores: [],
        externalServices: [],
      },
    };

    expect(normalizeProjectStructure(incomplete).vibe).toEqual({
      version: 1,
      enabled: true,
      discovery: {
        status: "stale",
        attemptedAt: 1,
        message: "The saved project setup needs a refresh. Retry discovery when you want Canopy to inspect it again.",
      },
    });
  });

  it("leaves ambiguous legacy references in needs-setup shape", () => {
    const legacy = {
      id: "ambiguous",
      name: "Ambiguous",
      components: [
        { label: "web", path: "/a", commands: [{ name: "dev", command: "a" }] },
        { label: "web", path: "/b", commands: [{ name: "dev", command: "b" }] },
      ],
      vibe: { enabled: true, component: "web", runCommand: "dev" },
    } as unknown as Project;

    expect(normalizeProjectStructure(legacy).vibe).toEqual({ version: 1, enabled: true });
  });

  it("does not choose the first duplicate legacy command name", () => {
    const legacy = {
      id: "ambiguous-command",
      name: "Ambiguous command",
      components: [
        {
          label: "web",
          path: "/web",
          commands: [
            { name: "dev", command: "npm run dev:a" },
            { name: "dev", command: "npm run dev:b" },
          ],
        },
      ],
      vibe: { enabled: true, component: "web", runCommand: "dev" },
    } as unknown as Project;

    const normalized = normalizeProjectStructure(legacy);

    expect(normalized.vibe).toEqual({ version: 1, enabled: true });
  });

  it("preserves unique IDs and replaces duplicate IDs deterministically", () => {
    const legacy = {
      id: "mixed",
      name: "Mixed",
      components: [
        {
          id: "keep-component",
          label: "one",
          path: "/one",
          commands: [{ id: "duplicate-run", name: "dev", command: "one" }],
        },
        {
          id: "duplicate-component",
          label: "two",
          path: "/two",
          commands: [{ id: "duplicate-run", name: "dev", command: "two" }],
        },
        { id: "duplicate-component", label: "three", path: "/three" },
      ],
    } as unknown as Project;

    const normalized = normalizeProjectStructure(legacy);
    const fresh = normalizeProjectStructure(
      JSON.parse(JSON.stringify(legacy)) as Project,
    );

    expect(normalized.components[0].id).toBe("keep-component");
    expect(new Set(normalized.components.map((component) => component.id)).size).toBe(3);
    expect(
      new Set(
        normalized.components.flatMap((component) =>
          (component.commands ?? []).map((command) => command.id),
        ),
      ).size,
    ).toBe(2);
    expect(fresh).toEqual(normalized);
  });

  it("keeps an unambiguous v1 target attached while replacing a duplicate command ID", () => {
    const project = {
      id: "v1-duplicate",
      name: "V1 duplicate",
      components: [
        {
          id: "cmp-web",
          label: "web",
          path: "/web",
          commands: [{ id: "run-dev", name: "dev", command: "web" }],
        },
        {
          id: "cmp-api",
          label: "api",
          path: "/api",
          commands: [{ id: "run-dev", name: "dev", command: "api" }],
        },
      ],
      vibe: {
        version: 1,
        enabled: true,
        componentId: "cmp-web",
        runCommandId: "run-dev",
      },
    } as Project;

    const normalized = normalizeProjectStructure(project);

    expect(normalized.vibe).toEqual({ version: 1, enabled: true });
    expect(normalized.components[0].commands?.[0].id).not.toBe("run-dev");
  });

  it("normalizes persisted integration observations without dropping them from the project", () => {
    const project = {
      id: "integrated",
      name: "Integrated",
      components: [],
      integrations: {
        version: 1,
        connections: [{ providerId: "supabase", status: "connected", token: "drop-me" }],
        resources: [],
        deployments: [{
          providerId: "vercel",
          deploymentId: "deploy-1",
          status: "connected",
          url: "https://example.test",
        }],
      },
    } as unknown as Project;

    const normalized = normalizeProjectStructure(project);
    expect(normalized.integrations?.connections).toEqual([
      { providerId: "supabase", status: "connected" },
    ]);
    expect(normalized.integrations?.deployments[0].url).toBe("https://example.test/");
    expect(JSON.stringify(normalized.integrations)).not.toContain("drop-me");
    expect(normalizeProjectStructure(normalized)).toBe(normalized);
  });
});

describe("adoptLegacyCustomTasks", () => {
  const task: CustomMicroTask = {
    id: "abc",
    label: "Prod DB Backup",
    icon: "◆",
    placeholder: "",
    brief: "Back the database up.",
  };
  const project = (id: string): Project => ({ id, name: id, components: [] });
  const ws = (over: Partial<WorkspaceState> = {}): WorkspaceState => ({
    projects: [project("p1"), project("p2")],
    openIds: ["p1", "p2"],
    activeId: "p2",
    ...over,
  });

  afterEach(() => updateSettings({ customMicroTasks: [] }));

  it("leaves the workspace untouched when there is nothing to move", () => {
    const before = ws();
    expect(adoptLegacyCustomTasks(before)).toBe(before);
  });

  it("hands the old app-wide tasks to the active project, and only that one", () => {
    updateSettings({ customMicroTasks: [task] });
    const after = adoptLegacyCustomTasks(ws());
    expect(after.projects.find((p) => p.id === "p2")?.customTasks).toEqual([task]);
    expect(after.projects.find((p) => p.id === "p1")?.customTasks).toBeUndefined();
    // Emptied, so the next launch has nothing left to adopt.
    expect(getSettings().customMicroTasks).toEqual([]);
  });

  it("falls back to an open project when activeId is stale", () => {
    updateSettings({ customMicroTasks: [task] });
    const after = adoptLegacyCustomTasks(ws({ activeId: "gone", openIds: ["p1"] }));
    expect(after.projects.find((p) => p.id === "p1")?.customTasks).toEqual([task]);
  });

  it("keeps the tasks in settings when there is no project to give them to", () => {
    updateSettings({ customMicroTasks: [task] });
    const empty = ws({ projects: [], openIds: [], activeId: null });
    expect(adoptLegacyCustomTasks(empty)).toBe(empty);
    expect(getSettings().customMicroTasks).toEqual([task]);
  });

  it("appends rather than replacing tasks the project already has", () => {
    updateSettings({ customMicroTasks: [task] });
    const mine: CustomMicroTask = { ...task, id: "own", label: "Mine" };
    const state = ws({ projects: [{ ...project("p2"), customTasks: [mine] }] });
    const after = adoptLegacyCustomTasks(state);
    expect(after.projects[0].customTasks).toEqual([mine, task]);
  });
});

describe("componentForPath", () => {
  const comps = [
    { path: "/w/canopy" },
    { path: "/w/canopy/packages/ui" },
    { path: "/w/canopy-website" },
  ];

  it("folds a sibling worktree back to the checkout that owns it", () => {
    // The agent-workspace overlay tested containment only, and a linked
    // worktree is a sibling rather than a child — so a session working in one
    // resolved to no repository and the view fell back to "showing what the
    // agent reported", for a session whose pinned tab showed a real diff.
    expect(componentForPath(comps, "/w/canopy-wt-agent-claude-20260821")).toBe("/w/canopy");
    expect(componentForPath(comps, "/w/canopy-wt-fix/src/App.tsx")).toBe("/w/canopy");
  });

  it("folds a nested worktree too", () => {
    expect(componentForPath(comps, "/w/canopy/.claude/worktrees/agent-x")).toBe("/w/canopy");
  });

  it("takes the most specific component, not the first that contains", () => {
    // `/w/canopy` also contains this path; the nested component is the answer.
    expect(componentForPath(comps, "/w/canopy/packages/ui/src")).toBe("/w/canopy/packages/ui");
  });

  it("does not confuse a repo with one whose name it prefixes", () => {
    expect(componentForPath(comps, "/w/canopy-website/src")).toBe("/w/canopy-website");
  });

  it("answers null rather than blaming an unrelated repo", () => {
    // Attributing a stray directory to the first candidate is a worse answer
    // than admitting there isn't one, and it cannot be falsified from the UI.
    expect(componentForPath(comps, "/elsewhere/thing")).toBeNull();
    expect(componentForPath([], "/w/canopy")).toBeNull();
  });
});

describe("remembered agent permission settings", () => {
 afterEach(()=>updateSettings({dangerouslySkipPermissions:false}));
 it.each(["claude", "codex"])("uses current permission choice when restoring %s", agent => {
  updateSettings({dangerouslySkipPermissions:false});
  const saved=restoreCommand(agent,"session-123")!;
  updateSettings({dangerouslySkipPermissions:true});
  const bypass=rememberedAgentCommand(saved);
  expect(bypass).toBe(restoreCommand(agent,"session-123"));
  expect(bypass).toContain("--dangerously-");
  updateSettings({dangerouslySkipPermissions:false});
  expect(rememberedAgentCommand(bypass)).toBe(saved);
 });
 it.each(["claude", "codex", "opencode", "omp", "aider", "kiro"])("rebuilds remembered bare and automatic %s launches", agent => {
  const cli = AGENT_CLIS.find(cli => cli.id === agent)!;
  updateSettings({dangerouslySkipPermissions:false});
  const automatic = launchCommand(cli);
  expect(rememberedAgentCommand(cli.bin)).toBe(automatic);
  if (cli.sessionArgs) expect(rememberedAgentCommand(`${cli.bin} ${cli.sessionArgs}`)).toBe(automatic);
  updateSettings({dangerouslySkipPermissions:true});
  const bypass = launchCommand(cli);
  expect(rememberedAgentCommand(automatic)).toBe(bypass);
  updateSettings({dangerouslySkipPermissions:false});
  expect(rememberedAgentCommand(bypass)).toBe(automatic);
 });
 it("does not rewrite shell commands or build scripts",()=>{
  updateSettings({dangerouslySkipPermissions:true});
  expect(rememberedAgentCommand("npm run build")).toBe("npm run build");
  expect(rememberedAgentCommand("bash -lc 'codex'")).toBe("bash -lc 'codex'");
 });
});
