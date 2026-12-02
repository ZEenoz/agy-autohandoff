/**
 * Auto Handoff configuration: defaults, layered loading, validation,
 * atomic persistence, dot-path updates, and model context-limit resolution.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function getFallbackPluginDataDir() {
  return path.join(
    os.homedir(),
    ".gemini",
    "config",
    "plugin-data",
    "auto-handoff",
  );
}

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const TOP_LEVEL_KEYS = new Set([
  "enabled",
  "warnPercent",
  "handoffPercent",
  "hardStopPercent",
  "hardStopBehavior",
  "compactStrategy",
  "autoResumeAfterCompact",
  "handoffFile",
  "cooldownSteps",
  "defaultContextLimit",
  "modelContextLimits",
  "readUsageMonitorLimits",
  "cliAutoCompact",
  "showStatusBanner",
  "rollingHandoff",
  "bloatAlertTokens",
  "autoContinue",
]);

const CLI_FIELDS = new Set([
  "enabled",
  "delayMs",
  "compactTimeoutSec",
  "resumeTimeoutSec",
  "maxConsecutiveAutoCompacts",
  "resumeMode",
  "allowInteractiveTui",
  "resumePrompt",
]);

const BOOLEAN_KEYS = new Set([
  "enabled",
  "autoResumeAfterCompact",
  "readUsageMonitorLimits",
  "showStatusBanner",
  "rollingHandoff",
]);

const INTEGER_KEYS = new Set([
  "warnPercent",
  "handoffPercent",
  "hardStopPercent",
  "cooldownSteps",
  "defaultContextLimit",
  "bloatAlertTokens",
]);

const ENUMS = {
  hardStopBehavior: ["warn", "block"],
  compactStrategy: ["auto", "auto-cli", "assisted", "off"],
};

const CLI_BOOLEAN_FIELDS = new Set(["enabled", "allowInteractiveTui"]);
const CLI_INTEGER_FIELDS = new Set([
  "delayMs",
  "compactTimeoutSec",
  "resumeTimeoutSec",
  "maxConsecutiveAutoCompacts",
]);
const CLI_ENUMS = {
  resumeMode: ["default", "accept-edits", "auto"],
};

const AUTO_CONTINUE_FIELDS = new Set([
  "instantResumeAfterCompact",
  "afkSuccessor",
  "maxSuccessorChain",
  "untilDone",
  "maxAutoContinues",
]);

const AUTO_CONTINUE_BOOLEAN_FIELDS = new Set([
  "instantResumeAfterCompact",
  "afkSuccessor",
  "untilDone",
]);

const AUTO_CONTINUE_INTEGER_FIELDS = new Set([
  "maxSuccessorChain",
  "maxAutoContinues",
]);

const AUTO_CONTINUE_INTEGER_LIMITS = {
  maxSuccessorChain: { min: 1, max: 10 },
  maxAutoContinues: { min: 1, max: 20 },
};

function getDefaultUsageMonitorPaths() {
  const home = os.homedir();
  return [
    path.join(
      home,
      ".gemini",
      "antigravity",
      "sidecar_data",
      "usage-monitor",
      "panel",
      "settings.json",
    ),
    path.join(
      home,
      ".gemini",
      "antigravity",
      "plugin_data",
      "usage-monitor",
      "settings.json",
    ),
  ];
}

export const DEFAULT_CONFIG = deepFreeze({
  enabled: true,
  warnPercent: 70,
  handoffPercent: 80,
  hardStopPercent: 90,
  hardStopBehavior: "warn",
  compactStrategy: "auto",
  autoResumeAfterCompact: true,
  handoffFile: "auto",
  cooldownSteps: 4,
  defaultContextLimit: 256000,
  modelContextLimits: {
    "gemini-4-neon-*": 512000,
    "gemini-4-carbon-*": 512000,
    "gemini-4-argon-*": 512000,
    "gemini-4-hydrogen-*": 512000,
    "gemini-3.8-flash-*": 512000,
    "gemini-pro-orchestrator*": 512000,
    "claude-opus-5-5-*": 512000,
    "claude-sonnet-5-5-*": 512000,
    "gpt-oss-120b-*": 128000,
  },
  readUsageMonitorLimits: true,
  cliAutoCompact: {
    enabled: true,
    delayMs: 1500,
    compactTimeoutSec: 120,
    resumeTimeoutSec: 300,
    maxConsecutiveAutoCompacts: 3,
    resumeMode: "default",
    allowInteractiveTui: false,
    resumePrompt:
      "Continue immediately from the restored HANDOFF.md in this same session.",
  },
  showStatusBanner: true,
  rollingHandoff: true,
  bloatAlertTokens: 30000,
  autoContinue: {
    instantResumeAfterCompact: true,
    afkSuccessor: false,
    maxSuccessorChain: 3,
    untilDone: false,
    maxAutoContinues: 5,
  },
});

/* ------------------------------------------------------------------ */
/* Small object helpers                                                */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) return deepMerge({}, value);
  return value;
}

function deepMerge(target, source) {
  if (!isPlainObject(source)) return target;
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const value = source[key];
    if (isPlainObject(value)) {
      if (!isPlainObject(target[key])) target[key] = {};
      deepMerge(target[key], value);
    } else {
      target[key] = cloneValue(value);
    }
  }
  return target;
}

function mergeConfigLayers(...layers) {
  const merged = {};
  for (const layer of layers) {
    if (isPlainObject(layer)) deepMerge(merged, layer);
  }
  return merged;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/* ------------------------------------------------------------------ */
/* Paths and safe file reading                                         */
/* ------------------------------------------------------------------ */

export function getPluginDataDir(env = process.env) {
  const configured =
    env && typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA : "";
  return configured.trim() ? configured : getFallbackPluginDataDir();
}

export function getConfigPaths({ dataDir, cwd } = {}) {
  const resolvedDataDir = path.resolve(dataDir || getPluginDataDir());
  return {
    globalPath: path.join(resolvedDataDir, "config.json"),
    workspacePath: cwd
      ? path.join(path.resolve(cwd), ".agents", "auto-handoff.json")
      : null,
  };
}

/**
 * Read and parse a JSON document without throwing.
 * @returns {{ exists: boolean, value?: unknown, error?: Error }}
 */
function readJsonDocument(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false };
    return { exists: true, error };
  }

  try {
    return { exists: true, value: JSON.parse(text.replace(/^\uFEFF/, "")) };
  } catch (error) {
    return { exists: true, error };
  }
}

function describeReadError(error) {
  if (error instanceof SyntaxError) return "malformed JSON";
  if (error && error.code) return `read failed (${error.code})`;
  return "unreadable file";
}

function readRawConfigObject(filePath) {
  if (!filePath) return {};
  const read = readJsonDocument(filePath);
  return read.exists && !read.error && isPlainObject(read.value)
    ? read.value
    : {};
}

/* ------------------------------------------------------------------ */
/* Loading and validation                                              */
/* ------------------------------------------------------------------ */

export function loadConfig({
  dataDir,
  cwd,
  usageMonitorPaths,
  env,
  sharedGlobalPath,
} = {}) {
  const paths = getConfigPaths({ dataDir, cwd });
  const config = mergeConfigLayers(DEFAULT_CONFIG);
  const sources = { global: false, workspace: false };
  const warnings = [];
  const layerModelContextLimits = {};

  // Antigravity hosts set PLUGIN_DATA to a surface-specific directory while
  // terminals and run_command leave it unset. When no explicit dataDir is
  // supplied, build the global layer from the shared canonical config first,
  // then let the surface config override it. An explicit dataDir (tests, tools)
  // keeps the original single-file behavior for strict isolation.
  const surfaceDataDir = getPluginDataDir(env);
  const fallbackDataDir = getFallbackPluginDataDir();
  const useSharedGlobalLayer =
    dataDir === undefined &&
    path.resolve(surfaceDataDir) !== path.resolve(fallbackDataDir);

  const layers = [];
  if (useSharedGlobalLayer) {
    layers.push({
      key: "global",
      label: "Shared global",
      filePath: sharedGlobalPath
        ? path.resolve(sharedGlobalPath)
        : path.join(fallbackDataDir, "config.json"),
    });
    layers.push({
      key: "global",
      label: "Global",
      filePath: path.join(path.resolve(surfaceDataDir), "config.json"),
    });
  } else {
    layers.push({ key: "global", label: "Global", filePath: paths.globalPath });
  }
  layers.push({
    key: "workspace",
    label: "Workspace",
    filePath: paths.workspacePath,
  });

  for (const { key, label, filePath } of layers) {
    if (!filePath) continue;
    const read = readJsonDocument(filePath);
    if (!read.exists) continue;

    if (read.error) {
      warnings.push(
        `${label} config ignored (${describeReadError(read.error)}) at ${filePath}: ${read.error.message}`,
      );
      continue;
    }
    if (!isPlainObject(read.value)) {
      warnings.push(
        `${label} config ignored at ${filePath}: expected a JSON object.`,
      );
      continue;
    }

    deepMerge(config, read.value);
    if (isPlainObject(read.value.modelContextLimits)) {
      layerModelContextLimits[key] = mergeConfigLayers(
        layerModelContextLimits[key] ?? {},
        read.value.modelContextLimits,
      );
    }
    sources[key] = true;
  }

  const validation = validateConfig(config);
  if (!validation.valid) {
    warnings.push(
      `Configuration validation warning: ${validation.errors.join("; ")}`,
    );
  }

  // Keep the documented return shape stable while letting resolveModelContextLimit
  // reuse layer precedence and a custom usage-monitor lookup performed by the loader.
  for (const [key, prop] of [
    ["global", "globalModelContextLimits"],
    ["workspace", "workspaceModelContextLimits"],
  ]) {
    if (!layerModelContextLimits[key]) continue;
    Object.defineProperty(config, prop, {
      value: layerModelContextLimits[key],
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  if (usageMonitorPaths !== undefined) {
    Object.defineProperty(config, "usageMonitorLimits", {
      value: readUsageMonitorLimits(usageMonitorPaths),
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  return { config, sources, warnings };
}

export function validateConfig(config) {
  const errors = [];

  if (!isPlainObject(config)) {
    return { valid: false, errors: ["Config must be a JSON object."] };
  }

  for (const key of BOOLEAN_KEYS) {
    if (hasOwn(config, key) && typeof config[key] !== "boolean") {
      errors.push(`${key} must be a boolean.`);
    }
  }

  for (const key of INTEGER_KEYS) {
    if (!hasOwn(config, key)) continue;
    const value = config[key];
    if (!Number.isInteger(value)) {
      errors.push(`${key} must be an integer.`);
      continue;
    }
    if (key === "defaultContextLimit") {
      if (value <= 0) errors.push("defaultContextLimit must be greater than 0.");
    } else if (key === "cooldownSteps") {
      if (value < 0) errors.push("cooldownSteps must be 0 or greater.");
    } else if (key === "bloatAlertTokens") {
      if (value < 0) errors.push("bloatAlertTokens must be 0 or greater.");
    } else if (value < 10 || value > 98) {
      errors.push(`${key} must be between 10 and 98.`);
    }
  }

  const thresholdKeys = ["warnPercent", "handoffPercent", "hardStopPercent"];
  if (thresholdKeys.every((key) => Number.isInteger(config[key]))) {
    if (!(config.warnPercent < config.handoffPercent)) {
      errors.push("warnPercent must be strictly less than handoffPercent.");
    }
    if (!(config.handoffPercent < config.hardStopPercent)) {
      errors.push("handoffPercent must be strictly less than hardStopPercent.");
    }
  }

  for (const [key, allowed] of Object.entries(ENUMS)) {
    if (hasOwn(config, key) && !allowed.includes(config[key])) {
      errors.push(`${key} must be one of: ${allowed.join(", ")}.`);
    }
  }

  if (hasOwn(config, "handoffFile")) {
    if (typeof config.handoffFile !== "string" || !config.handoffFile.trim()) {
      errors.push("handoffFile must be a non-empty string.");
    }
  }

  if (hasOwn(config, "modelContextLimits")) {
    if (!isPlainObject(config.modelContextLimits)) {
      errors.push("modelContextLimits must be an object of model pattern -> tokens.");
    } else {
      for (const [pattern, value] of Object.entries(config.modelContextLimits)) {
        if (!pattern.trim()) {
          errors.push("modelContextLimits keys must be non-empty model patterns.");
        }
        if (!Number.isFinite(value) || value <= 0) {
          errors.push(
            `modelContextLimits["${pattern}"] must be a positive number.`,
          );
        }
      }
    }
  }

  if (hasOwn(config, "cliAutoCompact")) {
    const cli = config.cliAutoCompact;
    if (!isPlainObject(cli)) {
      errors.push("cliAutoCompact must be an object.");
    } else {
      for (const key of CLI_BOOLEAN_FIELDS) {
        if (hasOwn(cli, key) && typeof cli[key] !== "boolean") {
          errors.push(`cliAutoCompact.${key} must be a boolean.`);
        }
      }
      for (const key of CLI_INTEGER_FIELDS) {
        if (!hasOwn(cli, key)) continue;
        if (!Number.isInteger(cli[key])) {
          errors.push(`cliAutoCompact.${key} must be an integer.`);
        } else if (key === "delayMs" && cli[key] < 0) {
          errors.push("cliAutoCompact.delayMs must be 0 or greater.");
        } else if (key !== "delayMs" && cli[key] <= 0) {
          errors.push(`cliAutoCompact.${key} must be greater than 0.`);
        }
      }
      for (const [key, allowed] of Object.entries(CLI_ENUMS)) {
        if (hasOwn(cli, key) && !allowed.includes(cli[key])) {
          errors.push(
            `cliAutoCompact.${key} must be one of: ${allowed.join(", ")}.`,
          );
        }
      }
      if (
        hasOwn(cli, "resumePrompt") &&
        (typeof cli.resumePrompt !== "string" || !cli.resumePrompt.trim())
      ) {
        errors.push("cliAutoCompact.resumePrompt must be a non-empty string.");
      }
    }
  }

  if (hasOwn(config, "autoContinue")) {
    const auto = config.autoContinue;
    if (!isPlainObject(auto)) {
      errors.push("autoContinue must be an object.");
    } else {
      for (const key of AUTO_CONTINUE_BOOLEAN_FIELDS) {
        if (hasOwn(auto, key) && typeof auto[key] !== "boolean") {
          errors.push(`autoContinue.${key} must be a boolean.`);
        }
      }
      for (const key of AUTO_CONTINUE_INTEGER_FIELDS) {
        if (!hasOwn(auto, key)) continue;
        if (!Number.isInteger(auto[key])) {
          errors.push(`autoContinue.${key} must be an integer.`);
          continue;
        }
        const { min, max } = AUTO_CONTINUE_INTEGER_LIMITS[key];
        if (auto[key] < min || auto[key] > max) {
          errors.push(
            `autoContinue.${key} must be between ${min} and ${max}.`,
          );
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/* ------------------------------------------------------------------ */
/* Atomic writes                                                       */
/* ------------------------------------------------------------------ */

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2)}`;

  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup; preserve the original failure.
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Dot-path updates                                                    */
/* ------------------------------------------------------------------ */

function parseConfigKey(rawKey) {
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    throw new Error("Config key must be a non-empty string.");
  }

  const key = rawKey.trim();
  const dotIndex = key.indexOf(".");
  if (dotIndex === -1) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new Error(
        `Unknown config key "${key}". Valid top-level keys: ${[...TOP_LEVEL_KEYS].join(", ")}.`,
      );
    }
    if (
      key === "modelContextLimits" ||
      key === "cliAutoCompact" ||
      key === "autoContinue"
    ) {
      throw new Error(
        `"${key}" requires a nested path, for example "${key}.<field>".`,
      );
    }
    return { kind: "top", root: key, label: key };
  }

  const root = key.slice(0, dotIndex);
  const rest = key.slice(dotIndex + 1);

  if (root === "modelContextLimits") {
    if (!rest.trim()) {
      throw new Error(
        "modelContextLimits requires a model pattern, for example modelContextLimits.gemini-4-neon-*.",
      );
    }
    return { kind: "model", root, pattern: rest, label: key };
  }

  if (root === "cliAutoCompact") {
    if (!CLI_FIELDS.has(rest)) {
      throw new Error(
        `Unknown cliAutoCompact field "${rest}". Valid fields: ${[...CLI_FIELDS].join(", ")}.`,
      );
    }
    return { kind: "cli", root, field: rest, label: key };
  }

  if (root === "autoContinue") {
    if (!AUTO_CONTINUE_FIELDS.has(rest)) {
      throw new Error(
        `Unknown autoContinue field "${rest}". Valid fields: ${[...AUTO_CONTINUE_FIELDS].join(", ")}.`,
      );
    }
    return { kind: "autoContinue", root, field: rest, label: key };
  }

  throw new Error(
    `Unknown config key "${key}". Dot-paths are only supported for modelContextLimits.<pattern>, cliAutoCompact.<field>, and autoContinue.<field>.`,
  );
}

function parseNumberStrict(rawValue) {
  if (typeof rawValue === "number") {
    return Number.isFinite(rawValue) ? rawValue : null;
  }
  if (typeof rawValue !== "string") return null;
  const text = rawValue.trim().replace(/,/g, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** Parse positive token counts, accepting "512K", "1M", "2G" and numeric strings. */
function parseLimitValue(rawValue) {
  if (typeof rawValue === "number") {
    return Number.isFinite(rawValue) && rawValue > 0
      ? Math.round(rawValue)
      : null;
  }
  if (typeof rawValue !== "string") return null;

  const text = rawValue.trim().replace(/,/g, "");
  const plain = /^\d+(?:\.\d+)?$/.exec(text);
  if (plain) {
    const value = Number(text);
    return value > 0 ? Math.round(value) : null;
  }

  const suffixed = /^(\d+(?:\.\d+)?)\s*([kmg])$/i.exec(text);
  if (!suffixed) return null;
  const multipliers = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
  const value = Number(suffixed[1]) * multipliers[suffixed[2].toLowerCase()];
  return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

function coerceBoolean(key, rawValue) {
  if (typeof rawValue === "boolean") return rawValue;
  if (rawValue === 1 || rawValue === 0) return rawValue === 1;
  if (typeof rawValue === "string") {
    const text = rawValue.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(text)) return true;
    if (["false", "0", "no", "off"].includes(text)) return false;
  }
  throw new Error(
    `Invalid value for "${key}": expected a boolean (true or false), got ${JSON.stringify(rawValue)}.`,
  );
}

function coerceInteger(key, rawValue, { min, max } = {}) {
  const value = parseNumberStrict(rawValue);
  if (value === null || !Number.isInteger(value)) {
    throw new Error(
      `Invalid value for "${key}": expected an integer, got ${JSON.stringify(rawValue)}.`,
    );
  }
  if (min !== undefined && value < min) {
    throw new Error(
      `Invalid value for "${key}": expected an integer >= ${min}, got ${value}.`,
    );
  }
  if (max !== undefined && value > max) {
    throw new Error(
      `Invalid value for "${key}": expected an integer <= ${max}, got ${value}.`,
    );
  }
  return value;
}

function coerceEnum(key, rawValue, allowed) {
  const text = typeof rawValue === "string" ? rawValue.trim().toLowerCase() : "";
  if (!allowed.includes(text)) {
    throw new Error(
      `Invalid value for "${key}": expected one of ${allowed.join(", ")}, got ${JSON.stringify(rawValue)}.`,
    );
  }
  return text;
}

function coerceNonEmptyString(key, rawValue) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    throw new Error(
      `Invalid value for "${key}": expected a non-empty string, got ${JSON.stringify(rawValue)}.`,
    );
  }
  return rawValue;
}

function coerceTopLevelValue(key, rawValue) {
  if (BOOLEAN_KEYS.has(key)) return coerceBoolean(key, rawValue);

  if (INTEGER_KEYS.has(key)) {
    if (key === "defaultContextLimit") {
      return coerceInteger(key, rawValue, { min: 1 });
    }
    if (key === "cooldownSteps") {
      return coerceInteger(key, rawValue, { min: 0 });
    }
    if (key === "bloatAlertTokens") {
      return coerceInteger(key, rawValue, { min: 0 });
    }
    return coerceInteger(key, rawValue, { min: 10, max: 98 });
  }

  if (hasOwn(ENUMS, key)) return coerceEnum(key, rawValue, ENUMS[key]);
  if (key === "handoffFile") return coerceNonEmptyString(key, rawValue);

  throw new Error(`Config key "${key}" is not writable.`);
}

function coerceCliValue(field, rawValue) {
  const key = `cliAutoCompact.${field}`;
  if (CLI_BOOLEAN_FIELDS.has(field)) return coerceBoolean(key, rawValue);
  if (CLI_INTEGER_FIELDS.has(field)) {
    return coerceInteger(key, rawValue, {
      min: field === "delayMs" ? 0 : 1,
    });
  }
  if (hasOwn(CLI_ENUMS, field)) {
    return coerceEnum(key, rawValue, CLI_ENUMS[field]);
  }
  if (field === "resumePrompt") return coerceNonEmptyString(key, rawValue);
  throw new Error(`cliAutoCompact.${field} is not writable.`);
}

function coerceAutoContinueValue(field, rawValue) {
  const key = `autoContinue.${field}`;
  if (AUTO_CONTINUE_BOOLEAN_FIELDS.has(field)) {
    return coerceBoolean(key, rawValue);
  }
  if (AUTO_CONTINUE_INTEGER_FIELDS.has(field)) {
    return coerceInteger(key, rawValue, AUTO_CONTINUE_INTEGER_LIMITS[field]);
  }
  throw new Error(`autoContinue.${field} is not writable.`);
}

function coerceConfigValue(parsed, rawValue) {
  if (parsed.kind === "model") {
    const value = parseLimitValue(rawValue);
    if (value === null) {
      throw new Error(
        `Invalid value for "${parsed.label}": expected a positive token count (for example 512000 or "512K"), got ${JSON.stringify(rawValue)}.`,
      );
    }
    return value;
  }
  if (parsed.kind === "cli") return coerceCliValue(parsed.field, rawValue);
  if (parsed.kind === "autoContinue") {
    return coerceAutoContinueValue(parsed.field, rawValue);
  }
  return coerceTopLevelValue(parsed.root, rawValue);
}

function assignConfigValue(draft, parsed, value) {
  if (parsed.kind === "model") {
    if (!isPlainObject(draft.modelContextLimits)) {
      draft.modelContextLimits = {};
    }
    draft.modelContextLimits[parsed.pattern] = value;
    return;
  }
  if (parsed.kind === "cli") {
    if (!isPlainObject(draft.cliAutoCompact)) {
      draft.cliAutoCompact = {};
    }
    draft.cliAutoCompact[parsed.field] = value;
    return;
  }
  if (parsed.kind === "autoContinue") {
    if (!isPlainObject(draft.autoContinue)) {
      draft.autoContinue = {};
    }
    draft.autoContinue[parsed.field] = value;
    return;
  }
  draft[parsed.root] = value;
}

export function setConfigValue({
  dataDir,
  cwd,
  workspace = false,
  key,
  rawValue,
} = {}) {
  const parsed = parseConfigKey(key);
  const paths = getConfigPaths({ dataDir, cwd });
  const targetPath = workspace ? paths.workspacePath : paths.globalPath;

  if (!targetPath) {
    throw new Error(
      'Cannot write workspace config: a cwd is required when workspace: true.',
    );
  }

  const globalDraft = readRawConfigObject(paths.globalPath);
  const workspaceDraft = paths.workspacePath
    ? readRawConfigObject(paths.workspacePath)
    : {};
  const draft = workspace ? workspaceDraft : globalDraft;
  const baseConfig = workspace
    ? mergeConfigLayers(DEFAULT_CONFIG, globalDraft, workspaceDraft)
    : mergeConfigLayers(DEFAULT_CONFIG, globalDraft);

  const value = coerceConfigValue(parsed, rawValue);
  const adjusted = [];

  if (parsed.kind === "top" && parsed.root === "handoffPercent") {
    if (value <= 10 || value >= 98) {
      throw new Error(
        `Invalid value for "handoffPercent": expected an integer between 11 and 97 so that 10 <= warnPercent < handoffPercent < hardStopPercent <= 98, got ${value}.`,
      );
    }
  }

  assignConfigValue(draft, parsed, value);

  if (parsed.kind === "top" && parsed.root === "handoffPercent") {
    const currentWarn = Number.isInteger(baseConfig.warnPercent)
      ? baseConfig.warnPercent
      : DEFAULT_CONFIG.warnPercent;
    const currentHard = Number.isInteger(baseConfig.hardStopPercent)
      ? baseConfig.hardStopPercent
      : DEFAULT_CONFIG.hardStopPercent;

    if (currentWarn >= value) {
      const nextWarn = Math.max(10, value - 10);
      draft.warnPercent = nextWarn;
      adjusted.push(`warnPercent: ${currentWarn} -> ${nextWarn}`);
    }
    if (currentHard <= value) {
      const nextHard = Math.min(98, value + 10);
      draft.hardStopPercent = nextHard;
      adjusted.push(`hardStopPercent: ${currentHard} -> ${nextHard}`);
    }
  }

  const scopeConfig = workspace
    ? mergeConfigLayers(DEFAULT_CONFIG, globalDraft, workspaceDraft)
    : mergeConfigLayers(DEFAULT_CONFIG, globalDraft);
  const validation = validateConfig(scopeConfig);
  if (!validation.valid) {
    throw new Error(
      `Invalid configuration for "${parsed.label}": ${validation.errors.join("; ")}`,
    );
  }

  writeJsonAtomic(targetPath, draft);
  const effective = loadConfig({ dataDir, cwd });

  return {
    config: effective.config,
    writtenPath: targetPath,
    adjusted,
  };
}

export function resetConfig({ dataDir, cwd, workspace = false } = {}) {
  const paths = getConfigPaths({ dataDir, cwd });
  const targetPath = workspace ? paths.workspacePath : paths.globalPath;

  if (!targetPath) {
    throw new Error(
      'Cannot reset workspace config: a cwd is required when workspace: true.',
    );
  }

  fs.rmSync(targetPath, { force: true });
  return { writtenPath: targetPath };
}

/* ------------------------------------------------------------------ */
/* Model pattern matching                                              */
/* ------------------------------------------------------------------ */

function normalizeModelName(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/^model:/, "")
    .replace(/^models\//, "");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wildcardToRegExp(pattern) {
  const body = pattern.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${body}$`, "i");
}

export function matchModelPattern(model, patterns) {
  if (typeof model !== "string" || !model.trim() || !isPlainObject(patterns)) {
    return null;
  }

  const target = normalizeModelName(model);
  let best = null;

  for (const [rawPattern, rawValue] of Object.entries(patterns)) {
    if (FORBIDDEN_KEYS.has(rawPattern)) continue;
    const value = parseLimitValue(rawValue);
    if (value === null) continue;
    const pattern = normalizeModelName(rawPattern);
    if (!pattern) continue;

    if (!pattern.includes("*")) {
      if (pattern === target) return value;
      continue;
    }

    if (!wildcardToRegExp(pattern).test(target)) continue;

    const literalCount = [...pattern].filter((char) => char !== "*").length;
    const wildcardCount = [...pattern].filter((char) => char === "*").length;

    const candidate = {
      value,
      literalCount,
      wildcardCount,
      length: pattern.length,
    };

    if (
      !best ||
      candidate.literalCount > best.literalCount ||
      (candidate.literalCount === best.literalCount &&
        candidate.wildcardCount < best.wildcardCount) ||
      (candidate.literalCount === best.literalCount &&
        candidate.wildcardCount === best.wildcardCount &&
        candidate.length > best.length)
    ) {
      best = candidate;
    }
  }

  return best ? best.value : null;
}

/* ------------------------------------------------------------------ */
/* Best-effort usage-monitor settings reader                           */
/* ------------------------------------------------------------------ */

function findModelContextWindows(root) {
  if (!root || typeof root !== "object") return null;
  const queue = [{ value: root, depth: 0 }];
  const seen = new Set();

  while (queue.length > 0) {
    const { value, depth } = queue.shift();
    if (!value || typeof value !== "object" || seen.has(value) || depth > 5) {
      continue;
    }
    seen.add(value);

    if (
      !Array.isArray(value) &&
      hasOwn(value, "modelContextWindows") &&
      value.modelContextWindows &&
      typeof value.modelContextWindows === "object"
    ) {
      return value.modelContextWindows;
    }

    if (depth >= 5) continue;
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const child = value[key];
      if (child && typeof child === "object") {
        queue.push({ value: child, depth: depth + 1 });
      }
    }
  }

  return null;
}

function extractContextWindow(value, depth = 0) {
  if (depth > 3) return null;
  if (typeof value === "number" || typeof value === "string") {
    return parseLimitValue(value);
  }
  if (!isPlainObject(value)) return null;

  const fields = [
    "contextWindow",
    "context_window",
    "contextLimit",
    "context_limit",
    "contextLength",
    "context_length",
    "maxTokens",
    "max_tokens",
    "tokens",
    "limit",
    "window",
    "value",
  ];
  for (const field of fields) {
    if (!hasOwn(value, field)) continue;
    const parsed = extractContextWindow(value[field], depth + 1);
    if (parsed !== null) return parsed;
  }
  return null;
}

function normalizeUsageMonitorKey(rawKey) {
  let key = String(rawKey).trim().toLowerCase();
  let hadModelPrefix = false;
  if (key.startsWith("model:")) {
    key = key.slice("model:".length).trim();
    hadModelPrefix = true;
  } else if (key.startsWith("models/")) {
    key = key.slice("models/".length).trim();
    hadModelPrefix = true;
  }
  if (!key) return [];
  if (key.includes("*") || !hadModelPrefix) return [key];
  return [key, `${key}-*`];
}

function addUsageMonitorWindows(windows, limits) {
  if (Array.isArray(windows)) {
    for (const entry of windows) {
      if (!isPlainObject(entry)) continue;
      const rawKey =
        entry.model ??
        entry.modelId ??
        entry.model_id ??
        entry.modelName ??
        entry.id ??
        entry.name;
      if (typeof rawKey !== "string") continue;
      const parsed = extractContextWindow(entry);
      if (parsed === null) continue;
      for (const key of normalizeUsageMonitorKey(rawKey)) limits[key] = parsed;
    }
    return;
  }

  if (!isPlainObject(windows)) return;
  for (const [rawKey, entry] of Object.entries(windows)) {
    if (FORBIDDEN_KEYS.has(rawKey)) continue;
    const parsed = extractContextWindow(entry);
    if (parsed === null) continue;
    for (const key of normalizeUsageMonitorKey(rawKey)) limits[key] = parsed;
  }
}

function normalizeUsageMonitorPaths(usageMonitorPaths) {
  if (usageMonitorPaths === undefined || usageMonitorPaths === null) {
    return getDefaultUsageMonitorPaths();
  }
  if (typeof usageMonitorPaths === "string") return [usageMonitorPaths];
  if (Array.isArray(usageMonitorPaths)) {
    return usageMonitorPaths.filter((entry) => typeof entry === "string");
  }
  return [];
}

/**
 * Read model token windows from usage-monitor settings.
 * Read-only and best-effort: missing/malformed files are silently ignored.
 *
 * @param {string|string[]} [usageMonitorPaths]
 * @returns {Record<string, number>}
 */
export function readUsageMonitorLimits(usageMonitorPaths) {
  const limits = {};

  for (const filePath of normalizeUsageMonitorPaths(usageMonitorPaths)) {
    const read = readJsonDocument(filePath);
    if (!read.exists || read.error || !isPlainObject(read.value)) continue;
    const windows = findModelContextWindows(read.value);
    if (!windows) continue;
    addUsageMonitorWindows(windows, limits);
  }

  return limits;
}

/* ------------------------------------------------------------------ */
/* Model context-limit resolution                                      */
/* ------------------------------------------------------------------ */

function extractOverrideMap(overrides) {
  if (!isPlainObject(overrides)) return null;
  if (isPlainObject(overrides.modelContextLimits)) {
    return overrides.modelContextLimits;
  }
  // A config-shaped object without modelContextLimits has no overrides.
  if (Object.keys(overrides).some((key) => TOP_LEVEL_KEYS.has(key))) {
    return null;
  }
  return overrides;
}

export function resolveModelContextLimit(model, config, opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const effectiveConfig = isPlainObject(config) ? config : DEFAULT_CONFIG;
  const fallbackLimit =
    parseLimitValue(effectiveConfig.defaultContextLimit) ??
    DEFAULT_CONFIG.defaultContextLimit;

  if (typeof model !== "string" || !model.trim()) {
    return { limit: fallbackLimit, source: "default" };
  }

  const workspaceOverrides = extractOverrideMap(
    options.workspaceOverrides ?? effectiveConfig.workspaceModelContextLimits,
  );
  if (workspaceOverrides) {
    const limit = matchModelPattern(model, workspaceOverrides);
    if (limit !== null) return { limit, source: "workspace" };
  }

  const globalOverrides = extractOverrideMap(
    options.globalOverrides ?? effectiveConfig.globalModelContextLimits,
  );
  if (globalOverrides) {
    const limit = matchModelPattern(model, globalOverrides);
    if (limit !== null) return { limit, source: "global" };
  }

  if (effectiveConfig.readUsageMonitorLimits !== false) {
    let usageMonitorLimits = options.usageMonitorLimits;
    if (usageMonitorLimits === undefined) {
      usageMonitorLimits = effectiveConfig.usageMonitorLimits;
    }
    if (usageMonitorLimits === undefined) {
      usageMonitorLimits = readUsageMonitorLimits(options.usageMonitorPaths);
    }
    if (isPlainObject(usageMonitorLimits)) {
      const limit = matchModelPattern(model, usageMonitorLimits);
      if (limit !== null) return { limit, source: "usage-monitor" };
    }
  }

  if (isPlainObject(effectiveConfig.modelContextLimits)) {
    const limit = matchModelPattern(
      model,
      effectiveConfig.modelContextLimits,
    );
    if (limit !== null) return { limit, source: "builtin" };
  }

  return { limit: fallbackLimit, source: "default" };
}
