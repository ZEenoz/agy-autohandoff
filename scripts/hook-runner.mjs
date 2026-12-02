/**
 * Unified Auto Handoff hook entrypoint.
 *
 * Dispatches SessionStart / PreInvocation / PostInvocation / Stop events
 * through the Spec §7 state machine. The core (`handleHookEvent`) is pure and
 * dependency-injectable for tests; the direct CLI entrypoint always fails open
 * with `{}` and exit code 0.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  getPluginDataDir,
  loadConfig,
  resolveModelContextLimit,
} from "./lib/config.mjs";
import {
  detectSurface,
  resolveReadableTranscriptPath,
  detectIsSubagent,
  readTranscriptMetrics,
} from "./lib/transcript.mjs";
import {
  loadState,
  getStatePath,
  saveState,
  resolveHandoffPath,
  inspectHandoffFile,
  synthesizeFallbackHandoff,
  appendLog,
} from "./lib/state.mjs";
import {
  buildWarnStep,
  buildHandoffRequestStep,
  buildRollingHandoffStep,
  buildYieldAfterHandoffStep,
  buildHardStopStep,
  buildRehydrateStep,
  buildWorkerFailureStep,
  buildBloatWarnStep,
  buildSuccessorNoticeStep,
  buildCompactContinueReason,
  buildAutoContinueReason,
} from "./lib/prompts.mjs";
import {
  collectWorkspaceSnapshot,
  appendSnapshotToHandoff,
  parseChainDepth,
} from "./lib/snapshot.mjs";
import {
  looksLikeUserQuestionOrApproval,
  extractPendingWork,
} from "./lib/continue-guard.mjs";
import { spawnSuccessorConversation } from "./lib/successor.mjs";

const DEFAULT_CONTEXT_LIMIT = 256000;
const DEFAULT_COOLDOWN_STEPS = 4;
const DEFAULT_MAX_AUTO_COMPACTS = 3;
const DEFAULT_MAX_SUCCESSOR_CHAIN = 3;
const COMPACT_TOKEN_DROP_RATIO = 0.65;
const MAX_HANDOFF_DRIFT_STEPS = 25;
const STALE_UNTRACKED_HANDOFF_MS = 2 * 60 * 60 * 1000;
const ACTIVE_PHASES = new Set(["HANDOFF_REQUESTED", "AWAITING_COMPACT"]);

// Non-enumerable so the synchronous hook response stays byte-for-byte
// compatible with v1 (`{}`) while handleHookEventAsync can still discover the
// successor spawn the Stop handler requested.
const SUCCESSOR_SPAWN = Symbol("autoHandoffSuccessorSpawn");

const WORKER_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "cli-compact-worker.mjs",
);

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value) {
  return typeof value === "string" ? value : "";
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

function isAutoModel(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "auto";
}

/**
 * Pick the first real model name. Antigravity hooks often send "auto" while
 * the transcript records the concrete model, and "auto" is not a valid
 * `agy --model` value.
 */
function pickRealModel(...values) {
  for (const value of values) {
    if (
      typeof value === "string" &&
      value.trim().length > 0 &&
      !isAutoModel(value)
    ) {
      return value.trim();
    }
  }
  return "";
}

function trimText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function toFiniteNumber(value, fallback = 0) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function readPayloadField(payload, ...keys) {
  for (const key of keys) {
    if (payload[key] !== undefined && payload[key] !== null) {
      return payload[key];
    }
  }
  return undefined;
}

function normalizeEventName(rawName) {
  const compact = String(rawName ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");

  if (compact === "sessionstart") return "SessionStart";
  if (compact === "preinvocation") return "PreInvocation";
  if (compact === "postinvocation") return "PostInvocation";
  if (compact === "stop") return "Stop";
  return String(rawName ?? "");
}

function resolveInteractionMode(options, payload) {
  const candidate =
    options.isInteractiveTui !== undefined
      ? options.isInteractiveTui
      : readPayloadField(payload, "isInteractiveTui", "interactiveTui", "interactive");

  if (typeof candidate === "function") {
    try {
      return Boolean(candidate(payload));
    } catch {
      return false;
    }
  }
  return Boolean(candidate);
}

/**
 * Resolve the configured compact strategy for this invocation (Spec §6/§7).
 */
function resolveEffectiveStrategy(config, surface, isInteractiveTui) {
  const configured = firstNonEmptyString(config.compactStrategy, "auto");
  const cli = isPlainObject(config.cliAutoCompact) ? config.cliAutoCompact : {};

  if (configured === "auto") {
    const cliEligible =
      surface === "cli" &&
      cli.enabled !== false &&
      (!isInteractiveTui || cli.allowInteractiveTui === true);
    return cliEligible ? "auto-cli" : "assisted";
  }

  if (configured === "auto-cli") {
    return surface === "cli" ? "auto-cli" : "assisted";
  }

  if (configured === "off") return "off";
  return "assisted";
}

function pickSurface(transcriptPath, state) {
  const detected = detectSurface(transcriptPath);
  if (detected !== "unknown") return detected;
  return firstNonEmptyString(state.surface, "unknown");
}

function getLastUserInput(payload, metrics) {
  const fromPayload = readString(
    readPayloadField(payload, "lastUserInput", "last_user_input"),
  );
  if (fromPayload) return fromPayload;

  if (metrics && Array.isArray(metrics.recentUserInputs)) {
    const recent = metrics.recentUserInputs[metrics.recentUserInputs.length - 1];
    if (typeof recent === "string") return recent;
  }
  return "";
}

function getHandoffPath(state, context) {
  return firstNonEmptyString(state.handoffPath, context.handoffPath);
}

function computePreCompactTokens(state, metrics) {
  return Math.max(
    toFiniteNumber(state.peakTokensBeforeCompact, 0),
    toFiniteNumber(state.lastMetrics && state.lastMetrics.usedTokens, 0),
    toFiniteNumber(metrics && metrics.preCheckpointUsedTokens, 0),
  );
}

function isHandoffFreshForCompact(handoff, state, latestCheckpointStep, nowMs) {
  if (!handoff || !handoff.exists || !handoff.ownerMatches) return false;
  if (handoff.mtimeMs <= toFiniteNumber(state.rehydratedHandoffMtime, 0)) {
    return false;
  }
  if (
    handoff.cycle !== null &&
    handoff.cycle < toFiniteNumber(state.cycle, 0)
  ) {
    return false;
  }
  const writtenStep = toFiniteNumber(state.handoffWrittenStep, -1);
  if (writtenStep >= 0 && latestCheckpointStep >= 0) {
    return latestCheckpointStep - writtenStep <= MAX_HANDOFF_DRIFT_STEPS;
  }
  return nowMs - handoff.mtimeMs <= STALE_UNTRACKED_HANDOFF_MS;
}

function currentStepForState(context) {
  if (context.metrics) {
    return toFiniteNumber(context.metrics.latestStep, -1);
  }
  return toFiniteNumber(
    context.state &&
      context.state.lastMetrics &&
      context.state.lastMetrics.stepIndex,
    -1,
  );
}

function updateStateMetrics(state, context) {
  const previous = isPlainObject(state.lastMetrics) ? state.lastMetrics : {};
  state.lastMetrics = {
    model: firstNonEmptyString(context.model, previous.model),
    usedTokens: context.metrics
      ? toFiniteNumber(context.metrics.usedTokens, 0)
      : toFiniteNumber(previous.usedTokens, 0),
    limitTokens: toFiniteNumber(context.limitTokens, DEFAULT_CONTEXT_LIMIT),
    percent: toFiniteNumber(context.percent, 0),
    stepIndex: context.metrics
      ? toFiniteNumber(context.metrics.latestStep, -1)
      : toFiniteNumber(previous.stepIndex, -1),
  };
}

/* ------------------------------------------------------------------ */
/* Context                                                             */
/* ------------------------------------------------------------------ */

function buildContext({ payload, state, config, options, dataDir, conversationId, cwd }) {
  const transcriptPath = readString(
    readPayloadField(payload, "transcriptPath", "transcript_path"),
  );
  const artifactDirectoryPath = readString(
    readPayloadField(payload, "artifactDirectoryPath", "artifact_directory_path"),
  );
  const surface = pickSurface(transcriptPath, state);
  const readableTranscriptPath = resolveReadableTranscriptPath(transcriptPath);
  const metrics = readableTranscriptPath
    ? readTranscriptMetrics(readableTranscriptPath)
    : null;

  const model = pickRealModel(
    metrics && metrics.model,
    readPayloadField(payload, "modelName", "model_name", "model"),
    state.lastMetrics && state.lastMetrics.model,
  );

  const resolvedLimit = resolveModelContextLimit(model, config, {
    usageMonitorPaths: options.usageMonitorPaths,
  });
  const limitTokens =
    resolvedLimit && Number.isFinite(resolvedLimit.limit) && resolvedLimit.limit > 0
      ? resolvedLimit.limit
      : toFiniteNumber(config.defaultContextLimit, DEFAULT_CONTEXT_LIMIT);

  const usedTokens = metrics
    ? toFiniteNumber(metrics.usedTokens, 0)
    : toFiniteNumber(state.lastMetrics && state.lastMetrics.usedTokens, 0);
  const percent = limitTokens > 0 ? (usedTokens / limitTokens) * 100 : 0;
  const isInteractiveTui = resolveInteractionMode(options, payload);
  const strategy = resolveEffectiveStrategy(config, surface, isInteractiveTui);
  const handoffPath = resolveHandoffPath({
    handoffFile: config.handoffFile,
    artifactDirectoryPath,
    cwd,
  });

  return {
    payload,
    state,
    config,
    options,
    dataDir,
    conversationId,
    cwd,
    artifactDirectoryPath,
    transcriptPath,
    readableTranscriptPath,
    metrics,
    surface,
    strategy,
    isInteractiveTui,
    model,
    limitTokens,
    usedTokens,
    percent,
    handoffPath,
    lastUserInput: getLastUserInput(payload, metrics),
    showStatusBanner: config.showStatusBanner !== false,
  };
}

/* ------------------------------------------------------------------ */
/* v2 helpers                                                          */
/* ------------------------------------------------------------------ */

function formatPercent(value) {
  const number = toFiniteNumber(value, 0);
  return Number.isInteger(number) ? String(number) : number.toFixed(1);
}

function isAfkSuccessorActive(config, surface) {
  return (
    surface !== "cli" &&
    isPlainObject(config.autoContinue) &&
    config.autoContinue.afkSuccessor === true
  );
}

function collectSnapshot(context) {
  try {
    const collector =
      typeof context.options.collectSnapshotFn === "function"
        ? context.options.collectSnapshotFn
        : collectWorkspaceSnapshot;
    const snapshot = collector({
      cwd: context.cwd,
      artifactDirectoryPath: context.artifactDirectoryPath,
    });
    return isPlainObject(snapshot) ? snapshot : null;
  } catch {
    return null;
  }
}

function refreshWorkspaceSnapshotIfMissing(context) {
  const { state } = context;
  if (isPlainObject(state.workspaceSnapshot)) return state.workspaceSnapshot;
  const snapshot = collectSnapshot(context);
  if (snapshot) state.workspaceSnapshot = snapshot;
  return snapshot;
}

function attachSuccessorSpawn(response, request) {
  Object.defineProperty(response, SUCCESSOR_SPAWN, {
    value: request,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return response;
}

/**
 * Quiet rolling-handoff confirmation: keep working on the current subtask,
 * then compact. Unlike buildYieldAfterHandoffStep it does not force a yield.
 */
function buildRollingConfirmationStep({
  percent = 0,
  handoffPath = "",
  showStatusBanner = true,
}) {
  const pct = formatPercent(percent);
  const target = handoffPath || "(configured handoff path unavailable)";
  return {
    systemMessage: {
      systemMessage:
        `<AUTO-HANDOFF-SAVED>HANDOFF.md is saved at ${target}. ` +
        "Finish the current subtask cleanly, then run /compact. Do not start new work.",
      metadata: {
        user_markdown:
          showStatusBanner === false
            ? ""
            : `✅ **Auto-Handoff**: Saved \`HANDOFF.md\` (${pct}%). Finish the current subtask cleanly. Run \`/compact\` now — context will auto-restore in this session.`,
      },
    },
  };
}

function persistSuccessorResult(request, spawnResult, nowFn) {
  try {
    const state = loadState(request.dataDir, request.conversationId);
    const result = isPlainObject(spawnResult)
      ? spawnResult
      : { status: "error", error: "invalid successor result" };
    const at = typeof nowFn === "function" ? nowFn() : Date.now();

    state.lastSuccessorResult = {
      ...result,
      cycle: toFiniteNumber(state.cycle, 0),
      at: Number.isFinite(Number(at)) ? Number(at) : Date.now(),
      notified: false,
    };
    saveState(request.dataDir, state);

    appendLog(request.dataDir, {
      event:
        result.status === "ok" ? "successor-spawned" : "successor-spawn-failed",
      conversationId: request.conversationId,
      cycle: state.cycle,
      newConversationId: result.newConversationId,
      part: result.part,
      error: result.error,
    });
  } catch {
    // Persisting the spawn outcome is best-effort; the hook stays fail-open.
  }
}

/* ------------------------------------------------------------------ */
/* Hook handlers                                                       */
/* ------------------------------------------------------------------ */

function handleSessionStart(context) {
  const { state, dataDir, conversationId, surface } = context;
  const stateExisted = fs.existsSync(getStatePath(dataDir, conversationId));
  if (stateExisted) return {};

  state.conversationId = conversationId;
  if (surface !== "unknown") state.surface = surface;
  saveState(dataDir, state);
  return {};
}

function handlePreInvocation(context) {
  const {
    payload,
    state,
    config,
    dataDir,
    conversationId,
    metrics,
    surface,
    usedTokens,
    limitTokens,
    percent,
    handoffPath,
    lastUserInput,
    showStatusBanner,
  } = context;

  const resumePrompt = trimText(
    isPlainObject(config.cliAutoCompact)
      ? config.cliAutoCompact.resumePrompt
      : "",
  );
  const invocationNum = toFiniteNumber(
    readPayloadField(payload, "invocationNum", "invocation_num"),
    -1,
  );

  // A brand-new real user turn resets both autonomous chains. Worker resume
  // turns deliberately keep the counters intact.
  if (invocationNum === 0 && trimText(lastUserInput) !== resumePrompt) {
    state.consecutiveAutoCompacts = 0;
    state.consecutiveAutoContinues = 0;
  }

  const injectSteps = [];
  const respond = () => {
    updateStateMetrics(state, context);
    saveState(dataDir, state);
    return injectSteps.length > 0 ? { injectSteps } : {};
  };

  // Priority 0 — surface a CLI worker failure and AFK successor outcome once.
  const workerResult = isPlainObject(state.lastWorkerResult)
    ? state.lastWorkerResult
    : null;
  if (
    workerResult &&
    workerResult.status === "error" &&
    workerResult.notified !== true
  ) {
    state.lastWorkerResult = { ...workerResult, notified: true };
    injectSteps.push(
      buildWorkerFailureStep({
        error: workerResult.error,
        handoffPath: getHandoffPath(state, context),
      }),
    );
  }

  const successorResult = isPlainObject(state.lastSuccessorResult)
    ? state.lastSuccessorResult
    : null;
  if (successorResult && successorResult.notified !== true) {
    state.lastSuccessorResult = { ...successorResult, notified: true };
    injectSteps.push(buildSuccessorNoticeStep(successorResult));
  }

  // Without live transcript metrics there is no safe threshold or compaction
  // decision to make; still persist the one-time notices.
  if (!metrics) return respond();

  // Priority 1 — post-compact detection and one-time auto-rehydration.
  const latestCheckpointStep = toFiniteNumber(metrics.latestCheckpointStep, -1);
  const previousCheckpointStep = toFiniteNumber(state.lastCheckpointStep, -1);
  const checkpointAdvanced = latestCheckpointStep > previousCheckpointStep;
  const tokensDroppedToCompactLevel =
    state.phase === "AWAITING_COMPACT" &&
    toFiniteNumber(state.peakTokensBeforeCompact, 0) > 0 &&
    toFiniteNumber(metrics.usedTokens, 0) <=
      toFiniteNumber(state.peakTokensBeforeCompact, 0) * COMPACT_TOKEN_DROP_RATIO;

  if (checkpointAdvanced || tokensDroppedToCompactLevel) {
    state.lastCheckpointStep = Math.max(
      previousCheckpointStep,
      latestCheckpointStep,
    );

    // Stop already resumed this exact checkpoint (instant post-/compact
    // auto-continue); never inject the same handoff twice.
    const alreadyRehydrated =
      latestCheckpointStep >= 0 &&
      latestCheckpointStep <=
        toFiniteNumber(state.rehydratedCheckpointStep, -1);

    if (!alreadyRehydrated) {
      const candidatePath = getHandoffPath(state, context);
      const handoff = inspectHandoffFile(candidatePath, {
        conversationId,
        artifactDirectoryPath: context.artifactDirectoryPath,
      });
      const eligible = isHandoffFreshForCompact(
        handoff,
        state,
        latestCheckpointStep,
        context.now(),
      );

      if (eligible) {
        const oldTokens = computePreCompactTokens(state, metrics);
        const newTokens = metrics.awaitingPostCompactMetrics
          ? null
          : usedTokens;

        state.cycle = toFiniteNumber(state.cycle, 0) + 1;
        state.phase = "IDLE";
        state.rehydratedCheckpointStep = latestCheckpointStep;
        state.rehydratedHandoffMtime = handoff.mtimeMs;
        state.handoffRetries = 0;
        state.handoffWrittenStep = -1;
        state.peakTokensBeforeCompact = 0;
        updateStateMetrics(state, context);
        saveState(dataDir, state);

        injectSteps.push(
          buildRehydrateStep({
            oldTokens,
            newTokens,
            handoffPath: candidatePath,
            handoffContent: handoff.content,
            cycle: state.cycle,
            showStatusBanner,
          }),
        );
        return { injectSteps };
      }
    }

    // Compacted, but Stop already rehydrated, or the handoff is consumed,
    // stale, foreign, or missing.
    if (state.phase === "AWAITING_COMPACT") state.phase = "IDLE";
    state.handoffWrittenStep = -1;
    state.peakTokensBeforeCompact = 0;
    return respond();
  }

  // While awaiting the first post-checkpoint PLANNER_RESPONSE, live token
  // usage is not yet known; never evaluate thresholds against pre-compact state.
  if (metrics.awaitingPostCompactMetrics === true) {
    return respond();
  }

  // Priority 2 — a handoff written since the request advances the machine.
  if (state.phase === "HANDOFF_REQUESTED") {
    const handoff = inspectHandoffFile(getHandoffPath(state, context), {
      conversationId,
      artifactDirectoryPath: context.artifactDirectoryPath,
    });
    if (
      handoff.exists &&
      handoff.ownerMatches &&
      handoff.mtimeMs > toFiniteNumber(state.handoffRequestedAt, 0)
    ) {
      state.phase = "AWAITING_COMPACT";
      state.handoffWrittenAt = handoff.mtimeMs;
      state.handoffWrittenStep = currentStepForState(context);
    }
  }

  const hardStopPercent = toFiniteNumber(config.hardStopPercent, 90);
  const handoffPercent = toFiniteNumber(config.handoffPercent, 80);
  const warnPercent = toFiniteNumber(config.warnPercent, 70);
  const cooldownSteps = toFiniteNumber(config.cooldownSteps, DEFAULT_COOLDOWN_STEPS);
  const currentStep = toFiniteNumber(metrics.latestStep, -1);
  const lastTriggerStep = toFiniteNumber(state.lastTriggerStep, -1);

  const hardStopActive = ACTIVE_PHASES.has(state.phase) && percent >= hardStopPercent;
  const normalizedInput = trimText(lastUserInput);
  const hardStopBypassed =
    normalizedInput.startsWith("/") ||
    normalizedInput.toLowerCase().includes("[override]");
  const willHardStopBlock =
    hardStopActive && config.hardStopBehavior === "block" && !hardStopBypassed;

  // Priority 2 — single-turn bloat alert, at most once per transcript step
  // (skipped when hard-stop block terminates the turn immediately).
  const bloatAlertTokens = toFiniteNumber(config.bloatAlertTokens, 0);
  const lastTurnDelta = toFiniteNumber(metrics.lastTurnDelta, 0);
  if (
    !willHardStopBlock &&
    bloatAlertTokens > 0 &&
    lastTurnDelta >= bloatAlertTokens &&
    state.lastBloatWarnStep !== currentStep
  ) {
    state.lastBloatWarnStep = currentStep;
    injectSteps.push(
      buildBloatWarnStep({
        deltaTokens: lastTurnDelta,
        usedTokens,
        limitTokens,
        showStatusBanner,
      }),
    );
  }

  // Priority 3 — silent rolling snapshot refresh (zero LLM turns).
  const lastSnapshotStep = toFiniteNumber(state.lastSnapshotStep, -1);
  if (
    percent >= warnPercent &&
    (lastSnapshotStep < 0 || currentStep - lastSnapshotStep >= cooldownSteps)
  ) {
    const snapshot = collectSnapshot(context);
    if (snapshot) state.workspaceSnapshot = snapshot;
    state.lastSnapshotStep = currentStep;
  }

  // Hard stop still wins over the handoff request once a handoff is active.
  if (hardStopActive) {
    const behavior = willHardStopBlock ? "block" : "warn";

    const hardStop = buildHardStopStep({
      percent,
      usedTokens,
      limitTokens,
      handoffPath: getHandoffPath(state, context),
      behavior,
    });

    updateStateMetrics(state, context);
    saveState(dataDir, state);

    return {
      injectSteps: [...injectSteps, ...(hardStop.injectSteps || [])],
      terminationBehavior: hardStop.terminationBehavior || "",
    };
  }

  const afkActive = isAfkSuccessorActive(config, surface);

  if (
    percent >= handoffPercent &&
    (state.phase === "IDLE" || state.phase === "WARNED") &&
    (lastTriggerStep < 0 || currentStep - lastTriggerStep >= cooldownSteps)
  ) {
    state.phase = "HANDOFF_REQUESTED";
    state.handoffRequestedAt = context.now();
    state.peakTokensBeforeCompact = usedTokens;
    state.lastTriggerStep = currentStep;
    state.handoffRetries = 0;
    state.handoffPath = handoffPath;

    const rollingHandoff =
      config.rollingHandoff === true &&
      !afkActive &&
      config.hardStopBehavior !== "block" &&
      context.strategy !== "auto-cli";

    if (rollingHandoff) {
      const chainDepthFromFile = parseChainDepth(
        inspectHandoffFile(handoffPath, {
          conversationId,
          artifactDirectoryPath: context.artifactDirectoryPath,
        }).content,
      );
      const chainDepth =
        chainDepthFromFile > 0
          ? chainDepthFromFile
          : toFiniteNumber(
              isPlainObject(state.lastSuccessorResult)
                ? state.lastSuccessorResult.chainDepth
                : 0,
              0,
            );

      injectSteps.push(
        buildRollingHandoffStep({
          percent,
          usedTokens,
          limitTokens,
          handoffPath,
          conversationId,
          cycle: toFiniteNumber(state.cycle, 0),
          chainDepth,
          showStatusBanner,
        }),
      );
    } else {
      injectSteps.push(
        buildHandoffRequestStep({
          percent,
          usedTokens,
          limitTokens,
          handoffPath,
          conversationId,
          cycle: toFiniteNumber(state.cycle, 0),
          showStatusBanner,
        }),
      );
    }
  } else if (percent >= warnPercent && state.phase === "IDLE") {
    state.phase = "WARNED";
    injectSteps.push(
      buildWarnStep({
        percent,
        usedTokens,
        limitTokens,
        handoffPercent,
        showStatusBanner,
      }),
    );
  }

  return respond();
}

function handlePostInvocation(context) {
  const { state, config, conversationId, percent, strategy, showStatusBanner } =
    context;

  // Intermediate tool-call iterations must never consume handoff retries.
  if (state.phase !== "HANDOFF_REQUESTED") return {};

  const handoffPath = getHandoffPath(state, context);
  const handoff = inspectHandoffFile(handoffPath, {
    conversationId,
    artifactDirectoryPath: context.artifactDirectoryPath,
  });
  if (
    !handoff.exists ||
    !handoff.ownerMatches ||
    handoff.mtimeMs <= toFiniteNumber(state.handoffRequestedAt, 0)
  ) {
    return {};
  }

  // Attach the verified snapshot at the moment the handoff became real. Collect
  // once only when PreInvocation never refreshed it.
  const snapshot = refreshWorkspaceSnapshotIfMissing(context);
  appendSnapshotToHandoff(handoffPath, snapshot);

  const written = inspectHandoffFile(handoffPath, {
    conversationId,
    artifactDirectoryPath: context.artifactDirectoryPath,
  });
  state.phase = "AWAITING_COMPACT";
  state.handoffWrittenAt = written.exists ? written.mtimeMs : handoff.mtimeMs;
  state.handoffWrittenStep = currentStepForState(context);
  updateStateMetrics(state, context);
  saveState(context.dataDir, state);

  const afkActive = isAfkSuccessorActive(config, context.surface);
  const quietRolling =
    config.rollingHandoff === true &&
    !afkActive &&
    config.hardStopBehavior !== "block" &&
    strategy !== "auto-cli";

  return {
    injectSteps: [
      quietRolling
        ? buildRollingConfirmationStep({
            percent: context.metrics
              ? percent
              : toFiniteNumber(state.lastMetrics.percent, 0),
            handoffPath,
            showStatusBanner,
          })
        : buildYieldAfterHandoffStep({
            percent: context.metrics
              ? percent
              : toFiniteNumber(state.lastMetrics.percent, 0),
            strategy,
            handoffPath,
            showStatusBanner,
          }),
    ],
  };
}

function createWorkerJob(context) {
  const { state, config, dataDir, conversationId, cwd, model } = context;
  const cli = isPlainObject(config.cliAutoCompact) ? config.cliAutoCompact : {};
  const statePath = getStatePath(dataDir, conversationId);

  return {
    conversationId,
    cycle: toFiniteNumber(state.cycle, 0),
    model,
    cwd,
    dataDir,
    statePath,
    handoffPath: getHandoffPath(state, context),
    logPath: path.join(dataDir, "logs", "auto-handoff.log"),
    delayMs: toFiniteNumber(cli.delayMs, 1500),
    compactTimeoutSec: toFiniteNumber(cli.compactTimeoutSec, 120),
    resumeTimeoutSec: toFiniteNumber(cli.resumeTimeoutSec, 300),
    autoResumeAfterCompact: config.autoResumeAfterCompact !== false,
    resumeMode: firstNonEmptyString(cli.resumeMode, "default"),
    resumePrompt: readString(cli.resumePrompt),
  };
}

function spawnDetachedWorker(job, dataDir) {
  const stateDir = path.join(dataDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  const jobFile = path.join(
    stateDir,
    `compact-job-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}.json`,
  );
  fs.writeFileSync(jobFile, `${JSON.stringify(job)}\n`, "utf8");

  const spawnOptions = {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  };
  if (typeof job.cwd === "string" && job.cwd.length > 0) {
    spawnOptions.cwd = job.cwd;
  }

  const child = spawn(process.execPath, [WORKER_PATH, jobFile], spawnOptions);
  // Detached children must not keep the parent's event loop alive, and errors
  // after unref cannot be surfaced to the hook; the worker logs its own state.
  child.on("error", () => {});
  child.unref();
}

function handleStop(context) {
  const { payload, state, config, dataDir, conversationId, cwd } = context;
  const terminationReason = readString(
    readPayloadField(payload, "terminationReason", "termination_reason"),
  );

  // A canceled or failed turn must never retry, synthesize, or spawn.
  if (terminationReason === "USER_CANCELED" || terminationReason === "ERROR") {
    return {};
  }

  const continuationActive = Boolean(
    readPayloadField(payload, "continuationActive", "continuation_active"),
  );
  const executionNum = toFiniteNumber(
    readPayloadField(payload, "executionNum", "execution_num"),
    0,
  );
  const metrics = context.metrics;
  const autoContinue = isPlainObject(config.autoContinue)
    ? config.autoContinue
    : {};
  const handoffPath = getHandoffPath(state, context);

  // Priority 1 — instant same-session resume immediately after /compact.
  // Loop safety relies on persisted checkpoints plus executionNum, never on
  // the unreliable continuationActive flag (which can stay false on the
  // follow-up Stop after a continue).
  if (
    autoContinue.instantResumeAfterCompact === true &&
    metrics &&
    executionNum === 0
  ) {
    const latestCheckpointStep = toFiniteNumber(metrics.latestCheckpointStep, -1);
    const previousCheckpointStep = toFiniteNumber(state.lastCheckpointStep, -1);
    const rehydratedCheckpointStep = toFiniteNumber(
      state.rehydratedCheckpointStep,
      -1,
    );

    if (
      latestCheckpointStep > previousCheckpointStep &&
      latestCheckpointStep > rehydratedCheckpointStep
    ) {
      const handoff = inspectHandoffFile(handoffPath, {
        conversationId,
        artifactDirectoryPath: context.artifactDirectoryPath,
      });
      const oldTokens = computePreCompactTokens(state, metrics);
      const newTokens = metrics.awaitingPostCompactMetrics
        ? null
        : context.usedTokens;
      const nowMs = context.now();

      // Persist both guards even when no resume happens so a later Stop for the
      // same checkpoint can never loop.
      state.lastCheckpointStep = latestCheckpointStep;
      state.rehydratedCheckpointStep = latestCheckpointStep;

      const eligibleHandoff = isHandoffFreshForCompact(
        handoff,
        state,
        latestCheckpointStep,
        nowMs,
      );

      if (eligibleHandoff) {
        state.cycle = toFiniteNumber(state.cycle, 0) + 1;
        state.phase = "IDLE";
        state.rehydratedHandoffMtime = handoff.mtimeMs;
        state.handoffRetries = 0;
        state.handoffWrittenStep = -1;
        state.peakTokensBeforeCompact = 0;
        updateStateMetrics(state, context);
        saveState(dataDir, state);

        return {
          decision: "continue",
          reason: buildCompactContinueReason({
            oldTokens,
            newTokens,
            handoffPath,
            handoffContent: handoff.content,
            cycle: state.cycle,
          }),
        };
      }

      // HANDOFF.md was already evaluated above (missing, foreign, consumed, or
      // stale), so never let extractPendingWork bypass that gate; also skip
      // stale artifact plan files older than the untracked-handoff window.
      const pending = extractPendingWork({
        artifactDirectoryPath: context.artifactDirectoryPath,
        handoffPath: "",
        conversationId,
        includeHandoff: false,
        maxFileAgeMs: STALE_UNTRACKED_HANDOFF_MS,
        nowMs,
      });

      if (pending.hasPending) {
        state.cycle = toFiniteNumber(state.cycle, 0) + 1;
        state.phase = "IDLE";
        state.handoffWrittenStep = -1;
        state.peakTokensBeforeCompact = 0;
        updateStateMetrics(state, context);
        saveState(dataDir, state);

        return {
          decision: "continue",
          reason: buildCompactContinueReason({
            oldTokens,
            newTokens,
            handoffPath,
            cycle: state.cycle,
            pendingSummary: pending.summary,
          }),
        };
      }

      if (state.phase === "AWAITING_COMPACT") state.phase = "IDLE";
      state.handoffWrittenStep = -1;
      state.peakTokensBeforeCompact = 0;
      updateStateMetrics(state, context);
      saveState(dataDir, state);
      return {};
    }
  }

  // Priority 2 — missing handoff retry, then fallback synthesis.
  let synthesizedHandoff = false;
  if (state.phase === "HANDOFF_REQUESTED") {
    const handoff = inspectHandoffFile(handoffPath, {
      conversationId,
      artifactDirectoryPath: context.artifactDirectoryPath,
    });
    const handoffWritten =
      handoff.exists &&
      handoff.ownerMatches &&
      handoff.mtimeMs > toFiniteNumber(state.handoffRequestedAt, 0);

    if (handoffWritten) {
      state.phase = "AWAITING_COMPACT";
      state.handoffWrittenAt = handoff.mtimeMs;
      state.handoffWrittenStep = currentStepForState(context);
      updateStateMetrics(state, context);
      saveState(dataDir, state);
    } else if (
      !continuationActive &&
      toFiniteNumber(state.handoffRetries, 0) < 1 &&
      terminationReason === "NO_TOOL_CALL"
    ) {
      state.handoffRetries = toFiniteNumber(state.handoffRetries, 0) + 1;
      saveState(dataDir, state);
      return {
        decision: "continue",
        reason:
          `AUTO-HANDOFF: Write HANDOFF.md to ${handoffPath} now with the ownership header ` +
          `<!-- auto-handoff: conversationId=${conversationId} cycle=${toFiniteNumber(state.cycle, 0)} --> ` +
          "and then stop.",
      };
    } else {
      const fallbackMetrics = metrics
        ? {
            ...metrics,
            limitTokens: context.limitTokens,
            percent: context.percent,
          }
        : state.lastMetrics;

      const synthesized = synthesizeFallbackHandoff({
        handoffPath,
        conversationId,
        cycle: toFiniteNumber(state.cycle, 0),
        lastUserInput: context.lastUserInput,
        metrics: fallbackMetrics,
        cwd,
      });

      synthesizedHandoff = true;
      state.handoffWrittenAt = synthesized.writtenAt;
      state.handoffWrittenStep = currentStepForState(context);
      state.phase = "AWAITING_COMPACT";
    }
  }

  if (synthesizedHandoff) {
    const snapshot = refreshWorkspaceSnapshotIfMissing(context);
    appendSnapshotToHandoff(handoffPath, snapshot);
    const written = inspectHandoffFile(handoffPath, {
      conversationId,
      artifactDirectoryPath: context.artifactDirectoryPath,
    });
    if (written.exists) state.handoffWrittenAt = written.mtimeMs;
    updateStateMetrics(state, context);
    saveState(dataDir, state);
  }

  // Priority 3 — AFK successor on Desktop/IDE, or detached CLI compaction.
  const currentCycle = toFiniteNumber(state.cycle, 0);
  let successorRequest = null;
  const afkEligible =
    state.phase === "AWAITING_COMPACT" &&
    context.surface !== "cli" &&
    autoContinue.afkSuccessor === true;

  if (afkEligible) {
    if (
      toFiniteNumber(state.successorSpawnedCycle, -1) !== currentCycle
    ) {
      const handoff = inspectHandoffFile(handoffPath, {
        conversationId,
        artifactDirectoryPath: context.artifactDirectoryPath,
      });
      const chainDepth = parseChainDepth(handoff.content);
      const maxSuccessorChain = toFiniteNumber(
        autoContinue.maxSuccessorChain,
        DEFAULT_MAX_SUCCESSOR_CHAIN,
      );

      if (chainDepth < maxSuccessorChain) {
        // Persist the spawn intent atomically BEFORE the async spawn so a
        // crash can never double-spawn.
        state.successorSpawnedCycle = currentCycle;
        updateStateMetrics(state, context);
        saveState(dataDir, state);

        successorRequest = {
          dataDir,
          conversationId,
          cycle: currentCycle,
          model: context.model,
          handoffPath,
          handoffContent: handoff.content,
          chainDepth,
          env: isPlainObject(context.options.env)
            ? context.options.env
            : process.env,
          now: context.now,
        };
      }
    }
  } else if (state.phase === "AWAITING_COMPACT") {
    const cli = isPlainObject(config.cliAutoCompact) ? config.cliAutoCompact : {};
    const maxConsecutive = toFiniteNumber(
      cli.maxConsecutiveAutoCompacts,
      DEFAULT_MAX_AUTO_COMPACTS,
    );
    const consecutive = toFiniteNumber(state.consecutiveAutoCompacts, 0);

    const canSpawn =
      context.strategy === "auto-cli" &&
      context.surface === "cli" &&
      toFiniteNumber(state.cliSpawnedCycle, -1) !== currentCycle &&
      consecutive < maxConsecutive;

    if (canSpawn) {
      // Persist the spawn intent before launching so a crash cannot double-spawn.
      state.cliSpawnedCycle = currentCycle;
      state.consecutiveAutoCompacts = consecutive + 1;
      updateStateMetrics(state, context);
      saveState(dataDir, state);

      const job = createWorkerJob(context);
      try {
        const spawnWorker =
          typeof context.options.spawnWorker === "function"
            ? context.options.spawnWorker
            : (workerJob) => spawnDetachedWorker(workerJob, dataDir);
        const pending = spawnWorker(job);
        if (pending && typeof pending.catch === "function") {
          pending.catch((error) => {
            appendLog(dataDir, {
              event: "spawn-worker-rejected",
              conversationId,
              cycle: currentCycle,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      } catch (error) {
        appendLog(dataDir, {
          event: "spawn-worker-failed",
          conversationId,
          cycle: currentCycle,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // Priority 4 — opt-in continue-until-done.
  if (
    autoContinue.untilDone === true &&
    terminationReason === "NO_TOOL_CALL" &&
    state.phase === "IDLE" &&
    toFiniteNumber(state.consecutiveAutoContinues, 0) <
      toFiniteNumber(autoContinue.maxAutoContinues, 5)
  ) {
    const lastResponse =
      metrics && typeof metrics.lastModelResponseFull === "string"
        ? metrics.lastModelResponseFull
        : "";

    if (!looksLikeUserQuestionOrApproval(lastResponse)) {
      const pending = extractPendingWork({
        artifactDirectoryPath: context.artifactDirectoryPath,
        handoffPath,
        conversationId,
      });

      if (pending.hasPending) {
        state.consecutiveAutoContinues =
          toFiniteNumber(state.consecutiveAutoContinues, 0) + 1;
        updateStateMetrics(state, context);
        saveState(dataDir, state);

        return {
          decision: "continue",
          reason: buildAutoContinueReason({
            summary: pending.summary,
            remaining:
              toFiniteNumber(autoContinue.maxAutoContinues, 5) -
              state.consecutiveAutoContinues,
          }),
        };
      }
    }
  }

  const response = {};
  if (successorRequest) attachSuccessorSpawn(response, successorRequest);
  return response;
}

/* ------------------------------------------------------------------ */
/* Public core                                                         */
/* ------------------------------------------------------------------ */

/**
 * Handle one Antigravity hook event.
 *
 * @param {object} payload Hook stdin payload.
 * @param {{ dataDir?: string, spawnWorker?: Function, now?: Function,
 *   isInteractiveTui?: boolean | Function, usageMonitorPaths?: string | string[] }} [deps]
 * @returns {object} Hook response envelope (always `{}` unless injecting).
 */
export function handleHookEvent(payload, deps = {}) {
  const input = isPlainObject(payload) ? payload : {};
  const options = isPlainObject(deps) ? deps : {};
  const env = isPlainObject(options.env) ? options.env : process.env;
  const hasExplicitDataDir = Boolean(options.dataDir);
  const dataDir = hasExplicitDataDir
    ? path.resolve(String(options.dataDir))
    : getPluginDataDir(env);
  const conversationId = readString(
    readPayloadField(input, "conversationId", "conversation_id"),
  );
  const transcriptPath = readString(
    readPayloadField(input, "transcriptPath", "transcript_path"),
  );
  const cwd = firstNonEmptyString(
    readPayloadField(input, "cwd", "workspacePath", "workspace_path"),
    process.cwd(),
  );

  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const now = () => {
    const value = Number(nowFn());
    return Number.isFinite(value) ? value : Date.now();
  };

  const state = loadState(dataDir, conversationId);
  const detectedSurface = detectSurface(transcriptPath);
  if (state.surface === "unknown" && detectedSurface !== "unknown") {
    state.surface = detectedSurface;
  }

  // 1. Subagent guard runs first on every event.
  if (state.isSubagent === true) return {};

  const readableTranscriptPath = resolveReadableTranscriptPath(transcriptPath);
  if (detectIsSubagent(readableTranscriptPath) === true) {
    state.isSubagent = true;
    if (detectedSurface !== "unknown") state.surface = detectedSurface;
    saveState(dataDir, state);
    return {};
  }

  // 2. Disabled configuration is a silent no-op.
  const { config } = loadConfig({
    dataDir: hasExplicitDataDir ? dataDir : undefined,
    cwd,
    usageMonitorPaths: options.usageMonitorPaths,
    env,
    sharedGlobalPath: options.sharedGlobalPath,
  });
  if (config.enabled === false) return {};

  const eventName = normalizeEventName(
    readPayloadField(input, "hookEventName", "hook_event_name", "event"),
  );

  // 4. SessionStart only initializes a missing state file.
  if (eventName === "SessionStart") {
    return handleSessionStart({
      state,
      dataDir,
      conversationId,
      surface: detectedSurface,
    });
  }

  // 3. Resolve the effective strategy, then build the live metric context.
  const context = buildContext({
    payload: input,
    state,
    config,
    options,
    dataDir,
    conversationId,
    cwd,
  });
  context.now = now;

  switch (eventName) {
    case "PreInvocation":
      return handlePreInvocation(context);
    case "PostInvocation":
      return handlePostInvocation(context);
    case "Stop":
      return handleStop(context);
    default:
      return {};
  }
}

/**
 * Async hook entrypoint used by the CLI and AFK successor flows.
 *
 * It runs the synchronous core first (so every v1 behavior and test stays
 * intact), then awaits an AFK successor spawn when the Stop handler requested
 * one. Any failure is fail-open and resolves to `{}`.
 *
 * @param {object} payload Hook stdin payload.
 * @param {object} [deps] Same dependencies as handleHookEvent, plus an optional
 *   `spawnSuccessorFn` for deterministic tests.
 * @returns {Promise<object>} Hook response envelope.
 */
export async function handleHookEventAsync(payload, deps = {}) {
  const options = isPlainObject(deps) ? deps : {};
  let response;

  try {
    response = handleHookEvent(payload, options);
  } catch {
    return {};
  }

  const spawnRequest = isPlainObject(response)
    ? response[SUCCESSOR_SPAWN]
    : undefined;

  if (!spawnRequest) return response;

  try {
    const spawnFn =
      typeof options.spawnSuccessorFn === "function"
        ? options.spawnSuccessorFn
        : spawnSuccessorConversation;

    let spawnResult;
    try {
      spawnResult = await spawnFn({
        conversationId: spawnRequest.conversationId,
        model: spawnRequest.model,
        handoffPath: spawnRequest.handoffPath,
        handoffContent: spawnRequest.handoffContent,
        chainDepth: spawnRequest.chainDepth,
        env: spawnRequest.env,
      });
    } catch (error) {
      spawnResult = {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }

    persistSuccessorResult(spawnRequest, spawnResult, spawnRequest.now);
  } catch {
    // Successor handling must never fail the hook.
  }

  return {};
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

async function runCli() {
  let response = {};
  try {
    const raw = fs.readFileSync(0, "utf8");
    const parsed = JSON.parse(raw);
    const result = await handleHookEventAsync(parsed);
    if (isPlainObject(result)) response = result;
  } catch {
    response = {};
  }

  let output = "{}";
  try {
    output = JSON.stringify(response);
  } catch {
    output = "{}";
  }

  try {
    process.stdout.write(`${output}\n`);
  } catch {
    // Nothing more can be done if stdout is already closed.
  }
  process.exitCode = 0;
}

if (isDirectExecution()) {
  runCli().catch(() => {
    process.exitCode = 0;
  });
}
