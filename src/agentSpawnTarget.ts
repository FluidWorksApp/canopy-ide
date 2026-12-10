// Resolves a human- or agent-supplied delegation target (CLI name, alias,
// combined "CLI + model" phrase, model name, effort, provider) into a verified
// Canopy AgentCli and AgentLaunchOptions.
//
// Pure logic — live CLI model catalogues are passed in optionally so callers
// can match account-specific models (such as `agy models`, `opencode models`,
// `omp models --json`, `cursor-agent --list-models`, `kiro-cli chat --list-models`,
// or `grok models`) while unit tests stay deterministic and offline.

import { SEEDS, type ModelFamily } from "./modelCatalog";
import { pickLaunchCli } from "./agentSeed";
import { AGENT_CLIS, binName, type AgentCli, type AgentLaunchOptions } from "./projects";

export interface SpawnTargetRequest {
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly provider?: string;
}

export interface LiveModelEntry {
  readonly id: string;
  readonly label?: string;
  readonly provider?: string;
}

export interface ResolvedSpawnTarget {
  readonly cli: AgentCli;
  readonly options?: AgentLaunchOptions;
}

/** Human-friendly names and common spellings for built-in CLIs. Custom CLIs
 *  are matched automatically via their id, display name, binary name, and
 *  configured aliases. */
const BUILTIN_CLI_SYNONYMS: Record<string, readonly string[]> = {
  claude: ["claude", "claude code", "claude-code", "claudecode", "anthropic"],
  codex: ["codex", "codex cli", "codex-cli", "openai codex", "openai"],
  agy: [
    "agy",
    "antigravity",
    "anti-gravity",
    "anti gravity",
    "antigravity cli",
    "antigravity-cli",
    "google antigravity",
    "gemini",
  ],
  opencode: ["opencode", "open code", "open-code"],
  omp: ["omp", "oh-my-pi", "oh my pi", "ohmypi"],
  cursor: ["cursor", "cursor agent", "cursor-agent", "cursoragent"],
  grok: ["grok", "grok build", "grok-build"],
  kiro: ["kiro", "kiro cli", "kiro-cli"],
  aider: ["aider"],
  amp: ["amp", "ampcode"],
};

/** CLIs whose own non-PTY model-list command is allowlisted in Rust (`MODEL_DONORS`). */
export const LIVE_MODEL_LIST_CLIS = new Set([
  "agy",
  "opencode",
  "omp",
  "cursor",
  "kiro",
  "grok",
]);

/** Verified shorthand aliases accepted directly by `claude --model`. */
const CLAUDE_MODEL_ALIASES = new Set([
  "default",
  "fable",
  "opus",
  "sonnet",
  "haiku",
  "best",
  "opusplan",
  "sonnet[1m]",
  "opus[1m]",
]);

const normalizeSpace = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[_/]+/g, " ")
    .replace(/\s+/g, " ");

const compactKey = (text: string): string =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Split on all non-alphanumeric separators (including `.` and `-`) so dotted
 *  versions like `"sonnet 5.5"` match hyphenated ids like `"claude-sonnet-5-5"`. */
const tokenize = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

function namesForCli(cli: AgentCli): string[] {
  const names = new Set<string>([
    cli.id,
    cli.name,
    binName(cli.bin),
    ...(cli.aliases ?? []),
    ...(BUILTIN_CLI_SYNONYMS[cli.id] ?? []),
  ]);
  return [...names]
    .map((n) => n.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
}

/** Match an exact CLI name/alias, or a leading CLI prefix followed by a model
 *  phrase (e.g. `"antigravity neon"`, `"claude sonnet 5.5"`, `"codex gpt-5.6-sol"`). */
function matchCliFromAgentString(
  raw: string,
  clis: readonly AgentCli[],
): { cli: AgentCli; remainder: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const compact = compactKey(trimmed);

  // 1. Exact match (id, alias, display name, binary, or compact spelling).
  for (const cli of clis) {
    for (const candidate of namesForCli(cli)) {
      if (lower === candidate.toLowerCase() || compact === compactKey(candidate)) {
        return { cli, remainder: "" };
      }
    }
  }

  // 2. Longest CLI prefix followed by a separator (space, `:`, `/`, `-`, `,`).
  const pairs: Array<{ cli: AgentCli; pattern: string }> = [];
  for (const cli of clis) {
    for (const candidate of namesForCli(cli)) {
      pairs.push({ cli, pattern: candidate.toLowerCase() });
    }
  }
  pairs.sort((a, b) => b.pattern.length - a.pattern.length);

  for (const { cli, pattern } of pairs) {
    if (!lower.startsWith(pattern)) continue;
    const rest = trimmed.slice(pattern.length);
    if (!rest) return { cli, remainder: "" };
    if (/^[\s:/,-]+/.test(rest)) {
      return { cli, remainder: rest.replace(/^[\s:/,-]+/, "").trim() };
    }
  }
  return null;
}

/** Infer the canonical model vendor/provider from a model phrase. */
export function inferProviderFromModel(raw: string): string | null {
  const s = normalizeSpace(raw);
  if (!s) return null;
  if (/^(?:claude\b|sonnet\b|opus\b|haiku\b|fable\b)/.test(s)) return "anthropic";
  if (/^(?:gpt\b|o[134](?:\b|-)|codex\b|sol\b|terra\b|luna\b)/.test(s)) return "openai";
  if (/^(?:gemini\b|neon\b|hydrogen\b|argon\b)/.test(s)) return "google";
  if (/^grok\b/.test(s)) return "xai";
  return null;
}

/** Infer a CLI id from an unmistakable model name when the caller omitted `agent`
 *  or passed a bare model name like `"sonnet 5.5"`, `"gpt-5.6-sol"`, or `"neon"`. */
export function inferCliIdFromModel(raw: string): string | null {
  const provider = inferProviderFromModel(raw);
  if (provider === "anthropic") return "claude";
  if (provider === "openai") return "codex";
  if (provider === "google") return "agy";
  if (provider === "xai") return "grok";
  return null;
}

/** Parse stdout from `agy models`, `opencode models`, `omp models --json`,
 *  `cursor-agent --list-models`, `kiro-cli chat --list-models`, or `grok models`. */
export function parseCliModels(stdout: string): LiveModelEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  // JSON format (`omp models --json` or a JSON array of model entries).
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { models?: unknown })?.models)
          ? (parsed as { models: unknown[] }).models
          : [];
      const out: LiveModelEntry[] = [];
      for (const item of list) {
        if (typeof item === "string" && item.trim()) {
          out.push({ id: item.trim() });
        } else if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          const id =
            typeof rec.id === "string"
              ? rec.id.trim()
              : typeof rec.model === "string"
                ? rec.model.trim()
                : "";
          if (!id) continue;
          const label =
            typeof rec.label === "string"
              ? rec.label.trim()
              : typeof rec.name === "string"
                ? rec.name.trim()
                : undefined;
          const provider = typeof rec.provider === "string" ? rec.provider.trim() : undefined;
          out.push({ id, label, provider });
        }
      }
      if (out.length > 0) return out;
    } catch {
      // Fall through to line-based parsing.
    }
  }

  // Strip ANSI escape codes before parsing line-oriented CLI tables.
  // eslint-disable-next-line no-control-regex
  const plain = stdout.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
  const out: LiveModelEntry[] = [];
  const seen = new Set<string>();
  for (const rawLine of plain.split("\n")) {
    const line = rawLine.trim();
    if (
      !line ||
      /^(?:available\s+)?models:?$/i.test(line) ||
      /^warning:/i.test(line) ||
      /^[-─=]+$/.test(line)
    ) {
      continue;
    }
    // Strip leading bullets (`- `, `* `, `• `, `> `, `✓ `) or numbered list markers.
    const cleaned = line.replace(/^(?:[-*•>✓✔]+|\d+[.)])\s+/, "").trim();
    if (!cleaned) continue;
    // Split id from an optional display label/description separated by whitespace or `—`/`-`.
    const m = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:\s+(?:[—-]\s+)?(.+))?$/.exec(cleaned);
    if (!m) continue;
    const id = m[1];
    // Skip column headers like "ID   NAME".
    if (/^(?:id|model|name|provider|status|default|tier|context)$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = m[2]?.trim().replace(/^\((.+)\)$/, "$1");
    const slash = id.indexOf("/");
    const provider = slash > 0 ? id.slice(0, slash) : undefined;
    out.push({ id, ...(label ? { label } : {}), ...(provider ? { provider } : {}) });
  }
  return out;
}

function allowedEfforts(cli: AgentCli): string[] {
  const field = cli.execution?.fields.find((f) => f.key === "effort");
  return field?.choices?.map((c) => c.value.toLowerCase()) ?? [];
}

function extractEffort(
  rawModel: string,
  explicitEffort: string | undefined,
  cli: AgentCli,
): { modelText: string; effort?: string } {
  const efforts = allowedEfforts(cli);
  const explicit = explicitEffort?.trim().toLowerCase();
  if (explicit) {
    return { modelText: rawModel.trim(), effort: explicit };
  }
  if (efforts.length === 0) return { modelText: rawModel.trim() };

  const text = rawModel.trim();
  // Parenthetical effort: "Gemini 4 Neon (High)" -> model "Gemini 4 Neon", effort "high".
  const paren = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(text);
  if (paren) {
    const candidate = paren[2].trim().toLowerCase();
    if (efforts.includes(candidate) && paren[1].trim()) {
      return { modelText: paren[1].trim(), effort: candidate };
    }
  }
  // Trailing space-separated effort word: "sonnet 5.5 high" -> model "sonnet 5.5", effort "high".
  // Intentionally does NOT split hyphenated ids like "gemini-4-neon-high".
  const trailing = /^(.+?)\s+([a-zA-Z]+)$/.exec(text);
  if (trailing) {
    const candidate = trailing[2].toLowerCase();
    if (efforts.includes(candidate)) {
      return { modelText: trailing[1].trim(), effort: candidate };
    }
  }
  return { modelText: text };
}

function matchLiveModel(
  query: string,
  effort: string | undefined,
  provider: string | undefined,
  liveModels: readonly LiveModelEntry[],
): LiveModelEntry | null {
  if (liveModels.length === 0 || !query.trim()) return null;
  const prov = provider?.trim().toLowerCase();
  const scoped = prov
    ? liveModels.filter(
        (e) =>
          e.provider?.toLowerCase() === prov ||
          e.id.toLowerCase().startsWith(`${prov}/`),
      )
    : liveModels;
  const pool = scoped.length > 0 ? scoped : liveModels;

  const qLower = query.trim().toLowerCase();
  const qCompact = compactKey(query);

  // 1. Exact id or label match (also matching bare id after `provider/`).
  for (const entry of pool) {
    const bareId = entry.id.includes("/")
      ? entry.id.slice(entry.id.indexOf("/") + 1)
      : entry.id;
    if (
      entry.id.toLowerCase() === qLower ||
      bareId.toLowerCase() === qLower ||
      (entry.label && entry.label.toLowerCase() === qLower)
    ) {
      return entry;
    }
  }

  // 2. Exact match including effort suffix (e.g. "gemini 4 neon" + effort "high" -> "gemini-4-neon-high").
  if (effort) {
    const withEffortCompact = compactKey(`${query} ${effort}`);
    for (const entry of pool) {
      const bareId = entry.id.includes("/")
        ? entry.id.slice(entry.id.indexOf("/") + 1)
        : entry.id;
      if (
        compactKey(entry.id) === withEffortCompact ||
        compactKey(bareId) === withEffortCompact ||
        (entry.label && compactKey(entry.label) === withEffortCompact)
      ) {
        return entry;
      }
    }
  }

  // 3. Compact normalized match on id, bare id, or label.
  for (const entry of pool) {
    const bareId = entry.id.includes("/")
      ? entry.id.slice(entry.id.indexOf("/") + 1)
      : entry.id;
    if (
      compactKey(entry.id) === qCompact ||
      compactKey(bareId) === qCompact ||
      (entry.label && compactKey(entry.label) === qCompact)
    ) {
      return entry;
    }
  }

  // 4. Token-subset fuzzy match (every query token appears in id or label).
  // Dots are split just like hyphens so `"sonnet 5.5"` matches `"anthropic/claude-sonnet-5-5"`.
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return null;
  let best: { entry: LiveModelEntry; score: number } | null = null;
  for (const entry of pool) {
    const haystack = `${entry.id} ${entry.label ?? ""}`.toLowerCase();
    const hayTokens = tokenize(haystack);
    const allMatch = queryTokens.every(
      (tok) => hayTokens.includes(tok) || haystack.includes(tok),
    );
    if (!allMatch) continue;
    let score = queryTokens.length * 10;
    if (effort && (hayTokens.includes(effort) || haystack.includes(`-${effort}`))) {
      score += 5;
    }
    // Prefer undated ids over dated snapshots when scores tie.
    if (/-\d{4}-?\d{2}-?\d{2}$/.test(entry.id)) score -= 2;
    score -= entry.id.length * 0.01;
    if (!best || score > best.score) best = { entry, score };
  }
  return best?.entry ?? null;
}

function modelFamiliesForCli(cli: AgentCli): readonly ModelFamily[] {
  const field = cli.execution?.fields.find((f) => f.key === "model");
  if (field?.modelFamilies?.length) return field.modelFamilies;
  if (cli.capabilities?.routingModelFamily) return [cli.capabilities.routingModelFamily];
  return [];
}

/** Normalize a friendly vendor model name into its standard API id format. */
function normalizeVendorModelId(trimmed: string, effort?: string): string {
  const lower = normalizeSpace(trimmed);
  // Anthropic versioned models: "sonnet 5.5" / "claude sonnet 5.5" -> "claude-sonnet-5-5".
  const anthropic = /^(?:claude[\s-]+)?(fable|opus|sonnet|haiku)[\s-]+(\d+)(?:[.\s-](\d+))?$/i.exec(
    trimmed,
  );
  if (anthropic) {
    const tier = anthropic[1].toLowerCase();
    const major = anthropic[2];
    const minor = anthropic[3];
    return minor ? `claude-${tier}-${major}-${minor}` : `claude-${tier}-${major}`;
  }
  // OpenAI GPT 5.6 tiers & GPT versioned models: "sol" -> "gpt-5.6-sol", "gpt 5.5" -> "gpt-5.5".
  if (lower === "sol" || lower === "gpt 5.6 sol" || lower === "gpt-5.6 sol") return "gpt-5.6-sol";
  if (lower === "terra" || lower === "gpt 5.6 terra" || lower === "gpt-5.6 terra") {
    return "gpt-5.6-terra";
  }
  if (lower === "luna" || lower === "gpt 5.6 luna" || lower === "gpt-5.6 luna") {
    return "gpt-5.6-luna";
  }
  const gpt = /^gpt[\s-]+(\d+(?:\.\d+)?)(?:[\s-]+([a-z0-9-]+))?$/i.exec(trimmed);
  if (gpt) {
    return gpt[2] ? `gpt-${gpt[1]}-${gpt[2].toLowerCase()}` : `gpt-${gpt[1]}`;
  }
  // Google Gemini 4 codenames (Antigravity) & Gemini models.
  const g4 = /^(?:gemini[\s-]+4[\s-]+)?(neon|hydrogen|argon)$/i.exec(trimmed);
  if (g4) {
    const base = `gemini-4-${g4[1].toLowerCase()}`;
    return g4[1].toLowerCase() === "neon" && effort ? `${base}-${effort}` : base;
  }
  if (/^gemini[\s-]+/i.test(trimmed)) {
    return trimmed.toLowerCase().replace(/\s+/g, "-");
  }
  // xAI Grok models: "grok 4.7" -> "grok-4.7".
  const grok = /^grok[\s-]+(\d+(?:\.\d+)?(?:[\s-]+[a-z0-9-]+)?)$/i.exec(trimmed);
  if (grok) {
    return `grok-${grok[1].toLowerCase().replace(/\s+/g, "-")}`;
  }
  return trimmed;
}

/** Normalize a human-friendly model name into the verified id (and optional
 *  inferred provider) for `cli`. */
export function resolveModelForCli(
  cli: AgentCli,
  rawModel: string,
  effort: string | undefined,
  liveModels: readonly LiveModelEntry[] = [],
  explicitProvider?: string,
): { model: string; provider?: string } {
  const trimmed = rawModel.trim();
  if (!trimmed) return { model: "" };

  // Prefer live catalogue match whenever the CLI exposes one.
  const liveHit = matchLiveModel(trimmed, effort, explicitProvider, liveModels);
  if (liveHit) {
    return {
      model: liveHit.id,
      ...(liveHit.provider && !explicitProvider ? { provider: liveHit.provider } : {}),
    };
  }

  // Match against checked-in SEEDS for this CLI's model families.
  const families = modelFamiliesForCli(cli);
  const compact = compactKey(trimmed);
  for (const family of families) {
    for (const choice of SEEDS[family]) {
      if (
        choice.id.toLowerCase() === trimmed.toLowerCase() ||
        choice.label.toLowerCase() === trimmed.toLowerCase() ||
        compactKey(choice.id) === compact ||
        compactKey(choice.label) === compact
      ) {
        return { model: choice.id };
      }
    }
  }

  // Claude Code accepts verified shorthand aliases verbatim (`sonnet`, `opus`,
  // `fable`, `haiku`, `best`, `opusplan`, `sonnet[1m]`, `opus[1m]`, `default`).
  if (cli.id === "claude" && CLAUDE_MODEL_ALIASES.has(trimmed.toLowerCase())) {
    return { model: trimmed.toLowerCase() };
  }

  // OpenCode strictly requires `provider/model` (e.g. `anthropic/claude-sonnet-5-5`).
  // When no live catalogue match occurred and no provider was supplied, infer
  // the canonical provider from the model family so OpenCode doesn't reject it.
  if (cli.id === "opencode") {
    if (trimmed.includes("/")) return { model: trimmed };
    const normalized = normalizeVendorModelId(trimmed, effort);
    const inferredProvider = explicitProvider || inferProviderFromModel(trimmed) || undefined;
    return {
      model: normalized,
      ...(inferredProvider && !explicitProvider ? { provider: inferredProvider } : {}),
    };
  }

  // Multi-provider CLIs (`omp`, `aider`): normalize recognizable vendor models
  // and infer provider when omitted and the model isn't already qualified.
  if (cli.id === "omp") {
    const normalized = normalizeVendorModelId(trimmed, effort);
    const inferredProvider =
      !explicitProvider && !normalized.includes("/")
        ? inferProviderFromModel(trimmed) ?? undefined
        : undefined;
    return {
      model: normalized,
      ...(inferredProvider ? { provider: inferredProvider } : {}),
    };
  }

  if (cli.id === "grok") {
    const withPrefix = /^\d/.test(trimmed) ? `grok-${trimmed}` : trimmed;
    return { model: normalizeVendorModelId(withPrefix, effort) };
  }

  if (cli.id === "agy") {
    const withPrefix = /^\d/.test(trimmed) ? `gemini-${trimmed}` : trimmed;
    return { model: normalizeVendorModelId(withPrefix, effort) };
  }

  if (cli.id === "claude" || cli.id === "codex") {
    return { model: normalizeVendorModelId(trimmed, effort) };
  }

  return { model: trimmed };
}

/**
 * Resolve a `canopy_spawn_agent` request into the target CLI and verified
 * launch options. Throws an actionable error naming available CLIs when an
 * explicit CLI name is unknown or not installed.
 */
export function resolveSpawnTarget(
  request: SpawnTargetRequest,
  installed: (bin: string) => boolean,
  options: {
    clis?: readonly AgentCli[];
    liveModels?: readonly LiveModelEntry[];
  } = {},
): ResolvedSpawnTarget {
  const clis = options.clis ?? AGENT_CLIS;
  const rawAgent = request.agent?.trim() || undefined;
  const rawModel = request.model?.trim() || undefined;
  const rawEffort = request.effort?.trim() || undefined;
  const rawProvider = request.provider?.trim() || undefined;

  let cli: AgentCli | undefined;
  let modelHint = rawModel ?? "";

  if (rawAgent) {
    const matched = matchCliFromAgentString(rawAgent, clis);
    if (matched) {
      cli = matched.cli;
      if (!modelHint && matched.remainder) modelHint = matched.remainder;
    } else {
      // Allow bare model phrases in `agent`, e.g. agent: "sonnet 5.5" or agent: "gemini-4-neon".
      const inferredId = inferCliIdFromModel(rawAgent);
      const inferred = inferredId ? clis.find((c) => c.id === inferredId) : undefined;
      if (inferred) {
        cli = inferred;
        if (!modelHint) modelHint = rawAgent;
      }
    }
    if (!cli) {
      const known = clis
        .filter((c) => installed(c.bin))
        .map((c) => `${c.id} (${c.name})`);
      const list = known.length > 0 ? known : clis.map((c) => `${c.id} (${c.name})`);
      throw new Error(
        `Unknown agent "${rawAgent}". Available CLIs: ${list.join(", ")}.`,
      );
    }
    if (!installed(cli.bin)) {
      const available = clis
        .filter((c) => installed(c.bin))
        .map((c) => `${c.id} (${c.name})`);
      const suffix =
        available.length > 0
          ? ` Installed CLIs: ${available.join(", ")}.`
          : "";
      throw new Error(
        `Agent CLI "${cli.name}" (${cli.bin}) is not installed on this machine.${suffix}`,
      );
    }
  } else {
    // No explicit agent: infer from `model` if unmistakable and installed, else Canopy's route.
    const inferredId = modelHint ? inferCliIdFromModel(modelHint) : null;
    const inferred = inferredId ? clis.find((c) => c.id === inferredId) : undefined;
    if (inferred && installed(inferred.bin)) {
      cli = inferred;
    } else {
      cli = pickLaunchCli(undefined, installed);
    }
    if (!cli) {
      throw new Error("No installed agent CLI is available to spawn.");
    }
  }

  const { modelText, effort } = modelHint
    ? extractEffort(modelHint, rawEffort, cli)
    : { modelText: "", effort: rawEffort?.toLowerCase() };

  const resolved = modelText
    ? resolveModelForCli(cli, modelText, effort, options.liveModels, rawProvider)
    : { model: "", provider: undefined };

  const resolvedModel = resolved.model || undefined;
  const resolvedProvider = rawProvider ?? resolved.provider;

  const launchOptions: Record<string, string | undefined> = {};
  if (resolvedModel) launchOptions.model = resolvedModel;
  // If the resolved model id already encodes the exact effort suffix (e.g.
  // `gemini-4-neon-high` on `agy`), avoid duplicating `--effort high`.
  const effortBakedIntoId =
    effort &&
    resolvedModel &&
    resolvedModel.toLowerCase().endsWith(`-${effort}`);
  if (effort && !effortBakedIntoId) launchOptions.effort = effort;
  // Only pass `provider` to CLIs that declare a provider field, and skip when
  // the model id is already `provider/model`-qualified.
  const cliHasProvider = cli.execution?.fields.some((f) => f.key === "provider");
  if (resolvedProvider && cliHasProvider && !resolvedModel?.includes("/")) {
    launchOptions.provider = resolvedProvider;
  }

  return {
    cli,
    options: Object.keys(launchOptions).length > 0 ? launchOptions : undefined,
  };
}
