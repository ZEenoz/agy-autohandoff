/**
 * Auto Handoff user configuration CLI.
 *
 * Zero-dependency command surface for inspecting and editing the merged
 * global/workspace configuration, live session status, manual handoff arming,
 * config reset, and environment diagnostics.
 *
 * Every subcommand supports `--json` for clean scripting output. The exported
 * `runConfigCli` core never throws and returns `{ exitCode, output }`; the
 * direct executable prints that output and mirrors the exit code.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  getPluginDataDir,
  getConfigPaths,
  loadConfig,
  validateConfig,
  setConfigValue,
  resetConfig,
  resolveModelContextLimit,
} from "./lib/config.mjs";
import {
  detectSurface,
  resolveReadableTranscriptPath,
  readTranscriptMetrics,
} from "./lib/transcript.mjs";
import {
  getStatePath,
  loadState,
  saveState,
  resolveHandoffPath,
} from "./lib/state.mjs";

const PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const CORE_PLUGIN_FILES = [
  path.join("scripts", "hook-runner.mjs"),
  path.join("scripts", "cli-compact-worker.mjs"),
  path.join("scripts", "config-cli.mjs"),
  path.join("scripts", "lib", "config.mjs"),
  path.join("scripts", "lib", "transcript.mjs"),
  path.join("scripts", "lib", "state.mjs"),
  path.join("scripts", "lib", "prompts.mjs"),
];

const MANIFEST_FILES = ["plugin.json", "hooks.json"];

const USAGE = [
  "Usage: node scripts/config-cli.mjs <command> [options]",
  "",
  "Commands:",
  "  status [--conversation <id>] [--cwd <dir>] [--transcript <path>] [--json]",
  "  get [key] [--cwd <dir>] [--json]",
  "  set <key> <value> [--workspace [<dir>]] [--cwd <dir>] [--json]",
  "  arm <conversationId> [--handoff-path <path>] [--cwd <dir>] [--json]",
  "  reset [--workspace [<dir>]] [--cwd <dir>] [--json]",
  "  doctor [--cwd <dir>] [--json]",
  "",
  "Options:",
  "  --json   Emit machine-readable JSON on stdout",
  "  --help   Show this help",
].join("\n");

const COMMAND_USAGE = {
  status:
    'Usage: status [--conversation <id>] [--cwd <dir>] [--transcript <path>] [--json]',
  get: 'Usage: get [key] [--cwd <dir>] [--json]',
  set: 'Usage: set <key> <value> [--workspace [<dir>]] [--cwd <dir>] [--json]',
  arm: 'Usage: arm <conversationId> [--handoff-path <path>] [--cwd <dir>] [--json]',
  reset: 'Usage: reset [--workspace [<dir>]] [--cwd <dir>] [--json]',
  doctor: 'Usage: doctor [--cwd <dir>] [--json]',
};

const OPTION_SPECS = {
  "--conversation": { key: "conversation", kind: "value" },
  "--cwd": { key: "cwd", kind: "value" },
  "--transcript": { key: "transcript", kind: "value" },
  "--handoff-path": { key: "handoffPath", kind: "value" },
  "--workspace": { key: "workspace", kind: "optional" },
  "--json": { key: "json", kind: "boolean" },
  "--help": { key: "help", kind: "boolean" },
};

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toFiniteNumber(value, fallback = 0) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

function formatTokens(value) {
  const tokens = Math.round(toFiniteNumber(value, 0));
  return String(tokens).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatPercent(value) {
  const percent = toFiniteNumber(value, 0);
  if (Number.isInteger(percent)) return String(percent);
  return percent.toFixed(1);
}

function formatValue(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function thresholdSummary(config) {
  return [
    `warn ${config.warnPercent}%`,
    `handoff ${config.handoffPercent}%`,
    `hardStop ${config.hardStopPercent}%`,
  ].join(" | ");
}

function jsonResult(payload, exitCode = 0) {
  return {
    exitCode,
    output: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

function textResult(exitCode, text) {
  const normalized = text.endsWith("\n") ? text : `${text}\n`;
  return { exitCode, output: normalized };
}

function failureResult(command, error, json) {
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    return jsonResult(
      { ok: false, command: command || null, exitCode: 1, error: message },
      1,
    );
  }
  return textResult(1, `Error: ${message}`);
}

function resolveEffectiveStrategy(config, surface) {
  const configured = firstNonEmptyString(config.compactStrategy, "auto");
  const cli = isPlainObject(config.cliAutoCompact) ? config.cliAutoCompact : {};

  if (configured === "auto") {
    return surface === "cli" && cli.enabled !== false
      ? "auto-cli"
      : "assisted";
  }
  if (configured === "auto-cli") {
    return surface === "cli" ? "auto-cli" : "assisted";
  }
  if (configured === "off") return "off";
  return "assisted";
}

function statFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile()
      ? { exists: true, mtimeMs: stat.mtimeMs }
      : { exists: false, mtimeMs: 0 };
  } catch {
    return { exists: false, mtimeMs: 0 };
  }
}

/* ------------------------------------------------------------------ */
/* Live state discovery across Antigravity surfaces                    */
/* ------------------------------------------------------------------ */

function getSurfaceStateDataDirs() {
  const home = os.homedir();
  return [
    {
      surface: "desktop",
      dataDir: path.join(
        home,
        ".gemini",
        "antigravity",
        "plugin_data",
        "auto-handoff",
      ),
    },
    {
      surface: "cli",
      dataDir: path.join(
        home,
        ".gemini",
        "antigravity-cli",
        "plugin_data",
        "auto-handoff",
      ),
    },
  ];
}

function isPluginDataConfigured(env) {
  return Boolean(
    env && typeof env.PLUGIN_DATA === "string" && env.PLUGIN_DATA.trim(),
  );
}

/**
 * Find a conversation's live hook state when the CLI runs in a terminal
 * (PLUGIN_DATA unset). Prefer the surface implied by --transcript, otherwise
 * pick the newest existing state file. Used only when dataDir was not passed
 * explicitly, so tests and embedding callers keep strict isolation.
 */
function findLiveStateDataDir(context, conversationId, transcript) {
  if (
    context.dataDirExplicit ||
    isPluginDataConfigured(context.env) ||
    !conversationId
  ) {
    return null;
  }

  const candidates = [];
  for (const candidate of getSurfaceStateDataDirs()) {
    const statePath = getStatePath(candidate.dataDir, conversationId);
    const stat = statFile(statePath);
    if (!stat.exists) continue;
    candidates.push({ ...candidate, statePath, mtimeMs: stat.mtimeMs });
  }
  if (candidates.length === 0) return null;

  const surface = detectSurface(transcript);
  if (surface !== "unknown") {
    const match = candidates.find((candidate) => candidate.surface === surface);
    if (match) return match.dataDir;
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0].dataDir;
}

/* ------------------------------------------------------------------ */
/* Argument parsing                                                    */
/* ------------------------------------------------------------------ */

function wantsJson(argv) {
  return (
    Array.isArray(argv) &&
    argv.some((token) => typeof token === "string" && token === "--json")
  );
}

function parseArgv(argv) {
  const tokens = Array.isArray(argv) ? argv.map((token) => String(token)) : [];
  const positionals = [];
  const options = { json: false, help: false };
  let endOfOptions = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      endOfOptions = true;
      continue;
    }

    if (token.startsWith("--")) {
      const equalsIndex = token.indexOf("=");
      const flag = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
      const inlineValue =
        equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);
      const spec = OPTION_SPECS[flag];
      if (!spec) {
        throw new Error(`Unknown option "${flag}". Run with --help for usage.`);
      }

      if (spec.kind === "boolean") {
        if (inlineValue !== undefined) {
          throw new Error(`Option "${flag}" does not take a value.`);
        }
        options[spec.key] = true;
        continue;
      }

      if (spec.kind === "optional") {
        if (inlineValue !== undefined) {
          options[spec.key] = inlineValue.length > 0 ? inlineValue : true;
          continue;
        }
        const next = tokens[index + 1];
        if (next !== undefined && !next.startsWith("--")) {
          options[spec.key] = next;
          index += 1;
        } else {
          options[spec.key] = true;
        }
        continue;
      }

      let value = inlineValue;
      if (value === undefined || value.length === 0) {
        const next = tokens[index + 1];
        if (next === undefined || next.length === 0 || next.startsWith("--")) {
          throw new Error(`Option "${flag}" requires a value.`);
        }
        value = next;
        index += 1;
      }
      if (!value) {
        throw new Error(`Option "${flag}" requires a non-empty value.`);
      }
      options[spec.key] = value;
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      if (token === "-h") {
        options.help = true;
        continue;
      }
      // Allow negative numeric positional values (for example `set key -1`).
      if (/^-\d/.test(token)) {
        positionals.push(token);
        continue;
      }
      throw new Error(`Unknown option "${token}". Run with --help for usage.`);
    }

    positionals.push(token);
  }

  return { positionals, options };
}

function validatePositionals(command, positionals, min, max) {
  if (positionals.length < min || positionals.length > max) {
    throw new Error(
      `Invalid arguments for "${command}". ${COMMAND_USAGE[command]}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Runtime context                                                     */
/* ------------------------------------------------------------------ */

function createContext(opts) {
  const options = isPlainObject(opts) ? opts : {};
  const env = isPlainObject(options.env) ? options.env : process.env;
  const explicitDataDir = firstNonEmptyString(options.dataDir);
  const dataDir = path.resolve(
    explicitDataDir || getPluginDataDir(env) || getPluginDataDir(env),
  );
  const cwd = path.resolve(
    firstNonEmptyString(options.cwd, process.cwd()) || process.cwd(),
  );

  return {
    env,
    dataDir,
    dataDirExplicit: explicitDataDir.length > 0,
    cwd,
    usageMonitorPaths: options.usageMonitorPaths,
    checkAgyFn: options.checkAgyFn,
    nodeVersion: options.nodeVersion,
  };
}

function resolveCwd(options, context) {
  return options.cwd ? path.resolve(options.cwd) : context.cwd;
}

function resolveWorkspaceTarget(options, cwd) {
  if (options.workspace === undefined) {
    return { workspace: false, directory: cwd };
  }
  if (options.workspace === true) {
    return { workspace: true, directory: cwd };
  }
  return {
    workspace: true,
    directory: path.resolve(cwd, String(options.workspace)),
  };
}

function loadProjectConfig(context, cwd) {
  return loadConfig({
    dataDir: context.dataDirExplicit ? context.dataDir : undefined,
    cwd,
    usageMonitorPaths: context.usageMonitorPaths,
    env: context.env,
  });
}

function resolveConfigKey(config, rawKey) {
  if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
    throw new Error("Config key must be a non-empty string.");
  }

  const key = rawKey.trim();

  // Model patterns may contain dots (for example `gemini-3.8-flash-*`), so the
  // modelContextLimits key must be looked up as one literal property instead of
  // being split into dot-path segments.
  if (key.startsWith("modelContextLimits.")) {
    const pattern = key.slice("modelContextLimits.".length);
    const limits = config.modelContextLimits;
    if (
      !pattern ||
      FORBIDDEN_PATH_SEGMENTS.has(pattern) ||
      !limits ||
      typeof limits !== "object" ||
      !Object.prototype.hasOwnProperty.call(limits, pattern)
    ) {
      throw new Error(
        `Unknown config key "${key}". Run "get" without a key to list the merged config.`,
      );
    }
    return limits[pattern];
  }

  const segments = key.split(".");
  let current = config;

  for (const segment of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new Error(`Unknown config key "${key}".`);
    }
    if (
      !current ||
      typeof current !== "object" ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      throw new Error(
        `Unknown config key "${key}". Run "get" without a key to list the merged config.`,
      );
    }
    current = current[segment];
  }

  return current;
}

/* ------------------------------------------------------------------ */
/* status                                                              */
/* ------------------------------------------------------------------ */

function handleStatus(positionals, options, context) {
  validatePositionals("status", positionals, 0, 0);
  const cwd = resolveCwd(options, context);
  const { config, sources, warnings } = loadProjectConfig(context, cwd);
  const paths = getConfigPaths({ dataDir: context.dataDir, cwd });

  const envConversationId =
    typeof context.env.ANTIGRAVITY_CONVERSATION_ID === "string"
      ? context.env.ANTIGRAVITY_CONVERSATION_ID.trim()
      : "";
  const conversationId = firstNonEmptyString(
    options.conversation,
    envConversationId,
  );

  const requestedTranscript = firstNonEmptyString(options.transcript);
  const liveStateDataDir = findLiveStateDataDir(
    context,
    conversationId,
    requestedTranscript,
  );

  let stateDataDir = context.dataDir;
  let state = null;
  let stateInitialized = false;
  let statePath = "";
  if (conversationId) {
    stateDataDir = liveStateDataDir || context.dataDir;
    statePath = getStatePath(stateDataDir, conversationId);
    stateInitialized = fs.existsSync(statePath);
    state = loadState(stateDataDir, conversationId);
  }

  let resolvedTranscript = "";
  let metrics = null;
  if (requestedTranscript) {
    resolvedTranscript = resolveReadableTranscriptPath(requestedTranscript) || "";
    if (resolvedTranscript) {
      metrics = readTranscriptMetrics(resolvedTranscript);
    }
  }

  const stateMetrics =
    state && isPlainObject(state.lastMetrics) ? state.lastMetrics : null;
  const model = firstNonEmptyString(
    metrics && metrics.model,
    stateMetrics && stateMetrics.model,
  );

  const limitInfo = resolveModelContextLimit(model, config, {
    usageMonitorPaths: context.usageMonitorPaths,
  });
  const limitTokens =
    Number.isFinite(limitInfo.limit) && limitInfo.limit > 0
      ? limitInfo.limit
      : toFiniteNumber(config.defaultContextLimit, 256000);

  const usedTokens = metrics
    ? toFiniteNumber(metrics.usedTokens, 0)
    : toFiniteNumber(stateMetrics && stateMetrics.usedTokens, 0);
  const percent = limitTokens > 0 ? (usedTokens / limitTokens) * 100 : 0;

  // Burn-rate telemetry only exists for a live transcript; without one the
  // estimate is intentionally null rather than a misleading zero.
  const burnRatePerTurn = metrics
    ? Math.max(0, toFiniteNumber(metrics.burnRatePerTurn, 0))
    : 0;
  const handoffTokens = Math.round(
    (toFiniteNumber(config.handoffPercent, 80) / 100) * limitTokens,
  );
  const estTurnsToHandoff =
    burnRatePerTurn > 0
      ? Math.max(0, Math.ceil((handoffTokens - usedTokens) / burnRatePerTurn))
      : null;

  const detectedSurface = detectSurface(
    resolvedTranscript || requestedTranscript,
  );
  const surface =
    detectedSurface !== "unknown"
      ? detectedSurface
      : firstNonEmptyString(state && state.surface, "unknown");

  const phase = state ? state.phase : "IDLE";
  const cycle = state ? toFiniteNumber(state.cycle, 0) : 0;
  const defaultHandoffPath = resolveHandoffPath({
    handoffFile: config.handoffFile,
    cwd,
  });
  const handoffPath = firstNonEmptyString(
    state && state.handoffPath,
    defaultHandoffPath,
  );
  const handoffStat = statFile(handoffPath);
  const effectiveStrategy = resolveEffectiveStrategy(config, surface);

  const payload = {
    command: "status",
    ok: true,
    conversationId: conversationId || null,
    cwd,
    dataDir: stateDataDir,
    config,
    sources,
    warnings,
    paths,
    surface,
    phase,
    cycle,
    stateInitialized,
    statePath: statePath || null,
    state,
    model,
    limitTokens,
    limitSource: limitInfo.source,
    usedTokens,
    percent,
    burnRatePerTurn,
    estTurnsToHandoff,
    thresholds: {
      warnPercent: config.warnPercent,
      handoffPercent: config.handoffPercent,
      hardStopPercent: config.hardStopPercent,
    },
    strategy: {
      configured: config.compactStrategy,
      effective: effectiveStrategy,
      surface,
    },
    handoffPath,
    handoffExists: handoffStat.exists,
    transcript: {
      requested: requestedTranscript || null,
      resolved: resolvedTranscript || null,
      metrics,
    },
  };

  if (options.json) return jsonResult(payload);

  const lines = [
    "Auto Handoff status",
    `  Conversation: ${conversationId || "(not specified)"}`,
    `  Surface: ${surface}`,
    `  Phase: ${phase}   Cycle: ${cycle}`,
    `  Config global: ${paths.globalPath} (${sources.global ? "active" : "not found"})`,
    `  Config workspace: ${paths.workspacePath} (${sources.workspace ? "active" : "not found"})`,
    `  Warnings: ${warnings.length > 0 ? warnings.join(" | ") : "none"}`,
    `  Model: ${model || "(unknown)"}`,
    `  Context limit: ${formatTokens(limitTokens)} (source: ${limitInfo.source})`,
    `  Token usage: ${formatTokens(usedTokens)} / ${formatTokens(limitTokens)} (${formatPercent(percent)}%)`,
    `  Burn rate: +${formatTokens(burnRatePerTurn)} / turn`,
    `  Est. turns left: ${
      estTurnsToHandoff === null ? "—" : `~${estTurnsToHandoff} turns`
    }`,
    `  Thresholds: ${thresholdSummary(config)}`,
    `  Strategy: ${config.compactStrategy} -> ${effectiveStrategy}`,
    `  HANDOFF.md: ${handoffPath}`,
    `  State: ${statePath || "(no conversation id)"}${stateInitialized ? "" : " (not created)"}`,
    `  Transcript: ${
      resolvedTranscript ||
      requestedTranscript ||
      "(not provided; using state.lastMetrics)"
    }`,
  ];

  return textResult(0, lines.join("\n"));
}

/* ------------------------------------------------------------------ */
/* get                                                                 */
/* ------------------------------------------------------------------ */

function handleGet(positionals, options, context) {
  validatePositionals("get", positionals, 0, 1);
  const cwd = resolveCwd(options, context);
  const { config, sources, warnings } = loadProjectConfig(context, cwd);
  const paths = getConfigPaths({ dataDir: context.dataDir, cwd });
  const key = positionals[0];

  if (key !== undefined) {
    const value = resolveConfigKey(config, key);
    if (options.json) {
      return jsonResult({
        command: "get",
        ok: true,
        key: key.trim(),
        value,
      });
    }
    return textResult(0, formatValue(value));
  }

  if (options.json) {
    return jsonResult({
      command: "get",
      ok: true,
      config,
      sources,
      warnings,
      paths,
    });
  }

  const lines = [
    "Config sources:",
    `  global:    ${paths.globalPath} (${sources.global ? "active" : "not found"})`,
    `  workspace: ${paths.workspacePath} (${sources.workspace ? "active" : "not found"})`,
    "",
    "Effective config:",
    JSON.stringify(config, null, 2),
  ];
  if (warnings.length > 0) {
    lines.push("", "Warnings:", ...warnings.map((item) => `  - ${item}`));
  }

  return textResult(0, lines.join("\n"));
}

/* ------------------------------------------------------------------ */
/* set                                                                 */
/* ------------------------------------------------------------------ */

function handleSet(positionals, options, context) {
  validatePositionals("set", positionals, 2, 2);
  const [key, rawValue] = positionals;
  const cwd = resolveCwd(options, context);
  const target = resolveWorkspaceTarget(options, cwd);
  const callCwd = target.workspace ? target.directory : cwd;

  const result = setConfigValue({
    dataDir: context.dataDir,
    cwd: callCwd,
    workspace: target.workspace,
    key,
    rawValue,
  });
  const loaded = loadProjectConfig(context, callCwd);
  const value = resolveConfigKey(result.config, key);
  const scope = target.workspace ? "workspace" : "global";

  const payload = {
    command: "set",
    ok: true,
    key: key.trim(),
    value,
    scope,
    writtenPath: result.writtenPath,
    adjusted: result.adjusted,
    thresholds: {
      warnPercent: result.config.warnPercent,
      handoffPercent: result.config.handoffPercent,
      hardStopPercent: result.config.hardStopPercent,
    },
    config: result.config,
    sources: loaded.sources,
    warnings: loaded.warnings,
  };

  if (options.json) return jsonResult(payload);

  const lines = [
    `Updated ${key.trim()} = ${formatValue(value)}`,
    `Written: ${result.writtenPath} (${scope} config)`,
    `Thresholds: ${thresholdSummary(result.config)}`,
    `Auto-adjusted thresholds: ${
      result.adjusted.length > 0 ? result.adjusted.join("; ") : "none"
    }`,
  ];

  return textResult(0, lines.join("\n"));
}

/* ------------------------------------------------------------------ */
/* arm                                                                 */
/* ------------------------------------------------------------------ */

function handleArm(positionals, options, context) {
  validatePositionals("arm", positionals, 1, 1);
  const conversationId = firstNonEmptyString(positionals[0]);
  if (!conversationId) {
    throw new Error(
      `Invalid arguments for "arm". ${COMMAND_USAGE.arm}`,
    );
  }

  const cwd = resolveCwd(options, context);
  const { config } = loadProjectConfig(context, cwd);
  const liveStateDataDir = findLiveStateDataDir(
    context,
    conversationId,
    firstNonEmptyString(options.transcript),
  );
  const stateDataDir = liveStateDataDir || context.dataDir;
  const state = loadState(stateDataDir, conversationId);

  state.phase = "AWAITING_COMPACT";

  const requestedHandoffPath = firstNonEmptyString(options.handoffPath);
  if (requestedHandoffPath) {
    state.handoffPath = path.isAbsolute(requestedHandoffPath)
      ? requestedHandoffPath
      : path.resolve(cwd, requestedHandoffPath);
  } else if (!firstNonEmptyString(state.handoffPath)) {
    state.handoffPath = resolveHandoffPath({
      handoffFile: config.handoffFile,
      cwd,
    });
  }

  state.handoffWrittenAt = Date.now();
  saveState(stateDataDir, state);

  const statePath = getStatePath(stateDataDir, conversationId);

  const payload = {
    command: "arm",
    ok: true,
    conversationId,
    phase: state.phase,
    handoffPath: state.handoffPath,
    handoffWrittenAt: state.handoffWrittenAt,
    statePath,
    state,
  };

  if (options.json) return jsonResult(payload);

  const lines = [
    `Armed conversation ${conversationId}`,
    `  Phase: ${state.phase}`,
    `  HANDOFF.md: ${state.handoffPath}`,
    `  Handoff written at: ${new Date(state.handoffWrittenAt).toISOString()}`,
    `  State: ${statePath}`,
  ];
  return textResult(0, lines.join("\n"));
}

/* ------------------------------------------------------------------ */
/* reset                                                               */
/* ------------------------------------------------------------------ */

function handleReset(positionals, options, context) {
  validatePositionals("reset", positionals, 0, 0);
  const cwd = resolveCwd(options, context);
  const target = resolveWorkspaceTarget(options, cwd);
  const callCwd = target.workspace ? target.directory : cwd;

  const result = resetConfig({
    dataDir: context.dataDir,
    cwd: callCwd,
    workspace: target.workspace,
  });
  const loaded = loadProjectConfig(context, callCwd);
  const scope = target.workspace ? "workspace" : "global";
  const payload = {
    command: "reset",
    ok: true,
    scope,
    writtenPath: result.writtenPath,
    config: loaded.config,
    sources: loaded.sources,
    warnings: loaded.warnings,
    paths: getConfigPaths({ dataDir: context.dataDir, cwd: callCwd }),
  };

  if (options.json) return jsonResult(payload);

  const lines = [
    `Reset ${scope} config: ${result.writtenPath}`,
    `Effective thresholds: ${thresholdSummary(loaded.config)}`,
  ];
  if (loaded.warnings.length > 0) {
    lines.push(`Warnings: ${loaded.warnings.join(" | ")}`);
  }
  return textResult(0, lines.join("\n"));
}

/* ------------------------------------------------------------------ */
/* doctor                                                              */
/* ------------------------------------------------------------------ */

function checkNodeVersion(nodeVersion) {
  const version = firstNonEmptyString(nodeVersion, process.versions.node);
  const major = Number.parseInt(
    String(version).replace(/^v/i, "").split(".")[0],
    10,
  );
  return {
    ok: Number.isInteger(major) && major >= 18,
    version,
    required: ">=18",
  };
}

function checkPluginFiles(root, relativePaths) {
  const missing = [];
  for (const relativePath of relativePaths) {
    const fullPath = path.join(root, relativePath);
    let present = false;
    try {
      present = fs.statSync(fullPath).isFile();
    } catch {
      present = false;
    }
    if (!present) missing.push(relativePath);
  }

  return {
    ok: missing.length === 0,
    root,
    checked: relativePaths,
    present: relativePaths.length - missing.length,
    total: relativePaths.length,
    missing,
  };
}

function checkDataDir(dataDir) {
  const probePath = path.join(
    dataDir,
    `.doctor-probe-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`,
  );

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(probePath, "auto-handoff doctor probe", "utf8");
    const written = fs.readFileSync(probePath, "utf8");
    if (!written.includes("auto-handoff")) {
      throw new Error("probe content did not round-trip");
    }
    return { ok: true, path: dataDir, error: "" };
  } catch (error) {
    return {
      ok: false,
      path: dataDir,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      fs.rmSync(probePath, { force: true });
    } catch {
      // Best-effort probe cleanup; never fail the doctor run on it.
    }
  }
}

function checkAgyCli(checkAgyFn, cwd) {
  if (typeof checkAgyFn === "function") {
    try {
      const result = checkAgyFn({ cwd });
      if (result && typeof result.then === "function") {
        return {
          available: false,
          ok: false,
          version: "",
          error: "checkAgyFn must be synchronous",
        };
      }
      if (typeof result === "boolean") {
        return {
          available: result,
          ok: result,
          version: "",
          error: result ? "" : "checkAgyFn reported unavailable",
        };
      }
      if (typeof result === "string") {
        return { available: true, ok: true, version: result, error: "" };
      }
      if (isPlainObject(result)) {
        const available =
          result.available !== undefined
            ? result.available === true
            : result.status !== undefined
              ? result.status === 0
              : result.ok !== false;
        const version = firstNonEmptyString(
          result.version,
          result.stdout,
          result.output,
        );
        return {
          available,
          ok: available,
          version,
          error: firstNonEmptyString(
            result.error,
            available ? "" : "checkAgyFn reported unavailable",
          ),
        };
      }
      return {
        available: false,
        ok: false,
        version: "",
        error: "checkAgyFn returned no result",
      };
    } catch (error) {
      return {
        available: false,
        ok: false,
        version: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  try {
    const spawnOptions = {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    };
    // Node 24 warns (DEP0190) when args are combined with shell: true. Try the
    // direct argv form first; only fall back to a single command string when
    // Windows cannot resolve the `agy` shim without a shell.
    let child = spawnSync("agy", ["--version"], {
      ...spawnOptions,
      shell: false,
    });
    if (process.platform === "win32" && child.error?.code === "ENOENT") {
      child = spawnSync("agy --version", {
        ...spawnOptions,
        shell: true,
      });
    }
    const available = !child.error && child.status === 0;
    const version =
      String(child.stdout || child.stderr || "")
        .trim()
        .split(/\r?\n/)[0] || "";
    return {
      available,
      ok: available,
      version,
      error: child.error
        ? child.error.message
        : available
          ? ""
          : `exit code ${child.status}`,
    };
  } catch (error) {
    return {
      available: false,
      ok: false,
      version: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function checkConfig(context, cwd) {
  const loaded = loadConfig({
    dataDir: context.dataDirExplicit ? context.dataDir : undefined,
    cwd,
    usageMonitorPaths: context.usageMonitorPaths,
    env: context.env,
  });
  const validation = validateConfig(loaded.config);
  const ignored = loaded.warnings.filter((warning) => /ignored/i.test(warning));
  const errors = [...validation.errors, ...ignored];

  return {
    ok: validation.valid && ignored.length === 0,
    valid: validation.valid,
    errors,
    warnings: loaded.warnings,
    sources: loaded.sources,
    paths: getConfigPaths({ dataDir: context.dataDir, cwd }),
    config: loaded.config,
  };
}

function handleDoctor(positionals, options, context) {
  validatePositionals("doctor", positionals, 0, 0);
  const cwd = resolveCwd(options, context);

  const node = checkNodeVersion(context.nodeVersion);
  const pluginFiles = checkPluginFiles(PLUGIN_ROOT, CORE_PLUGIN_FILES);
  const manifest = checkPluginFiles(PLUGIN_ROOT, MANIFEST_FILES);
  const dataDir = checkDataDir(context.dataDir);
  const agy = checkAgyCli(context.checkAgyFn, cwd);
  const config = checkConfig(context, cwd);

  const critical = [];
  const warnings = [];

  if (!node.ok) {
    critical.push(
      `Node.js ${node.version} is below the required version (>=18).`,
    );
  }
  if (!dataDir.ok) {
    critical.push(
      `PLUGIN_DATA is not writable at ${dataDir.path}: ${dataDir.error}`,
    );
  }
  if (!config.ok) {
    critical.push(
      `Config is invalid: ${
        config.errors.length > 0 ? config.errors.join("; ") : "unknown error"
      }`,
    );
  }
  if (!pluginFiles.ok) {
    warnings.push(
      `Plugin files missing: ${pluginFiles.missing.join(", ")}`,
    );
  }
  if (!manifest.ok) {
    warnings.push(
      `Manifest files missing: ${manifest.missing.join(", ")}`,
    );
  }
  if (!agy.available) {
    warnings.push(
      `agy CLI unavailable${agy.error ? `: ${agy.error}` : ""}`,
    );
  }

  const ok = critical.length === 0;
  const payload = {
    command: "doctor",
    ok,
    healthy: ok,
    critical,
    warnings,
    checks: {
      node,
      pluginFiles,
      manifest,
      dataDir,
      agy,
      config,
    },
    cwd,
    dataDir: context.dataDir,
    pluginRoot: PLUGIN_ROOT,
  };

  if (options.json) return jsonResult(payload, ok ? 0 : 1);

  const lines = [
    "Auto Handoff doctor",
    "",
    `[${node.ok ? "OK" : "FAIL"}] Node.js v${node.version} (requires ${node.required})`,
    `[${pluginFiles.ok ? "OK" : "WARN"}] Plugin files: ${pluginFiles.present}/${pluginFiles.total} present`,
  ];
  if (pluginFiles.missing.length > 0) {
    lines.push(`       missing: ${pluginFiles.missing.join(", ")}`);
  }
  lines.push(`       root: ${pluginFiles.root}`);
  if (manifest.missing.length > 0) {
    lines.push(
      `[WARN] Manifest files: missing ${manifest.missing.join(", ")}`,
    );
  } else {
    lines.push(`[OK] Manifest files: ${manifest.present}/${manifest.total} present`);
  }
  lines.push(
    `[${dataDir.ok ? "OK" : "FAIL"}] PLUGIN_DATA writable: ${dataDir.path}${
      dataDir.ok ? "" : ` (${dataDir.error})`
    }`,
  );
  lines.push(
    `[${agy.available ? "OK" : "WARN"}] agy CLI: ${
      agy.available ? agy.version || "available" : "unavailable"
    }${!agy.available && agy.error ? ` (${agy.error})` : ""}`,
  );
  lines.push(
    `[${config.ok ? "OK" : "FAIL"}] Config: ${config.ok ? "valid" : "invalid"} (global ${
      config.sources.global ? "active" : "not found"
    }, workspace ${config.sources.workspace ? "active" : "not found"})`,
  );
  for (const error of config.errors) {
    lines.push(`       - ${error}`);
  }
  for (const warning of config.warnings) {
    lines.push(`       warning: ${warning}`);
  }
  lines.push("");
  if (ok) {
    lines.push(
      `Doctor: healthy${
        warnings.length > 0
          ? ` (${warnings.length} warning${warnings.length === 1 ? "" : "s"})`
          : ""
      }`,
    );
  } else {
    lines.push(`Doctor: ${critical.length} critical issue(s)`);
    for (const message of critical) {
      lines.push(`  - ${message}`);
    }
  }

  return textResult(ok ? 0 : 1, lines.join("\n"));
}

/* ------------------------------------------------------------------ */
/* Public core                                                         */
/* ------------------------------------------------------------------ */

/**
 * Run one Auto Handoff configuration CLI command.
 *
 * @param {string[]} argv Command-line arguments (without `node` and script).
 * @param {{ dataDir?: string, env?: Record<string, string>, cwd?: string,
 *   checkAgyFn?: Function, nodeVersion?: string, usageMonitorPaths?: string[] }} [opts]
 * @returns {{ exitCode: number, output: string }}
 */
export function runConfigCli(argv, opts = {}) {
  const jsonRequested = wantsJson(argv);

  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    return failureResult(null, error, jsonRequested);
  }

  if (parsed.options.help) {
    if (parsed.options.json) {
      return jsonResult({ command: "help", ok: true, usage: USAGE });
    }
    return textResult(0, USAGE);
  }

  const command = parsed.positionals[0];
  if (!command) {
    return failureResult(
      null,
      new Error(`No command provided.\n${USAGE}`),
      parsed.options.json,
    );
  }

  const positionals = parsed.positionals.slice(1);

  try {
    const context = createContext(opts);

    switch (command) {
      case "status":
        return handleStatus(positionals, parsed.options, context);
      case "get":
        return handleGet(positionals, parsed.options, context);
      case "set":
        return handleSet(positionals, parsed.options, context);
      case "arm":
        return handleArm(positionals, parsed.options, context);
      case "reset":
        return handleReset(positionals, parsed.options, context);
      case "doctor":
        return handleDoctor(positionals, parsed.options, context);
      default:
        return failureResult(
          command,
          new Error(
            `Unknown command "${command}". Run with --help for usage.`,
          ),
          parsed.options.json,
        );
    }
  } catch (error) {
    // A doctor failure is reported as a non-zero critical result; every other
    // command reports a clean one-line error instead of a stack trace.
    if (command === "doctor") {
      const message = error instanceof Error ? error.message : String(error);
      if (parsed.options.json) {
        return jsonResult(
          {
            command: "doctor",
            ok: false,
            healthy: false,
            critical: [message],
            warnings: [],
            checks: {},
          },
          1,
        );
      }
      return textResult(1, `Doctor: critical failure\n  - ${message}`);
    }
    return failureResult(command, error, parsed.options.json);
  }
}

/* ------------------------------------------------------------------ */
/* Direct CLI entrypoint                                               */
/* ------------------------------------------------------------------ */

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  let result;
  try {
    result = runConfigCli(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { exitCode: 1, output: `Error: ${message}\n` };
  }

  try {
    process.stdout.write(result.output);
  } catch {
    // Nothing more can be done if stdout is already closed.
  }
  process.exitCode = result.exitCode;
}
