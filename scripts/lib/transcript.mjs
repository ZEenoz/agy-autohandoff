/**
 * Auto Handoff transcript helpers: surface detection, compact-sibling
 * resolution, subagent detection, and fast tail-reading of JSONL metrics.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

import fs from "node:fs";

const HEAD_BYTES = 4096;
const DEFAULT_TAIL_BYTES = 262144;
const MAX_WINDOW_BYTES = 4 * 1024 * 1024;
const MAX_RECENT_USER_INPUTS = 3;
const MAX_USER_INPUT_CHARS = 240;
const MAX_SUMMARY_CHARS = 300;
const MAX_FULL_RESPONSE_CHARS = 1200;
const MAX_BURN_RATE_SAMPLES = 5;

/**
 * Detect which Antigravity surface produced a transcript path.
 * Handles Windows backslashes, POSIX slashes, spaces, and mixed separators.
 */
export function detectSurface(transcriptPath) {
  if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
    return "unknown";
  }

  const segments = transcriptPath.split(/[\\/]+/).map((segment) => segment.toLowerCase());
  if (segments.includes("antigravity-cli")) return "cli";
  if (segments.includes("antigravity-ide")) return "ide";
  if (segments.includes("antigravity")) return "desktop";
  return "unknown";
}

function siblingPath(transcriptPath, fileName) {
  const trimmed = transcriptPath.replace(/[\\/]+$/, "");
  const separatorIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (separatorIndex === -1) return fileName;
  return `${trimmed.slice(0, separatorIndex + 1)}${fileName}`;
}

function isReadableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the transcript file to read, preferring the compact sibling
 * `transcript.jsonl` over `transcript_full.jsonl` when it is readable.
 */
export function resolveReadableTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
    return null;
  }

  const compact = siblingPath(transcriptPath, "transcript.jsonl");
  if (isReadableFile(compact)) return compact;

  const full = siblingPath(transcriptPath, "transcript_full.jsonl");
  if (isReadableFile(full)) return full;

  return isReadableFile(transcriptPath) ? transcriptPath : null;
}

function parseFirstLine(head) {
  for (const rawLine of head.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line) continue;

    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) return entry;
    } catch {
      // A truncated or corrupt first line cannot identify the conversation.
    }
    return null;
  }
  return null;
}

/**
 * Detect whether a transcript belongs to a spawned subagent.
 * Reads at most the first 4 KB (step 0) and fails open with null.
 */
export function detectIsSubagent(transcriptPath) {
  if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
    return null;
  }

  let fd = -1;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;

    const buffer = Buffer.allocUnsafe(Math.min(HEAD_BYTES, stat.size));
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return null;

    const entry = parseFirstLine(buffer.subarray(0, bytesRead).toString("utf8"));
    if (!entry) return null;

    return !(entry.source === "USER_EXPLICIT" || entry.type === "USER_INPUT");
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures.
      }
    }
  }
}

function readStepIndex(value) {
  const step = typeof value === "number" ? value : Number(value);
  return Number.isInteger(step) && step >= 0 ? step : null;
}

function readTokenCount(value) {
  const tokens = typeof value === "number" ? value : Number(value);
  return Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
}

function trimTo(value, maxChars) {
  return typeof value === "string" ? value.trim().slice(0, maxChars) : "";
}

function extractMetrics(text) {
  let latestPlanner = null;
  let latestStep = -1;
  let latestCheckpointStep = -1;
  const recentUserInputs = [];
  const plannerResponses = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Ignore malformed or still-flushing trailing lines.
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    const step = readStepIndex(entry.step_index);
    if (step !== null && step > latestStep) latestStep = step;

    if (entry.type === "CHECKPOINT" && step !== null && step > latestCheckpointStep) {
      latestCheckpointStep = step;
    }

    if (entry.type === "USER_INPUT" && typeof entry.content === "string") {
      recentUserInputs.push(trimTo(entry.content, MAX_USER_INPUT_CHARS));
    }

    if (entry.type === "PLANNER_RESPONSE") {
      const score = step === null ? -1 : step;
      if (!latestPlanner || score >= latestPlanner.score) {
        latestPlanner = { entry, score };
      }
      plannerResponses.push({
        step,
        usedTokens:
          readTokenCount(entry.input_tokens) +
          readTokenCount(entry.cache_read_tokens),
      });
    }
  }

  if (!latestPlanner) return null;

  const { entry, score: latestPlannerStep } = latestPlanner;
  const rawInputTokens = readTokenCount(entry.input_tokens);
  const rawCacheReadTokens = readTokenCount(entry.cache_read_tokens);
  const rawOutputTokens = readTokenCount(entry.output_tokens);
  const rawUsedTokens = rawInputTokens + rawCacheReadTokens;

  const awaitingPostCompactMetrics =
    latestCheckpointStep >= 0 && latestPlannerStep < latestCheckpointStep;

  let preCheckpointUsedTokens = 0;
  if (latestCheckpointStep >= 0) {
    let bestPreStep = -1;
    for (const response of plannerResponses) {
      if (response.step !== null && response.step < latestCheckpointStep) {
        if (response.step >= bestPreStep) {
          bestPreStep = response.step;
          preCheckpointUsedTokens = response.usedTokens;
        }
      }
    }
    if (awaitingPostCompactMetrics && preCheckpointUsedTokens === 0) {
      preCheckpointUsedTokens = rawUsedTokens;
    }
  }

  const inputTokens = awaitingPostCompactMetrics ? 0 : rawInputTokens;
  const cacheReadTokens = awaitingPostCompactMetrics ? 0 : rawCacheReadTokens;
  const outputTokens = awaitingPostCompactMetrics ? 0 : rawOutputTokens;
  const usedTokens = awaitingPostCompactMetrics ? 0 : rawUsedTokens;

  const postCheckpoint = plannerResponses
    .filter((response) => response.step !== null && response.step > latestCheckpointStep)
    .sort((a, b) => a.step - b.step);

  const deltas = [];
  for (let index = 1; index < postCheckpoint.length; index += 1) {
    deltas.push(postCheckpoint[index].usedTokens - postCheckpoint[index - 1].usedTokens);
  }

  const lastTurnDelta = deltas.length > 0 ? Math.max(0, deltas[deltas.length - 1]) : 0;

  const positiveDeltas = deltas
    .filter((delta) => delta > 0)
    .slice(-MAX_BURN_RATE_SAMPLES);
  const burnRatePerTurn =
    positiveDeltas.length > 0
      ? Math.round(
          positiveDeltas.reduce((total, delta) => total + delta, 0) /
            positiveDeltas.length,
        )
      : 0;

  return {
    model: typeof entry.model === "string" ? entry.model : "",
    inputTokens,
    cacheReadTokens,
    outputTokens,
    usedTokens,
    preCheckpointUsedTokens,
    awaitingPostCompactMetrics,
    latestStep,
    latestCheckpointStep,
    recentUserInputs: recentUserInputs.slice(-MAX_RECENT_USER_INPUTS),
    lastModelSummary: awaitingPostCompactMetrics ? "" : trimTo(entry.content, MAX_SUMMARY_CHARS),
    lastTurnDelta,
    burnRatePerTurn,
    lastModelResponseFull: awaitingPostCompactMetrics
      ? ""
      : trimTo(entry.content, MAX_FULL_RESPONSE_CHARS),
  };
}

function readWindowText(fd, fileSize, windowBytes) {
  const startOffset = Math.max(0, fileSize - windowBytes);
  const length = fileSize - startOffset;
  const buffer = Buffer.allocUnsafe(length);

  let bytesRead = 0;
  while (bytesRead < length) {
    const read = fs.readSync(fd, buffer, bytesRead, length - bytesRead, startOffset + bytesRead);
    if (read <= 0) break;
    bytesRead += read;
  }

  let contentStart = 0;
  if (startOffset > 0) {
    // If the slice starts mid-line, drop the broken leading fragment. Peek one
    // byte back so a slice that happens to start exactly on a line boundary
    // keeps its first complete line.
    const previous = Buffer.allocUnsafe(1);
    const previousRead = fs.readSync(fd, previous, 0, 1, startOffset - 1);
    const startsMidLine = previousRead !== 1 || previous[0] !== 0x0a;
    if (startsMidLine) {
      const newlineIndex = buffer.indexOf(0x0a);
      contentStart = newlineIndex === -1 ? bytesRead : newlineIndex + 1;
    }
  }

  return buffer.subarray(contentStart, bytesRead).toString("utf8");
}

/**
 * Read the latest transcript metrics from the tail of a JSONL transcript.
 * Widens the read window up to 4 MB (then the full file) only when no
 * PLANNER_RESPONSE is present in the initial slice.
 */
export function readTranscriptMetrics(transcriptPath, opts) {
  if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
    return null;
  }

  let fd = -1;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;

    const fileSize = stat.size;
    const requestedTail = opts && Number(opts.tailBytes);
    let windowBytes =
      Number.isFinite(requestedTail) && requestedTail > 0
        ? Math.min(Math.floor(requestedTail), fileSize)
        : Math.min(DEFAULT_TAIL_BYTES, fileSize);

    while (true) {
      const metrics = extractMetrics(readWindowText(fd, fileSize, windowBytes));
      if (metrics) return metrics;
      if (windowBytes >= fileSize) return null;

      const widened = windowBytes * 4;
      const capped =
        windowBytes < MAX_WINDOW_BYTES && widened > MAX_WINDOW_BYTES
          ? MAX_WINDOW_BYTES
          : widened;
      windowBytes = Math.min(fileSize, Math.max(windowBytes + 1, capped));
    }
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures.
      }
    }
  }
}
