/**
 * Detached Auto Handoff CLI compact worker.
 *
 * Runs an in-place `agy --conversation <id> -p "/compact"` for CLI sessions,
 * optionally resumes work in the same conversation, and records the result on
 * the conversation state file for the next PreInvocation to surface.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { execFile as nodeExecFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getPluginDataDir } from "./lib/config.mjs";
import { getStatePath, appendLog } from "./lib/state.mjs";

const AGY_BIN = "agy";
const COMPACT_PROMPT = "/compact";
const OUTPUT_FORMAT = "stream-json";
const DEFAULT_COMPACT_TIMEOUT_SEC = 120;
const DEFAULT_RESUME_TIMEOUT_SEC = 300;
const MAX_EXEC_BUFFER = 10 * 1024 * 1024;
const MAX_ERROR_CHARS = 1000;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value) {
  return typeof value === "string" ? value : "";
}

function toFiniteNumber(value, fallback = 0) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function positiveSeconds(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function defaultSleep(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function defaultNow() {
  return Date.now();
}

function oneLine(value, maxChars = MAX_ERROR_CHARS) {
  const text =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.message
        : String(value ?? "");
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function formatExecError(error) {
  const message =
    error && typeof error.message === "string" && error.message.trim()
      ? error.message
      : String(error ?? "unknown error");
  const stderr =
    error && typeof error.stderr === "string" ? error.stderr.trim() : "";

  if (stderr && !message.includes(stderr)) {
    return oneLine(`${message}: ${stderr}`);
  }
  return oneLine(message);
}

function normalizeExecResult(value) {
  if (isPlainObject(value)) {
    return {
      stdout: readString(value.stdout),
      stderr: readString(value.stderr),
    };
  }
  if (typeof value === "string") {
    return { stdout: value, stderr: "" };
  }
  return { stdout: "", stderr: "" };
}

/**
 * Invoke `execFile` through either callback-style or promise-style functions.
 * This keeps the worker easy to unit test without external dependencies.
 */
function execFileAsync(execFileFn, file, args, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };

    let pending;
    try {
      pending = execFileFn(file, args, options, (error, stdout, stderr) => {
        if (error) {
          if (error && !error.stderr && typeof stderr === "string") {
            error.stderr = stderr;
          }
          finish(reject, error);
          return;
        }
        finish(resolve, normalizeExecResult({ stdout, stderr }));
      });
    } catch (error) {
      finish(reject, error);
      return;
    }

    if (pending && typeof pending.then === "function") {
      pending.then(
        (value) => finish(resolve, normalizeExecResult(value)),
        (error) => finish(reject, error),
      );
    }
  });
}

/**
 * Detect a top-level error event in `agy --output-format stream-json` output.
 */
function detectStreamFailure(stdout) {
  if (typeof stdout !== "string" || stdout.trim().length === 0) return null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;

    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(event)) continue;

    const type = typeof event.type === "string" ? event.type.toLowerCase() : "";
    const resultErrorEvent =
      event.event === "result" &&
      isPlainObject(event.result) &&
      String(event.result.status || "").toUpperCase() === "ERROR";

    if (type === "error" || event.is_error === true || resultErrorEvent) {
      const detail = resultErrorEvent
        ? event.result.error || event.result.message || "agy result error"
        : (isPlainObject(event.error) &&
            (event.error.message || event.error.error || event.error.code)) ||
          event.message ||
          event.error ||
          event.detail ||
          "agy reported an error event";
      return oneLine(detail);
    }
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* Paths and persistence                                               */
/* ------------------------------------------------------------------ */

function resolveDataDir(job) {
  for (const value of [job.dataDir, job.statePath, job.logPath]) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (value === job.dataDir) return value;
    // Both standard paths live at <dataDir>/state/<id>.json or
    // <dataDir>/logs/auto-handoff.log.
    return path.dirname(path.dirname(value));
  }
  return getPluginDataDir();
}

function resolveStatePath(job, dataDir) {
  if (typeof job.statePath === "string" && job.statePath.length > 0) {
    return job.statePath;
  }
  const conversationId = readString(job.conversationId);
  if (conversationId.length > 0) {
    return getStatePath(dataDir, conversationId);
  }
  return "";
}

function readStateObject(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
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
      // Best-effort cleanup; preserve the original write failure.
    }
    throw error;
  }
}

function persistWorkerResult(job, result, meta = {}) {
  const dataDir = resolveDataDir(job);
  const statePath = resolveStatePath(job, dataDir);

  try {
    if (statePath) {
      const state = readStateObject(statePath);
      if (!state.conversationId && job.conversationId) {
        state.conversationId = job.conversationId;
      }
      state.lastWorkerResult = result;
      writeJsonAtomic(statePath, state);
    }
  } catch {
    // Worker telemetry must never crash the detached process.
  }

  try {
    const entry = {
      event: "compact-worker",
      conversationId: readString(job.conversationId),
      cycle: toFiniteNumber(job.cycle, 0),
      status: result.status,
      at: result.at,
    };
    if (result.error) entry.error = result.error;
    if (meta.resumeError) entry.resumeError = meta.resumeError;
    appendLog(dataDir, entry);
  } catch {
    // Diagnostics are best-effort only.
  }
}

/* ------------------------------------------------------------------ */
/* CLI argument builders                                               */
/* ------------------------------------------------------------------ */

function shouldPassModel(model) {
  return (
    typeof model === "string" &&
    model.trim().length > 0 &&
    model.trim().toLowerCase() !== "auto"
  );
}

function buildCompactArgs(job) {
  const args = [
    "--conversation",
    String(job.conversationId ?? ""),
    "-p",
    COMPACT_PROMPT,
  ];
  if (shouldPassModel(job.model)) args.push("--model", job.model.trim());
  args.push("--output-format", OUTPUT_FORMAT);
  return args;
}

function buildResumeArgs(job) {
  const args = [
    "--conversation",
    String(job.conversationId ?? ""),
    "-p",
    readString(job.resumePrompt),
  ];
  if (shouldPassModel(job.model)) args.push("--model", job.model.trim());
  args.push("--output-format", OUTPUT_FORMAT);

  // Only documented, non-escalating resume modes are ever added.
  if (job.resumeMode === "accept-edits") {
    args.push("--mode", "accept-edits");
  } else if (job.resumeMode === "auto") {
    args.push("--mode", "auto");
  }
  return args;
}

function buildExecOptions(job, timeoutMs) {
  const options = {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: MAX_EXEC_BUFFER,
    encoding: "utf8",
  };
  if (typeof job.cwd === "string" && job.cwd.length > 0) {
    options.cwd = job.cwd;
  }
  return options;
}

/* ------------------------------------------------------------------ */
/* Public worker core                                                  */
/* ------------------------------------------------------------------ */

/**
 * Run the delayed compact (and optional resume) turn for one conversation.
 *
 * @param {object} job Worker job persisted by the hook runner.
 * @param {{ execFileFn?: Function, sleepFn?: Function, now?: Function }} [deps]
 * @returns {Promise<{ status: "ok" | "error", error?: string }>}
 */
export async function runCompactWorker(job, deps = {}) {
  const input = isPlainObject(job) ? job : {};
  const options = isPlainObject(deps) ? deps : {};
  const execFileFn =
    typeof options.execFileFn === "function" ? options.execFileFn : nodeExecFile;
  const sleepFn =
    typeof options.sleepFn === "function" ? options.sleepFn : defaultSleep;
  const nowFn = typeof options.now === "function" ? options.now : defaultNow;
  const now = () => {
    const value = Number(nowFn());
    return Number.isFinite(value) ? value : Date.now();
  };

  const cycle = toFiniteNumber(input.cycle, 0);
  const delayMs = Math.max(0, toFiniteNumber(input.delayMs, 1500));

  await sleepFn(delayMs);

  const compactTimeoutMs =
    positiveSeconds(input.compactTimeoutSec, DEFAULT_COMPACT_TIMEOUT_SEC) * 1000;

  try {
    const output = await execFileAsync(
      execFileFn,
      AGY_BIN,
      buildCompactArgs(input),
      buildExecOptions(input, compactTimeoutMs),
    );

    const streamError = detectStreamFailure(output.stdout);
    if (streamError) throw new Error(streamError);
  } catch (error) {
    const message = formatExecError(error);
    const result = {
      status: "error",
      cycle,
      error: message,
      at: now(),
      notified: false,
    };
    persistWorkerResult(input, result);
    return { status: "error", error: message };
  }

  let resumeError = "";
  if (input.autoResumeAfterCompact === true) {
    const resumePrompt = readString(input.resumePrompt);
    if (resumePrompt.trim().length > 0) {
      const resumeTimeoutMs =
        positiveSeconds(input.resumeTimeoutSec, DEFAULT_RESUME_TIMEOUT_SEC) * 1000;
      try {
        const output = await execFileAsync(
          execFileFn,
          AGY_BIN,
          buildResumeArgs(input),
          buildExecOptions(input, resumeTimeoutMs),
        );
        const streamError = detectStreamFailure(output.stdout);
        if (streamError) throw new Error(streamError);
      } catch (error) {
        // Compaction itself succeeded; the next PreInvocation will rehydrate.
        // Record the resume issue for diagnostics without failing the worker.
        resumeError = formatExecError(error);
      }
    }
  }

  const result = {
    status: "ok",
    cycle,
    at: now(),
    notified: true,
  };
  persistWorkerResult(input, result, { resumeError });
  return { status: "ok" };
}

/* ------------------------------------------------------------------ */
/* Fail-open CLI entrypoint                                            */
/* ------------------------------------------------------------------ */

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

async function runWorkerCli(argv) {
  const jobFile = typeof argv[2] === "string" ? argv[2] : "";

  try {
    if (jobFile) {
      const raw = fs.readFileSync(jobFile, "utf8");
      const job = JSON.parse(raw);
      if (isPlainObject(job)) {
        await runCompactWorker(job);
      }
    }
  } catch {
    // Detached workers fail open and never surface uncaught errors.
  } finally {
    if (jobFile) {
      try {
        fs.rmSync(jobFile, { force: true });
      } catch {
        // Best-effort job-file cleanup.
      }
    }
  }
}

if (isDirectExecution()) {
  runWorkerCli(process.argv)
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
}
