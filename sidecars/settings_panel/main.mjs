/**
 * Auto Handoff Settings sidecar backend.
 *
 * Pure Node.js >=18 ESM. The only Antigravity dependency is imported
 * dynamically inside the real CLI entrypoint, so unit tests can import
 * `createSettingsBackend` without `sidecar_sdk` being installed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  getConfigPaths,
  loadConfig,
  validateConfig,
  resetConfig,
  resolveModelContextLimit,
} from "../../scripts/lib/config.mjs";
import {
  detectSurface,
  resolveReadableTranscriptPath,
  readTranscriptMetrics,
} from "../../scripts/lib/transcript.mjs";
import {
  createInitialState,
  getStatePath,
  loadState,
  resolveHandoffPath,
  saveState,
} from "../../scripts/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const NO_STORE_HEADERS = Object.freeze({
  "Cache-Control": "no-store, no-cache, must-revalidate",
});

const STATIC_ASSETS = new Map([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8" }],
  [
    "/index.html",
    { file: "index.html", contentType: "text/html; charset=utf-8" },
  ],
  ["/styles.css", { file: "styles.css", contentType: "text/css; charset=utf-8" }],
  [
    "/app.js",
    { file: "app.js", contentType: "application/javascript; charset=utf-8" },
  ],
]);

const API_PATHS = Object.freeze([
  "/api/state",
  "/api/save",
  "/api/reset",
  "/api/arm",
]);

const TOP_LEVEL_CONFIG_KEYS = new Set([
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

const AUTO_CONTINUE_CONFIG_KEYS = new Set([
  "instantResumeAfterCompact",
  "afkSuccessor",
  "maxSuccessorChain",
  "untilDone",
  "maxAutoContinues",
]);

const CLI_CONFIG_KEYS = new Set([
  "enabled",
  "delayMs",
  "compactTimeoutSec",
  "resumeTimeoutSec",
  "maxConsecutiveAutoCompacts",
  "resumeMode",
  "allowInteractiveTui",
  "resumePrompt",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Response shape compatible with `sidecar_sdk`'s Response. The real
 * entrypoint injects the SDK class; tests use this fallback.
 */
class FallbackResponse {
  constructor(body, { contentType = "text/plain", status = 200, headers } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toFiniteNumber(value, fallback = 0) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function readConversationId(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sanitizeConversationSegment(conversationId) {
  let safe = String(conversationId ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .slice(0, 120);

  if (!safe || safe === "." || safe === "..") safe = "unknown";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `_${safe}`;
  return safe;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const clone = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      clone[key] = cloneValue(entry);
    }
    return clone;
  }
  return value;
}

function mergeInto(target, source) {
  if (!isPlainObject(source)) return target;
  for (const [key, value] of Object.entries(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (isPlainObject(value)) {
      if (!isPlainObject(target[key])) target[key] = {};
      mergeInto(target[key], value);
    } else {
      target[key] = cloneValue(value);
    }
  }
  return target;
}

function buildConfigCandidate(partial, existingRaw) {
  const candidate = cloneValue(DEFAULT_CONFIG);
  mergeInto(candidate, existingRaw);
  mergeInto(candidate, partial);

  // The model-limit map is edited as a whole in the settings UI, so a supplied
  // map replaces the previous one instead of leaking removed patterns back in.
  if (Object.prototype.hasOwnProperty.call(partial, "modelContextLimits")) {
    candidate.modelContextLimits = cloneValue(partial.modelContextLimits);
  }

  return candidate;
}

function collectUnknownConfigKeys(config) {
  const errors = [];

  for (const key of Object.keys(config)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push(`Invalid config key "${key}".`);
    } else if (!TOP_LEVEL_CONFIG_KEYS.has(key)) {
      errors.push(`Unknown config key "${key}".`);
    }
  }

  if (isPlainObject(config.cliAutoCompact)) {
    for (const key of Object.keys(config.cliAutoCompact)) {
      if (FORBIDDEN_KEYS.has(key)) {
        errors.push(`Invalid cliAutoCompact key "${key}".`);
      } else if (!CLI_CONFIG_KEYS.has(key)) {
        errors.push(`Unknown cliAutoCompact key "${key}".`);
      }
    }
  }

  if (isPlainObject(config.modelContextLimits)) {
    for (const pattern of Object.keys(config.modelContextLimits)) {
      if (FORBIDDEN_KEYS.has(pattern)) {
        errors.push(`Invalid model pattern "${pattern}".`);
      }
    }
  }

  if (isPlainObject(config.autoContinue)) {
    for (const key of Object.keys(config.autoContinue)) {
      if (FORBIDDEN_KEYS.has(key)) {
        errors.push(`Invalid autoContinue key "${key}".`);
      } else if (!AUTO_CONTINUE_CONFIG_KEYS.has(key)) {
        errors.push(`Unknown autoContinue key "${key}".`);
      }
    }
  }

  return errors;
}

function readConfigObject(filePath) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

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
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Path discovery                                                      */
/* ------------------------------------------------------------------ */

function resolveHomeDir(options) {
  return path.resolve(
    typeof options.homeDir === "string" && options.homeDir.trim()
      ? options.homeDir
      : os.homedir(),
  );
}

function resolveCanonicalDataDir(options, home) {
  if (typeof options.dataDir === "string" && options.dataDir.trim()) {
    return path.resolve(options.dataDir);
  }
  return path.join(
    home,
    ".gemini",
    "config",
    "plugin-data",
    "auto-handoff",
  );
}

function getSurfaceRoots(home) {
  return [
    { surface: "desktop", root: path.join(home, ".gemini", "antigravity") },
    {
      surface: "cli",
      root: path.join(home, ".gemini", "antigravity-cli"),
    },
  ];
}

function getSurfaceStateDataDirs(home) {
  return getSurfaceRoots(home).map(({ surface, root }) => ({
    surface,
    dataDir: path.join(root, "plugin_data", "auto-handoff"),
  }));
}

function getSurfaceRoot(home, surface) {
  const entries = getSurfaceRoots(home);
  return (
    entries.find((entry) => entry.surface === surface)?.root ?? entries[0].root
  );
}

function deriveArtifactDirectory(transcriptPath) {
  const logsDir = path.dirname(path.resolve(transcriptPath));
  const generatedDir = path.dirname(logsDir);
  return path.basename(generatedDir).toLowerCase() === ".system_generated"
    ? path.dirname(generatedDir)
    : path.dirname(path.resolve(transcriptPath));
}

function discoverTranscript({ conversationId, home, explicitPath }) {
  const candidates = [];

  if (typeof explicitPath === "string" && explicitPath.trim()) {
    candidates.push({
      transcriptPath: path.resolve(explicitPath),
      surface: detectSurface(explicitPath),
      brainDir: deriveArtifactDirectory(explicitPath),
    });
  }

  if (conversationId) {
    const segment = sanitizeConversationSegment(conversationId);
    for (const { surface, root } of getSurfaceRoots(home)) {
      const brainDir = path.join(root, "brain", segment);
      candidates.push({
        transcriptPath: path.join(
          brainDir,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        surface,
        brainDir,
      });
    }
  }

  for (const candidate of candidates) {
    const readablePath = resolveReadableTranscriptPath(candidate.transcriptPath);
    if (!readablePath) continue;

    const detected = detectSurface(readablePath);
    return {
      path: readablePath,
      surface: detected === "unknown" ? candidate.surface : detected,
      brainDir: candidate.brainDir ?? deriveArtifactDirectory(readablePath),
      metrics: readTranscriptMetrics(readablePath),
    };
  }

  return null;
}

function getStateCandidates(options, home) {
  const candidates = [];
  const seen = new Set();

  const push = (dataDir, surface, preferred) => {
    const resolved = path.resolve(dataDir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({ dataDir: resolved, surface, preferred });
  };

  if (typeof options.stateDataDir === "string" && options.stateDataDir.trim()) {
    push(options.stateDataDir, null, true);
  }
  if (typeof options.dataDir === "string" && options.dataDir.trim()) {
    push(options.dataDir, null, true);
  }
  for (const { surface, dataDir } of getSurfaceStateDataDirs(home)) {
    push(dataDir, surface, false);
  }

  return candidates;
}

function resolveStateLocation({
  conversationId,
  options,
  home,
  transcriptSurface,
}) {
  const candidates = getStateCandidates(options, home);

  if (!conversationId) {
    return { ...candidates[0], exists: false, statePath: "" };
  }

  const checked = candidates.map((candidate) => {
    const statePath = getStatePath(candidate.dataDir, conversationId);
    try {
      const stat = fs.statSync(statePath);
      return {
        ...candidate,
        exists: stat.isFile(),
        mtimeMs: stat.mtimeMs,
        statePath,
      };
    } catch {
      return { ...candidate, exists: false, mtimeMs: 0, statePath };
    }
  });

  const existing = checked.filter((candidate) => candidate.exists);
  if (existing.length > 0) {
    // Explicit dataDir/stateDataDir keeps tests and tools strictly isolated.
    for (const candidate of checked) {
      if (candidate.preferred && candidate.exists) return candidate;
    }
    if (transcriptSurface && transcriptSurface !== "unknown") {
      const match = existing.find(
        (candidate) => candidate.surface === transcriptSurface,
      );
      if (match) return match;
    }
    existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return existing[0];
  }

  for (const candidate of checked) {
    if (candidate.preferred) return candidate;
  }
  if (transcriptSurface && transcriptSurface !== "unknown") {
    const match = checked.find(
      (candidate) => candidate.surface === transcriptSurface,
    );
    if (match) return match;
  }
  return checked[0];
}

/* ------------------------------------------------------------------ */
/* Snapshot building                                                   */
/* ------------------------------------------------------------------ */

function readSessionSnapshot({ conversationId, config, options, home, transcript }) {
  const stateLocation = resolveStateLocation({
    conversationId,
    options,
    home,
    transcriptSurface: transcript?.surface,
  });
  const state = conversationId
    ? loadState(stateLocation.dataDir, conversationId)
    : createInitialState("", "unknown");

  const metrics = transcript?.metrics ?? null;
  const lastMetrics = isPlainObject(state.lastMetrics) ? state.lastMetrics : {};
  const model = firstNonEmptyString(metrics?.model, lastMetrics.model);
  const usedTokens = metrics
    ? toFiniteNumber(metrics.usedTokens, 0)
    : toFiniteNumber(lastMetrics.usedTokens, 0);

  const resolvedLimit = resolveModelContextLimit(model, config, {
    usageMonitorPaths: options.usageMonitorPaths,
  });
  const limitTokens =
    resolvedLimit &&
    Number.isFinite(resolvedLimit.limit) &&
    resolvedLimit.limit > 0
      ? resolvedLimit.limit
      : toFiniteNumber(
          config.defaultContextLimit,
          DEFAULT_CONFIG.defaultContextLimit,
        );
  const percent = limitTokens > 0 ? (usedTokens / limitTokens) * 100 : 0;

  const burnRatePerTurn = Math.max(
    0,
    Math.round(toFiniteNumber(metrics?.burnRatePerTurn, 0)),
  );
  const handoffPercent = toFiniteNumber(
    config.handoffPercent,
    DEFAULT_CONFIG.handoffPercent,
  );
  const estTurnsToHandoff =
    burnRatePerTurn > 0
      ? Math.max(
          0,
          Math.ceil(
            (limitTokens * (handoffPercent / 100) - usedTokens) / burnRatePerTurn,
          ),
        )
      : null;

  const stateSurface = firstNonEmptyString(state.surface);
  const surface =
    transcript && transcript.surface !== "unknown"
      ? transcript.surface
      : stateSurface || "unknown";

  let handoffPath = "";
  if (conversationId) {
    const brainDir =
      transcript?.brainDir ??
      path.join(
        getSurfaceRoot(home, stateSurface || surface),
        "brain",
        sanitizeConversationSegment(conversationId),
      );
    handoffPath =
      firstNonEmptyString(state.handoffPath) ||
      resolveHandoffPath({
        handoffFile: config.handoffFile,
        artifactDirectoryPath: brainDir,
        cwd: options.cwd || process.cwd(),
      });
  }

  return {
    stateLocation,
    state,
    session: {
      conversationId,
      surface,
      phase: state.phase,
      cycle: toFiniteNumber(state.cycle, 0),
      model,
      usedTokens,
      limitTokens,
      limitSource:
        resolvedLimit && typeof resolvedLimit.source === "string"
          ? resolvedLimit.source
          : "default",
      percent,
      burnRatePerTurn,
      estTurnsToHandoff,
      handoffPath,
      handoffExists: Boolean(handoffPath) && isFile(handoffPath),
      lastWorkerResult: state.lastWorkerResult ?? null,
      lastSuccessorResult: state.lastSuccessorResult ?? null,
    },
  };
}

function buildStatePayload({ conversationId, options, home, configPath, loaded }) {
  const transcript = discoverTranscript({
    conversationId,
    home,
    explicitPath: options.transcriptPath,
  });
  const snapshot = readSessionSnapshot({
    conversationId,
    config: loaded.config,
    options,
    home,
    transcript,
  });

  const warnings = Array.isArray(loaded.warnings) ? [...loaded.warnings] : [];
  if (!conversationId) {
    warnings.push(
      "No active conversation; showing shared settings and an idle session.",
    );
  } else if (!transcript) {
    warnings.push(
      `No readable transcript found for conversation ${conversationId}.`,
    );
  }

  return {
    config: loaded.config,
    defaults: DEFAULT_CONFIG,
    sources: loaded.sources,
    warnings,
    configPath,
    session: snapshot.session,
  };
}

/* ------------------------------------------------------------------ */
/* Backend factory                                                     */
/* ------------------------------------------------------------------ */

/**
 * Create the testable sidecar backend.
 *
 * @param {{
 *   dataDir?: string,
 *   stateDataDir?: string,
 *   homeDir?: string,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   usageMonitorPaths?: string[],
 *   transcriptPath?: string,
 *   now?: () => number,
 *   Response?: new (body: unknown, init?: object) => object,
 * }} [options]
 */
export function createSettingsBackend(options = {}) {
  const ResponseClass =
    typeof options.Response === "function" ? options.Response : FallbackResponse;

  const home = resolveHomeDir(options);
  const canonicalDataDir = resolveCanonicalDataDir(options, home);
  const configPath = getConfigPaths({ dataDir: canonicalDataDir }).globalPath;

  function jsonResponse(payload, status = 200) {
    return new ResponseClass(JSON.stringify(payload), {
      status,
      contentType: "application/json; charset=utf-8",
      headers: NO_STORE_HEADERS,
    });
  }

  function loadSharedConfig() {
    return loadConfig({
      dataDir: canonicalDataDir,
      usageMonitorPaths: options.usageMonitorPaths,
    });
  }

  function currentPayload(conversationId) {
    return buildStatePayload({
      conversationId,
      options,
      home,
      configPath,
      loaded: loadSharedConfig(),
    });
  }

  async function readStatic(pathname) {
    const asset = STATIC_ASSETS.get(pathname);
    if (!asset) {
      return new ResponseClass("Not Found", {
        status: 404,
        contentType: "text/plain; charset=utf-8",
        headers: NO_STORE_HEADERS,
      });
    }

    try {
      const body = await fs.promises.readFile(
        path.join(__dirname, asset.file),
        "utf8",
      );
      return new ResponseClass(body, {
        status: 200,
        contentType: asset.contentType,
        headers: NO_STORE_HEADERS,
      });
    } catch {
      return new ResponseClass("Not Found", {
        status: 404,
        contentType: "text/plain; charset=utf-8",
        headers: NO_STORE_HEADERS,
      });
    }
  }

  async function handleApi(pathname, method = "POST", rawData = {}) {
    if (String(method).toUpperCase() !== "POST") {
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    const data = isPlainObject(rawData) ? rawData : {};

    try {
      switch (pathname) {
        case "/api/state": {
          return jsonResponse(
            currentPayload(readConversationId(data.conversationId)),
            200,
          );
        }

        case "/api/save": {
          if (!isPlainObject(data.config)) {
            return jsonResponse(
              {
                error: "config must be a JSON object.",
                errors: ["config must be a JSON object."],
              },
              400,
            );
          }

          const candidate = buildConfigCandidate(
            data.config,
            readConfigObject(configPath),
          );
          const errors = [
            ...collectUnknownConfigKeys(data.config),
            ...validateConfig(candidate).errors,
          ];

          if (errors.length > 0) {
            return jsonResponse(
              { error: "Invalid configuration.", errors },
              400,
            );
          }

          writeJsonAtomic(configPath, candidate);
          return jsonResponse(
            currentPayload(readConversationId(data.conversationId)),
            200,
          );
        }

        case "/api/reset": {
          resetConfig({ dataDir: canonicalDataDir });
          return jsonResponse(
            currentPayload(readConversationId(data.conversationId)),
            200,
          );
        }

        case "/api/arm": {
          const conversationId = readConversationId(data.conversationId);
          if (!conversationId) {
            return jsonResponse(
              {
                error: "conversationId is required.",
                errors: ["conversationId is required."],
              },
              400,
            );
          }

          const transcript = discoverTranscript({
            conversationId,
            home,
            explicitPath: options.transcriptPath,
          });
          const stateLocation = resolveStateLocation({
            conversationId,
            options,
            home,
            transcriptSurface: transcript?.surface,
          });
          const state = loadState(stateLocation.dataDir, conversationId);

          state.conversationId = conversationId;
          if (
            transcript &&
            transcript.surface !== "unknown" &&
            (!state.surface || state.surface === "unknown")
          ) {
            state.surface = transcript.surface;
          }
          if (
            typeof data.handoffPath === "string" &&
            data.handoffPath.trim()
          ) {
            state.handoffPath = data.handoffPath.trim();
          }

          const nowValue =
            typeof options.now === "function" ? options.now() : Date.now();
          state.phase = "AWAITING_COMPACT";
          state.handoffWrittenAt = Number.isFinite(nowValue)
            ? nowValue
            : Date.now();

          saveState(stateLocation.dataDir, state);
          return jsonResponse(currentPayload(conversationId), 200);
        }

        default:
          return jsonResponse({ error: `Unknown endpoint: ${pathname}` }, 404);
      }
    } catch (error) {
      return jsonResponse(
        { error: error?.message ?? String(error) },
        500,
      );
    }
  }

  return { readStatic, handleApi };
}

/* ------------------------------------------------------------------ */
/* Sidecar host entrypoint                                             */
/* ------------------------------------------------------------------ */

function isMainEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  const { SidecarApp, Response } = await import("sidecar_sdk");
  const backend = createSettingsBackend({ Response });
  const app = new SidecarApp();

  for (const route of STATIC_ASSETS.keys()) {
    app.page(route, () => backend.readStatic(route));
  }
  for (const apiPath of API_PATHS) {
    app.api(
      apiPath,
      (data) => backend.handleApi(apiPath, "POST", data),
      "POST",
    );
  }

  await app.run();
}
