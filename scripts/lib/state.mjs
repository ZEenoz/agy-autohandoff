/**
 * Auto Handoff state: atomic per-conversation persistence, HANDOFF.md path
 * resolution, ownership/freshness inspection, fallback synthesis, and a
 * capped NDJSON diagnostics log.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

import fs from "node:fs";
import path from "node:path";

const STATE_DIR_NAME = "state";
const LOG_DIR_NAME = "logs";
const LOG_FILE_NAME = "auto-handoff.log";
const MAX_LOG_BYTES = 262144;
const MAX_HANDOFF_CONTENT_BYTES = 12288;
const TRUNCATION_NOTE =
  "\n\n<!-- auto-handoff: HANDOFF.md truncated to 12 KB for injection. -->";
const OWNERSHIP_HEADER_RE =
  /<!--\s*auto-handoff:\s*conversationId=([^\s]+)\s+cycle=(\d+)(?:\s+chainDepth=(\d+))?\s*-->/;
const OWNERSHIP_MARKER_RE = /<!--\s*auto-handoff:/;

const VALID_PHASES = new Set(["IDLE", "WARNED", "HANDOFF_REQUESTED", "AWAITING_COMPACT"]);

const NUMERIC_STATE_FIELDS = [
  "cycle",
  "consecutiveAutoCompacts",
  "lastCheckpointStep",
  "lastTriggerStep",
  "handoffRequestedAt",
  "handoffWrittenAt",
  "handoffWrittenStep",
  "rehydratedHandoffMtime",
  "handoffRetries",
  "peakTokensBeforeCompact",
  "cliSpawnedCycle",
  "rehydratedCheckpointStep",
  "lastSnapshotStep",
  "lastBloatWarnStep",
  "consecutiveAutoContinues",
  "successorSpawnedCycle",
];

let tempCounter = 0;

function atomicWriteUtf8(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${tempCounter++}`,
  );

  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8" });
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

function toFiniteNumber(value, fallback) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function toNonEmptyString(value, fallback = "") {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeConversationId(conversationId) {
  const raw = typeof conversationId === "string" ? conversationId : String(conversationId ?? "");
  let safe = raw
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .slice(0, 120);

  if (!safe || safe === "." || safe === "..") safe = "unknown";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `_${safe}`;
  return safe;
}

function isAbsolutePath(candidate) {
  return (
    path.isAbsolute(candidate) ||
    /^[A-Za-z]:[\\/]/.test(candidate) ||
    /^\\\\[^\\]/.test(candidate)
  );
}

function isStrictlyInside(filePath, directoryPath) {
  if (!directoryPath) return false;
  try {
    const relative = path.relative(path.resolve(directoryPath), path.resolve(filePath));
    return (
      relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  } catch {
    return false;
  }
}

function truncateUtf8(value, maxBytes) {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;

  const noteBytes = Buffer.byteLength(TRUNCATION_NOTE, "utf8");
  let end = Math.max(0, maxBytes - noteBytes);

  // Never split a multi-byte code point: drop a partial trailing sequence.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  while (end > 0 && (buffer[end - 1] & 0xc0) === 0xc0) end -= 1;

  return `${buffer.subarray(0, end).toString("utf8")}${TRUNCATION_NOTE}`;
}

function normalizeLastMetrics(raw) {
  const fallback = createInitialState("").lastMetrics;
  if (!isPlainObject(raw)) return fallback;

  return {
    model: toNonEmptyString(raw.model),
    usedTokens: toFiniteNumber(raw.usedTokens, fallback.usedTokens),
    limitTokens: toFiniteNumber(raw.limitTokens, fallback.limitTokens),
    percent: toFiniteNumber(raw.percent, fallback.percent),
    stepIndex: toFiniteNumber(raw.stepIndex, fallback.stepIndex),
  };
}

/**
 * Create a complete, schema-exact state object for a conversation.
 */
export function createInitialState(conversationId, surface = "unknown") {
  return {
    conversationId: typeof conversationId === "string" ? conversationId : String(conversationId ?? ""),
    surface: toNonEmptyString(surface, "unknown"),
    isSubagent: false,
    phase: "IDLE",
    cycle: 0,
    consecutiveAutoCompacts: 0,
    lastCheckpointStep: -1,
    lastTriggerStep: -1,
    handoffPath: "",
    handoffRequestedAt: 0,
    handoffWrittenAt: 0,
    handoffWrittenStep: -1,
    rehydratedHandoffMtime: 0,
    handoffRetries: 0,
    peakTokensBeforeCompact: 0,
    cliSpawnedCycle: -1,
    rehydratedCheckpointStep: -1,
    lastSnapshotStep: -1,
    workspaceSnapshot: null,
    lastBloatWarnStep: -1,
    consecutiveAutoContinues: 0,
    successorSpawnedCycle: -1,
    lastSuccessorResult: null,
    lastWorkerResult: null,
    lastMetrics: {
      model: "",
      usedTokens: 0,
      limitTokens: 256000,
      percent: 0,
      stepIndex: -1,
    },
  };
}

/**
 * Resolve the safe per-conversation state file path.
 */
export function getStatePath(dataDir, conversationId) {
  return path.join(dataDir, STATE_DIR_NAME, `${sanitizeConversationId(conversationId)}.json`);
}

/**
 * Load state, failing open to a fresh initial state for missing or corrupt files.
 * Partial-but-valid JSON is merged over defaults field by field.
 */
export function loadState(dataDir, conversationId) {
  const initial = createInitialState(conversationId);

  try {
    const raw = fs.readFileSync(getStatePath(dataDir, conversationId), "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return initial;

    const state = createInitialState(conversationId, toNonEmptyString(parsed.surface, initial.surface));
    state.isSubagent = parsed.isSubagent === true;
    state.phase = VALID_PHASES.has(parsed.phase) ? parsed.phase : initial.phase;
    state.handoffPath = toNonEmptyString(parsed.handoffPath);
    state.workspaceSnapshot = isPlainObject(parsed.workspaceSnapshot)
      ? parsed.workspaceSnapshot
      : null;
    state.lastSuccessorResult = isPlainObject(parsed.lastSuccessorResult)
      ? parsed.lastSuccessorResult
      : null;
    state.lastWorkerResult = isPlainObject(parsed.lastWorkerResult)
      ? parsed.lastWorkerResult
      : null;
    state.lastMetrics = normalizeLastMetrics(parsed.lastMetrics);

    for (const field of NUMERIC_STATE_FIELDS) {
      state[field] = toFiniteNumber(parsed[field], initial[field]);
    }

    return state;
  } catch {
    return initial;
  }
}

/**
 * Atomically persist state via a same-directory temp file + rename.
 */
export function saveState(dataDir, state) {
  atomicWriteUtf8(
    getStatePath(dataDir, state && state.conversationId),
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

/**
 * Resolve the HANDOFF.md path. "auto" prefers the conversation's artifact
 * directory, then falls back to <cwd>/.agents/HANDOFF.md.
 */
export function resolveHandoffPath({ handoffFile, artifactDirectoryPath, cwd } = {}) {
  const requested =
    typeof handoffFile === "string" && handoffFile.trim().length > 0
      ? handoffFile.trim()
      : "auto";
  const workingDir = toNonEmptyString(cwd, process.cwd());

  if (requested.toLowerCase() === "auto") {
    const artifacts = toNonEmptyString(
      typeof artifactDirectoryPath === "string" ? artifactDirectoryPath.trim() : "",
    );
    return artifacts
      ? path.join(artifacts, "HANDOFF.md")
      : path.join(workingDir, ".agents", "HANDOFF.md");
  }

  return isAbsolutePath(requested) ? requested : path.resolve(workingDir, requested);
}

/**
 * Inspect a HANDOFF.md for existence, ownership, cycle, and safely capped content.
 * Content larger than 12 KB is truncated on a UTF-8 boundary with a clear note.
 */
export function inspectHandoffFile(handoffPath, { conversationId, artifactDirectoryPath } = {}) {
  const missing = {
    exists: false,
    mtimeMs: 0,
    ownerMatches: false,
    content: "",
    cycle: null,
    chainDepth: null,
  };

  if (typeof handoffPath !== "string" || handoffPath.length === 0) return missing;

  let stat;
  let raw;
  try {
    stat = fs.statSync(handoffPath);
    if (!stat.isFile()) return missing;
    raw = fs.readFileSync(handoffPath, "utf8");
  } catch {
    return missing;
  }

  const headerMatch = OWNERSHIP_HEADER_RE.exec(raw);
  const hasHeader = headerMatch !== null;
  const hasHeaderMarker = OWNERSHIP_MARKER_RE.test(raw);

  let ownerMatches;
  let cycle = null;
  let chainDepth = null;
  if (hasHeader) {
    ownerMatches = headerMatch[1] === String(conversationId ?? "");
    cycle = Number.parseInt(headerMatch[2], 10);
    chainDepth =
      headerMatch[3] === undefined ? null : Number.parseInt(headerMatch[3], 10);
  } else if (hasHeaderMarker) {
    // A malformed ownership header is treated as foreign for safety.
    ownerMatches = false;
  } else {
    ownerMatches = isStrictlyInside(handoffPath, artifactDirectoryPath);
  }

  return {
    exists: true,
    mtimeMs: stat.mtimeMs,
    ownerMatches,
    content: truncateUtf8(raw, MAX_HANDOFF_CONTENT_BYTES),
    cycle,
    chainDepth,
  };
}

function formatTokens(value) {
  const number = Math.round(toFiniteNumber(value, 0));
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatPercent(value) {
  const number = toFiniteNumber(value, 0);
  return Number.isInteger(number) ? String(number) : number.toFixed(1);
}

function headerToken(value, fallback) {
  const token = toNonEmptyString(String(value ?? "")).replace(/\s+/g, "_").replace(/--/g, "_");
  return token.length > 0 ? token : fallback;
}

function buildFallbackBody({ conversationId, cycle, lastUserInput, metrics, cwd }) {
  const safeCycle = Number.isInteger(Number(cycle)) && Number(cycle) >= 0 ? Number(cycle) : 0;
  const usedTokens = toFiniteNumber(metrics && metrics.usedTokens, 0);
  const limitTokens = toFiniteNumber(metrics && metrics.limitTokens, 256000);
  const percent =
    metrics && Number.isFinite(Number(metrics.percent))
      ? Number(metrics.percent)
      : limitTokens > 0
        ? (usedTokens / limitTokens) * 100
        : 0;
  const recentInputs = Array.isArray(metrics && metrics.recentUserInputs)
    ? metrics.recentUserInputs.filter((item) => typeof item === "string" && item.trim()).slice(-5)
    : [];
  const summary = toNonEmptyString(metrics && metrics.lastModelSummary, "(not available)");
  const request = toNonEmptyString(lastUserInput, "(not available)");

  const metricLines = [
    `- Used: ${formatTokens(usedTokens)} / ${formatTokens(limitTokens)} tokens (${formatPercent(percent)}%)`,
  ];
  if (metrics) {
    metricLines.push(
      `- Input: ${formatTokens(metrics.inputTokens)}`,
      `- Cache read: ${formatTokens(metrics.cacheReadTokens)}`,
      `- Output: ${formatTokens(metrics.outputTokens)}`,
    );
  } else {
    metricLines.push("- Token details: not available");
  }

  return [
    `<!-- auto-handoff: conversationId=${headerToken(conversationId, "unknown")} cycle=${safeCycle} -->`,
    "",
    "# Handoff (auto-synthesized)",
    "",
    "> This handoff was auto-synthesized by the Auto Handoff plugin because the agent",
    "> did not write HANDOFF.md before the turn ended. Treat it as a safety checkpoint.",
    "",
    "## Goal",
    "Continue the current task after context compaction without repeating completed work.",
    "",
    "## Completed",
    "- Not recorded automatically. Inspect the conversation and recent files before redoing work.",
    "",
    "## Modified Files & Key Lines",
    "- Not recorded automatically. Check the working tree before continuing.",
    "",
    "## Decisions & Constraints",
    "- Preserve the user's stated constraints and the existing project conventions.",
    "",
    "## Exact Next Step",
    `Continue from the last user request: ${request}`,
    "",
    "## Recent User Requests",
    ...(recentInputs.length > 0 ? recentInputs.map((item) => `- ${item}`) : ["- (not available)"]),
    "",
    "## Last Model Summary",
    summary,
    "",
    "## Token Metrics",
    ...metricLines,
    "",
    "## Working Directory",
    toNonEmptyString(cwd, "(not available)"),
    "",
    "## Verification Commands",
    "- Re-run the project checks that were in progress before compaction.",
    "",
  ].join("\n");
}

/**
 * Write a minimal, valid fallback HANDOFF.md atomically.
 */
export function synthesizeFallbackHandoff({
  handoffPath,
  conversationId,
  cycle = 0,
  lastUserInput = "",
  metrics = null,
  cwd = "",
} = {}) {
  if (typeof handoffPath !== "string" || handoffPath.length === 0) {
    throw new TypeError("handoffPath is required to synthesize a fallback handoff");
  }

  const body = buildFallbackBody({ conversationId, cycle, lastUserInput, metrics, cwd });
  atomicWriteUtf8(handoffPath, body);
  return { writtenAt: Date.now() };
}

/**
 * Append one NDJSON diagnostics line, rotating the log once it exceeds 256 KB.
 * All failures are swallowed so diagnostics can never break a hook.
 */
export function appendLog(dataDir, entry) {
  try {
    if (typeof dataDir !== "string" || dataDir.length === 0) return;

    let line;
    try {
      line = JSON.stringify(entry);
    } catch {
      return;
    }
    if (typeof line !== "string") return;

    const logDir = path.join(dataDir, LOG_DIR_NAME);
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, LOG_FILE_NAME);

    try {
      const stat = fs.statSync(logPath);
      if (stat.size > MAX_LOG_BYTES) {
        const rotatedPath = `${logPath}.1`;
        try {
          fs.rmSync(rotatedPath, { force: true });
        } catch {
          // Ignore stale rotation cleanup failures.
        }
        try {
          fs.renameSync(logPath, rotatedPath);
        } catch {
          fs.writeFileSync(logPath, "", "utf8");
        }
      }
    } catch {
      // Log does not exist yet (or cannot be stat'ed); append will create it.
    }

    fs.appendFileSync(logPath, `${line}\n`, "utf8");
  } catch {
    // Diagnostics are best-effort only.
  }
}
