import { describe, expect, it } from "vitest";
import {
  LIVE_MODEL_LIST_CLIS,
  inferCliIdFromModel,
  inferProviderFromModel,
  parseCliModels,
  resolveSpawnTarget,
} from "./agentSpawnTarget";
import { AGENT_CLIS, startCommand } from "./projects";

const allInstalled = () => true;
const only = (...bins: string[]) => (bin: string) => bins.includes(bin);

describe("resolveSpawnTarget — CLI names and combined CLI + model strings", () => {
  it("resolves human-friendly CLI names and aliases", () => {
    expect(resolveSpawnTarget({ agent: "Antigravity" }, allInstalled).cli.id).toBe("agy");
    expect(resolveSpawnTarget({ agent: "anti-gravity" }, allInstalled).cli.id).toBe("agy");
    expect(resolveSpawnTarget({ agent: "Claude Code" }, allInstalled).cli.id).toBe("claude");
    expect(resolveSpawnTarget({ agent: "Codex CLI" }, allInstalled).cli.id).toBe("codex");
    expect(resolveSpawnTarget({ agent: "oh-my-pi" }, allInstalled).cli.id).toBe("omp");
    expect(resolveSpawnTarget({ agent: "Cursor Agent" }, allInstalled).cli.id).toBe("cursor");
    expect(resolveSpawnTarget({ agent: "open code" }, allInstalled).cli.id).toBe("opencode");
    expect(resolveSpawnTarget({ agent: "kiro-cli" }, allInstalled).cli.id).toBe("kiro");
    expect(resolveSpawnTarget({ agent: "Grok Build" }, allInstalled).cli.id).toBe("grok");
  });

  it("splits combined CLI + model phrases like 'anti-gravity neon' and 'claude sonnet 5.5'", () => {
    const agy = resolveSpawnTarget({ agent: "anti-gravity neon" }, allInstalled);
    expect(agy.cli.id).toBe("agy");
    expect(agy.options).toEqual({ model: "gemini-4-neon" });

    const agyHigh = resolveSpawnTarget(
      { agent: "Antigravity Gemini 4 Neon (High)" },
      allInstalled,
    );
    expect(agyHigh.cli.id).toBe("agy");
    expect(agyHigh.options).toEqual({ model: "gemini-4-neon-high" });

    const agyHydrogen = resolveSpawnTarget(
      { agent: "antigravity hydrogen xhigh" },
      allInstalled,
    );
    expect(agyHydrogen.cli.id).toBe("agy");
    expect(agyHydrogen.options).toEqual({ model: "gemini-4-hydrogen", effort: "xhigh" });

    const claude = resolveSpawnTarget({ agent: "claude sonnet 5.5" }, allInstalled);
    expect(claude.cli.id).toBe("claude");
    expect(claude.options).toEqual({ model: "claude-sonnet-5-5" });

    const claudeAlias = resolveSpawnTarget({ agent: "Claude Code sonnet" }, allInstalled);
    expect(claudeAlias.cli.id).toBe("claude");
    expect(claudeAlias.options).toEqual({ model: "sonnet" });

    const claude1m = resolveSpawnTarget({ agent: "claude sonnet[1m]" }, allInstalled);
    expect(claude1m.options).toEqual({ model: "sonnet[1m]" });

    const codex = resolveSpawnTarget({ agent: "codex sol high" }, allInstalled);
    expect(codex.cli.id).toBe("codex");
    expect(codex.options).toEqual({ model: "gpt-5.6-sol", effort: "high" });
  });

  it("handles separate agent, model, effort, and provider arguments", () => {
    const claude = resolveSpawnTarget(
      { agent: "claude", model: "sonnet 5.5", effort: "high" },
      allInstalled,
    );
    expect(claude.cli.id).toBe("claude");
    expect(claude.options).toEqual({ model: "claude-sonnet-5-5", effort: "high" });

    const opencode = resolveSpawnTarget(
      { agent: "opencode", provider: "anthropic", model: "claude-sonnet-5-5" },
      allInstalled,
    );
    expect(opencode.cli.id).toBe("opencode");
    expect(opencode.options).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    // OpenCode strictly requires `provider/model`: infer provider when omitted.
    const opencodeInferred = resolveSpawnTarget(
      { agent: "opencode", model: "sonnet 5.5" },
      allInstalled,
    );
    expect(opencodeInferred.options).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    expect(
      startCommand(opencodeInferred.cli.id, "build", opencodeInferred.options)?.command,
    ).toBe("opencode --agent build --model 'anthropic/claude-sonnet-5-5'");

    const explicitModelWins = resolveSpawnTarget(
      { agent: "claude sonnet", model: "opus" },
      allInstalled,
    );
    expect(explicitModelWins.options).toEqual({ model: "opus" });
  });

  it("infers the matching CLI and provider when only a model is specified", () => {
    expect(inferProviderFromModel("sonnet 5.5")).toBe("anthropic");
    expect(inferProviderFromModel("gpt-5.6-sol")).toBe("openai");
    expect(inferProviderFromModel("gemini-4-neon")).toBe("google");
    expect(inferProviderFromModel("hydrogen")).toBe("google");
    expect(inferProviderFromModel("grok 4.7")).toBe("xai");

    expect(inferCliIdFromModel("sonnet 5.5")).toBe("claude");
    expect(inferCliIdFromModel("gpt-5.6-sol")).toBe("codex");
    expect(inferCliIdFromModel("gemini-4-neon")).toBe("agy");
    expect(inferCliIdFromModel("grok 4.7")).toBe("grok");

    const byModel = resolveSpawnTarget(
      { model: "sonnet 5.5" },
      only("claude", "codex", "agy"),
    );
    expect(byModel.cli.id).toBe("claude");
    expect(byModel.options).toEqual({ model: "claude-sonnet-5-5" });

    const byAgentModel = resolveSpawnTarget(
      { agent: "sonnet 5.5" },
      only("claude", "codex", "agy"),
    );
    expect(byAgentModel.cli.id).toBe("claude");
    expect(byAgentModel.options).toEqual({ model: "claude-sonnet-5-5" });
  });

  it("matches live CLI model catalogues across dotted/hyphenated versions and providers", () => {
    expect([...LIVE_MODEL_LIST_CLIS].sort()).toEqual([
      "agy",
      "cursor",
      "grok",
      "kiro",
      "omp",
      "opencode",
    ]);

    const agyStdout = `
Available models:
  gemini-4-neon-high     Gemini 4 Neon (High)
  gemini-4-neon-medium   Gemini 4 Neon (Medium)
  gemini-4-neon-xhigh    Gemini 4 Neon (XHigh)
  gemini-4-hydrogen      Gemini 4 Hydrogen
  gemini-3.6-flash       Gemini 3.6 Flash
`;
    const agyModels = parseCliModels(agyStdout);
    expect(agyModels.map((m) => m.id)).toEqual([
      "gemini-4-neon-high",
      "gemini-4-neon-medium",
      "gemini-4-neon-xhigh",
      "gemini-4-hydrogen",
      "gemini-3.6-flash",
    ]);

    const matchedHigh = resolveSpawnTarget(
      { agent: "antigravity", model: "neon high" },
      allInstalled,
      { liveModels: agyModels },
    );
    expect(matchedHigh.cli.id).toBe("agy");
    expect(matchedHigh.options).toEqual({ model: "gemini-4-neon-high" });

    // Base model id without baked-in effort keeps `--effort`.
    const matchedHydrogen = resolveSpawnTarget(
      { agent: "antigravity", model: "hydrogen", effort: "xhigh" },
      allInstalled,
      { liveModels: agyModels },
    );
    expect(matchedHydrogen.options).toEqual({
      model: "gemini-4-hydrogen",
      effort: "xhigh",
    });

    // OpenCode live catalogue: dotted `"sonnet 5.5"` matches hyphenated `"anthropic/claude-sonnet-5-5"`.
    const opencodeModels = parseCliModels(`
anthropic/claude-sonnet-5-5
anthropic/claude-opus-5-5
openai/gpt-5.6-sol
google/gemini-3.6-flash
`);
    const ocMatch = resolveSpawnTarget(
      { agent: "opencode", model: "sonnet 5.5" },
      allInstalled,
      { liveModels: opencodeModels },
    );
    expect(ocMatch.options).toEqual({ model: "anthropic/claude-sonnet-5-5" });
    expect(startCommand(ocMatch.cli.id, "build", ocMatch.options)?.command).toBe(
      "opencode --agent build --model 'anthropic/claude-sonnet-5-5'",
    );
  });

  it("parses JSON output from omp models --json and propagates provider", () => {
    const json = JSON.stringify({
      models: [
        { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        { provider: "openai", id: "gpt-5.6-sol" },
      ],
    });
    const parsed = parseCliModels(json);
    expect(parsed).toEqual([
      { provider: "anthropic", id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { provider: "openai", id: "gpt-5.6-sol", label: undefined },
    ]);

    const ompMatch = resolveSpawnTarget(
      { agent: "oh-my-pi", model: "sonnet 5.5", effort: "high" },
      allInstalled,
      { liveModels: parsed },
    );
    expect(ompMatch.options).toEqual({
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      effort: "high",
    });
    expect(startCommand(ompMatch.cli.id, "build", ompMatch.options)?.command).toBe(
      "omp --approval-mode=write --model 'claude-sonnet-5-5' --provider 'anthropic' --thinking 'high'",
    );
  });

  it("fails clearly for unknown agents or uninstalled CLIs", () => {
    expect(() =>
      resolveSpawnTarget({ agent: "not-a-real-cli" }, only("claude", "agy")),
    ).toThrow(/Unknown agent "not-a-real-cli".*Available CLIs:.*claude.*agy/);

    expect(() =>
      resolveSpawnTarget({ agent: "antigravity" }, only("claude")),
    ).toThrow(/Agent CLI "Antigravity" \(agy\) is not installed.*Installed CLIs:.*claude/);
  });

  it("produces verified CLI launch commands via startCommand", () => {
    const claudeTarget = resolveSpawnTarget(
      { agent: "claude sonnet 5.5", effort: "high" },
      allInstalled,
    );
    expect(startCommand(claudeTarget.cli.id, "fix bug", claudeTarget.options)?.command).toBe(
      "claude 'fix bug' --permission-mode auto --model 'claude-sonnet-5-5' --effort 'high'",
    );

    // When `gemini-4-neon-high` already encodes `-high`, `--effort high` is not duplicated.
    const agyTarget = resolveSpawnTarget(
      { agent: "antigravity neon", effort: "high" },
      allInstalled,
    );
    expect(startCommand(agyTarget.cli.id, "fix bug", agyTarget.options)?.command).toBe(
      "agy --mode accept-edits --model 'gemini-4-neon-high'",
    );

    const codexTarget = resolveSpawnTarget(
      { agent: "codex sol high" },
      allInstalled,
    );
    expect(startCommand(codexTarget.cli.id, "fix bug", codexTarget.options)?.command).toBe(
      "codex 'fix bug' --no-daemon --approve-for-me -c sandbox_workspace_write.network_access=true -m 'gpt-5.6-sol' -c 'model_reasoning_effort=\"high\"'",
    );

    const grokTarget = resolveSpawnTarget(
      { agent: "grok 4.7" },
      allInstalled,
    );
    expect(startCommand(grokTarget.cli.id, "fix bug", grokTarget.options)?.command).toBe(
      "grok 'fix bug' --permission-mode auto --model 'grok-4.7'",
    );

    const geminiTarget = resolveSpawnTarget(
      { agent: "gemini 3.6 flash" },
      allInstalled,
    );
    expect(startCommand(geminiTarget.cli.id, "fix bug", geminiTarget.options)?.command).toBe(
      "agy --mode accept-edits --model 'gemini-3.6-flash'",
    );

    // Custom CLIs in AGENT_CLIS are matched by display name too.
    const custom = {
      id: "acme",
      name: "Acme Coder",
      bin: "acme-coder",
      icon: "A",
    };
    const customHit = resolveSpawnTarget({ agent: "Acme Coder" }, allInstalled, {
      clis: [...AGENT_CLIS, custom],
    });
    expect(customHit.cli.id).toBe("acme");
  });
});
