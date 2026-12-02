import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  handleHookEvent,
  handleHookEventAsync,
} from "../scripts/hook-runner.mjs";
import { runCompactWorker } from "../scripts/cli-compact-worker.mjs";
import {
  createInitialState,
  getStatePath,
  loadState,
  saveState,
  resolveHandoffPath,
  inspectHandoffFile,
} from "../scripts/lib/state.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const HOOK_RUNNER = path.join(PLUGIN_ROOT, "scripts", "hook-runner.mjs");
const WORKER = path.join(PLUGIN_ROOT, "scripts", "cli-compact-worker.mjs");

const MODEL = "gemini-4-hydrogen-high";
const LIMIT = 256000;
const CONVERSATION_ID = "conv-task4";

const tempDirs = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-hook-"));
  tempDirs.push(dir);
  return dir;
}

function tokensForPercent(percent) {
  return Math.round((percent / 100) * LIMIT);
}

function userInput(step, content = "Implement Task 4") {
  return {
    step_index: step,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    content,
  };
}

function subagentInput(step) {
  return {
    step_index: step,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content: "spawned subagent task",
  };
}

function planner(step, usedTokens, content = "working on Task 4", model = MODEL) {
  return {
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    model,
    input_tokens: usedTokens,
    cache_read_tokens: 0,
    output_tokens: 32,
    content,
  };
}

function checkpoint(step) {
  return {
    step_index: step,
    source: "SYSTEM",
    type: "CHECKPOINT",
    status: "DONE",
  };
}

function transcriptText(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function writeTranscript(transcriptPath, entries) {
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, transcriptText(entries), "utf8");
}

function appendTranscript(transcriptPath, entries) {
  fs.appendFileSync(transcriptPath, transcriptText(entries), "utf8");
}

function makeEnv(surface = "desktop", initialPercent = 72) {
  const root = makeTmpDir();
  const dataDir = path.join(root, "plugin data");
  const cwd = path.join(root, "workspace with spaces");
  const artifactDir = path.join(root, "brain with spaces", CONVERSATION_ID);
  const surfaceSegment =
    surface === "cli"
      ? "antigravity-cli"
      : surface === "ide"
        ? "antigravity-ide"
        : "antigravity";
  const logsDir = path.join(
    root,
    ".gemini",
    surfaceSegment,
    "brain",
    CONVERSATION_ID,
    ".system_generated",
    "logs",
  );
  const transcriptPath = path.join(logsDir, "transcript_full.jsonl");

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  writeTranscript(transcriptPath, [
    userInput(0),
    planner(1, tokensForPercent(initialPercent)),
  ]);

  return {
    root,
    dataDir,
    cwd,
    artifactDir,
    transcriptPath,
    surface,
  };
}

function writeConfig(env, value) {
  fs.writeFileSync(
    path.join(env.dataDir, "config.json"),
    `${JSON.stringify(value, null, 2)}\n`,
    "utf8",
  );
}

function hookPayload(env, hookEventName, extra = {}) {
  return {
    hookEventName,
    conversationId: CONVERSATION_ID,
    transcriptPath: env.transcriptPath,
    artifactDirectoryPath: env.artifactDir,
    cwd: env.cwd,
    workspacePaths: [env.cwd],
    modelName: MODEL,
    lastUserInput: "Implement Task 4",
    invocationNum: 0,
    ...extra,
  };
}

function hookDeps(env, extra = {}) {
  return {
    dataDir: env.dataDir,
    usageMonitorPaths: [],
    now: () => Date.now() - 60_000,
    // Keep legacy sync scenarios hermetic/fast; snapshot-specific tests inject
    // a content-bearing collector explicitly.
    collectSnapshotFn: () => null,
    ...extra,
  };
}

function readState(env) {
  return loadState(env.dataDir, CONVERSATION_ID);
}

function saveSeededState(env, patch) {
  const state = createInitialState(CONVERSATION_ID, env.surface);
  Object.assign(state, patch);
  saveState(env.dataDir, state);
  return state;
}

function handoffFilePath(env) {
  return resolveHandoffPath({
    handoffFile: "auto",
    artifactDirectoryPath: env.artifactDir,
    cwd: env.cwd,
  });
}

function writeHandoff(env, cycle = 0, conversationId = CONVERSATION_ID) {
  const file = handoffFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      `<!-- auto-handoff: conversationId=${conversationId} cycle=${cycle} -->`,
      "# Handoff — Task 4",
      "",
      "## Exact Next Step",
      "Finish the hook runner tests.",
      "",
    ].join("\n"),
    "utf8",
  );
  return file;
}

function writeHandoffWithDepth(
  env,
  cycle = 0,
  chainDepth = 0,
  conversationId = CONVERSATION_ID,
) {
  const file = handoffFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      `<!-- auto-handoff: conversationId=${conversationId} cycle=${cycle} chainDepth=${chainDepth} -->`,
      "# Handoff — V2-3",
      "",
      "## Exact Next Step",
      "Finish the hook runner tests.",
      "",
    ].join("\n"),
    "utf8",
  );
  return file;
}

function writeArtifact(env, name, content) {
  fs.writeFileSync(path.join(env.artifactDir, name), content, "utf8");
}

function contentSnapshot(overrides = {}) {
  return {
    capturedAt: "2026-01-02T03:04:05.000Z",
    branch: "main",
    statusShort: " M scripts/hook-runner.mjs",
    diffStat: " 1 file changed, 10 insertions(+)",
    artifacts: ["TASKS.md"],
    uncheckedTasks: ["Finish the hook runner tests."],
    ...overrides,
  };
}

function findStep(result, marker) {
  return (result.injectSteps || []).find((step) =>
    step?.systemMessage?.systemMessage?.includes(marker),
  );
}

function injectedSystemText(result) {
  return (result.injectSteps || [])
    .map((step) => step?.systemMessage?.systemMessage ?? "")
    .join("\n");
}

function injectedUserMarkdown(result) {
  return (result.injectSteps || [])
    .map((step) => step?.systemMessage?.metadata?.user_markdown ?? "")
    .join("\n");
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 1 — Subagent isolation
// ---------------------------------------------------------------------------

test("Scenario 1: subagent transcripts are isolated on every event", () => {
  const env = makeEnv("desktop", 95);
  writeTranscript(env.transcriptPath, [
    subagentInput(0),
    planner(1, tokensForPercent(95)),
  ]);

  let spawns = 0;
  const deps = hookDeps(env, { spawnWorker: () => { spawns += 1; } });

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );

  const stateAfterStart = readState(env);
  assert.equal(stateAfterStart.isSubagent, true);

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "PreInvocation"), deps),
    {},
  );
  assert.deepEqual(
    handleHookEvent(
      hookPayload(env, "Stop", {
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      }),
      deps,
    ),
    {},
  );

  const finalState = readState(env);
  assert.equal(finalState.isSubagent, true);
  assert.equal(finalState.phase, "IDLE");
  assert.equal(finalState.cycle, 0);
  assert.equal(spawns, 0);
});

test("Scenario 1: a persisted isSubagent flag short-circuits before config", () => {
  const env = makeEnv("desktop", 95);
  saveSeededState(env, { isSubagent: true });
  writeConfig(env, { enabled: true, hardStopBehavior: "block" });

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "PreInvocation"), hookDeps(env)),
    {},
  );
});

// ---------------------------------------------------------------------------
// Scenario 2 — Desktop happy path, rehydration, and stale-handoff guard
// ---------------------------------------------------------------------------

test("Scenario 2: desktop warn -> handoff -> yield -> manual compact -> rehydrate", () => {
  const env = makeEnv("desktop", 72);
  const spawnCalls = [];
  const deps = hookDeps(env, { spawnWorker: (job) => spawnCalls.push(job) });

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );

  const sessionState = readState(env);
  assert.equal(sessionState.surface, "desktop");
  assert.equal(sessionState.phase, "IDLE");

  // 72% -> WARNED with the status banner.
  const warned = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(readState(env).phase, "WARNED");
  assert.equal(warned.injectSteps.length, 1);
  assert.match(injectedSystemText(warned), /72%/);
  assert.match(injectedUserMarkdown(warned), /72%/);
  assert.match(injectedUserMarkdown(warned), /armed at 80%/);

  // 82% -> HANDOFF_REQUESTED with the required prompt.
  appendTranscript(env.transcriptPath, [planner(2, tokensForPercent(82))]);
  const requested = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  const requestState = readState(env);
  assert.equal(requestState.phase, "HANDOFF_REQUESTED");
  assert.equal(requestState.handoffPath, handoffFilePath(env));
  assert.equal(requestState.peakTokensBeforeCompact, tokensForPercent(82));
  assert.equal(requestState.handoffRetries, 0);
  assert.ok(requestState.handoffRequestedAt > 0);
  assert.ok(findStep(requested, "<AUTO-HANDOFF-ROLLING>"));
  assert.match(injectedSystemText(requested), /<AUTO-HANDOFF-ROLLING>/);
  assert.match(injectedUserMarkdown(requested), /HANDOFF\.md/);

  // Intermediate tool-call PostInvocation must NOT spend the retry.
  const intermediate = handleHookEvent(
    hookPayload(env, "PostInvocation"),
    deps,
  );
  assert.deepEqual(intermediate, {});
  const afterIntermediate = readState(env);
  assert.equal(afterIntermediate.phase, "HANDOFF_REQUESTED");
  assert.equal(afterIntermediate.handoffRetries, 0);

  // Agent writes HANDOFF.md -> PostInvocation advances and injects yield.
  const handoffFile = writeHandoff(env, 0);
  const handoffInfo = inspectHandoffFile(handoffFile, {
    conversationId: CONVERSATION_ID,
    artifactDirectoryPath: env.artifactDir,
  });
  const yielded = handleHookEvent(hookPayload(env, "PostInvocation"), deps);
  const writtenState = readState(env);
  assert.equal(writtenState.phase, "AWAITING_COMPACT");
  assert.equal(writtenState.handoffWrittenAt, handoffInfo.mtimeMs);
  assert.ok(findStep(yielded, "<AUTO-HANDOFF-SAVED>"));
  assert.match(injectedUserMarkdown(yielded), /Run `\/compact` now/);
  assert.match(injectedUserMarkdown(yielded), /auto-restore/i);

  // Desktop Stop must not spawn the CLI worker.
  const stopped = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    deps,
  );
  assert.deepEqual(stopped, {});
  assert.equal(spawnCalls.length, 0);
  assert.equal(readState(env).phase, "AWAITING_COMPACT");

  // User runs /compact: CHECKPOINT appears and tokens drop to 18%.
  appendTranscript(env.transcriptPath, [
    checkpoint(3),
    planner(4, tokensForPercent(18), "compacted summary"),
  ]);
  const rehydrated = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "/compact",
    }),
    deps,
  );
  const rehydratedState = readState(env);
  assert.equal(rehydratedState.cycle, 1);
  assert.equal(rehydratedState.phase, "IDLE");
  assert.equal(rehydratedState.lastCheckpointStep, 3);
  assert.equal(rehydratedState.rehydratedCheckpointStep, 3);
  assert.equal(rehydratedState.rehydratedHandoffMtime, handoffInfo.mtimeMs);
  assert.equal(rehydratedState.handoffRetries, 0);
  assert.ok(findStep(rehydrated, "<AUTO-HANDOFF-REHYDRATE>"));
  assert.match(injectedSystemText(rehydrated), /Finish the hook runner tests/);
  assert.match(injectedSystemText(rehydrated), /resume IMMEDIATELY/i);
  assert.match(injectedUserMarkdown(rehydrated), /Compacted/);
  assert.match(injectedUserMarkdown(rehydrated), /209,920/);
  assert.match(injectedUserMarkdown(rehydrated), /46,080/);

  // Second compaction in Cycle 1 with an unchanged HANDOFF.md must not re-inject.
  appendTranscript(env.transcriptPath, [
    checkpoint(5),
    planner(6, tokensForPercent(40), "second compaction"),
  ]);
  const secondCompaction = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "/compact",
    }),
    deps,
  );
  assert.deepEqual(secondCompaction, {});

  const afterSecond = readState(env);
  assert.equal(afterSecond.cycle, 1);
  assert.equal(afterSecond.lastCheckpointStep, 5);
  assert.equal(afterSecond.rehydratedHandoffMtime, handoffInfo.mtimeMs);
});

test("Scenario 2: awaiting-compact token drop detects compaction without a CHECKPOINT", () => {
  const env = makeEnv("desktop", 18);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    peakTokensBeforeCompact: tokensForPercent(82),
    lastMetrics: {
      model: MODEL,
      usedTokens: tokensForPercent(82),
      limitTokens: LIMIT,
      percent: 82,
      stepIndex: 2,
    },
  });
  writeHandoff(env, 0);

  const rehydrated = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "/compact",
    }),
    hookDeps(env),
  );

  assert.equal(readState(env).phase, "IDLE");
  assert.equal(readState(env).cycle, 1);
  assert.ok(findStep(rehydrated, "<AUTO-HANDOFF-REHYDRATE>"));
});

// ---------------------------------------------------------------------------
// Scenario 3 — CLI surface + auto-cli spawned once and capped
// ---------------------------------------------------------------------------

test("Scenario 3: CLI auto-cli spawns exactly once per cycle and respects the cap", () => {
  const env = makeEnv("cli", 82);
  const spawnCalls = [];
  const deps = hookDeps(env, { spawnWorker: (job) => spawnCalls.push(job) });

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );

  const requested = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(readState(env).phase, "HANDOFF_REQUESTED");
  assert.ok(findStep(requested, "<AUTO-HANDOFF-REQUIRED>"));

  writeHandoff(env, 0);
  const yielded = handleHookEvent(hookPayload(env, "PostInvocation"), deps);
  assert.equal(readState(env).phase, "AWAITING_COMPACT");
  assert.match(injectedUserMarkdown(yielded), /Auto-compacting/);

  const firstStop = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    deps,
  );
  assert.deepEqual(firstStop, {});
  assert.equal(spawnCalls.length, 1);

  const spawnedState = readState(env);
  assert.equal(spawnedState.cliSpawnedCycle, 0);
  assert.equal(spawnedState.consecutiveAutoCompacts, 1);

  const job = spawnCalls[0];
  assert.equal(job.conversationId, CONVERSATION_ID);
  assert.equal(job.cycle, 0);
  assert.equal(job.model, MODEL);
  assert.equal(job.dataDir, env.dataDir);
  assert.equal(job.statePath, getStatePath(env.dataDir, CONVERSATION_ID));
  assert.equal(job.handoffPath, handoffFilePath(env));
  assert.equal(job.delayMs, 1500);
  assert.equal(job.compactTimeoutSec, 120);
  assert.equal(job.resumeTimeoutSec, 300);
  assert.equal(job.autoResumeAfterCompact, true);
  assert.equal(job.resumeMode, "default");
  assert.ok(job.logPath.endsWith(path.join("logs", "auto-handoff.log")));

  // Same cycle: no double spawn.
  handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    deps,
  );
  assert.equal(spawnCalls.length, 1);

  // Cap reached: refuse further autonomous spawns.
  saveSeededState(env, {
    surface: "cli",
    phase: "AWAITING_COMPACT",
    cycle: 1,
    consecutiveAutoCompacts: 3,
    cliSpawnedCycle: -1,
    handoffPath: handoffFilePath(env),
  });
  handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    deps,
  );
  assert.equal(spawnCalls.length, 1);
});

test("Strategy resolution honors interactive TUI opt-in and non-CLI fallback", () => {
  // auto + interactive CLI + allowInteractiveTui=false -> assisted.
  const cliEnv = makeEnv("cli", 82);
  saveSeededState(cliEnv, {
    surface: "cli",
    phase: "AWAITING_COMPACT",
    handoffPath: handoffFilePath(cliEnv),
  });
  let spawns = 0;
  const interactiveDeps = hookDeps(cliEnv, {
    isInteractiveTui: true,
    spawnWorker: () => { spawns += 1; },
  });
  handleHookEvent(
    hookPayload(cliEnv, "Stop", { terminationReason: "NO_TOOL_CALL" }),
    interactiveDeps,
  );
  assert.equal(spawns, 0);

  // Explicit opt-in flips the same state to auto-cli.
  writeConfig(cliEnv, { cliAutoCompact: { allowInteractiveTui: true } });
  handleHookEvent(
    hookPayload(cliEnv, "Stop", { terminationReason: "NO_TOOL_CALL" }),
    interactiveDeps,
  );
  assert.equal(spawns, 1);

  // Explicit auto-cli on IDE safely falls back to assisted.
  const ideEnv = makeEnv("ide", 82);
  writeConfig(ideEnv, { compactStrategy: "auto-cli" });
  saveSeededState(ideEnv, {
    surface: "ide",
    phase: "AWAITING_COMPACT",
    handoffPath: handoffFilePath(ideEnv),
  });
  spawns = 0;
  handleHookEvent(
    hookPayload(ideEnv, "Stop", { terminationReason: "NO_TOOL_CALL" }),
    hookDeps(ideEnv, { spawnWorker: () => { spawns += 1; } }),
  );
  assert.equal(spawns, 0);

  // assisted on CLI never spawns.
  const assistedEnv = makeEnv("cli", 82);
  writeConfig(assistedEnv, { compactStrategy: "assisted" });
  saveSeededState(assistedEnv, {
    surface: "cli",
    phase: "AWAITING_COMPACT",
    handoffPath: handoffFilePath(assistedEnv),
  });
  handleHookEvent(
    hookPayload(assistedEnv, "Stop", { terminationReason: "NO_TOOL_CALL" }),
    hookDeps(assistedEnv, { spawnWorker: () => { spawns += 1; } }),
  );
  assert.equal(spawns, 0);
});

// ---------------------------------------------------------------------------
// Scenario 4 — Review Focus #5: cancel guard, retry, fallback synthesis
// ---------------------------------------------------------------------------

test("Scenario 4: cancel/error stops are inert and retry then fallback never deadlocks", () => {
  const env = makeEnv("desktop", 82);
  const spawnCalls = [];
  const deps = hookDeps(env, { spawnWorker: (job) => spawnCalls.push(job) });

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );
  handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(readState(env).phase, "HANDOFF_REQUESTED");

  for (const terminationReason of ["USER_CANCELED", "ERROR"]) {
    const result = handleHookEvent(
      hookPayload(env, "Stop", {
        terminationReason,
        continuationActive: false,
      }),
      deps,
    );
    assert.deepEqual(result, {});
    const state = readState(env);
    assert.equal(state.phase, "HANDOFF_REQUESTED");
    assert.equal(state.handoffRetries, 0);
    assert.equal(fs.existsSync(handoffFilePath(env)), false);
  }
  assert.equal(spawnCalls.length, 0);

  // First normal stop asks once for the handoff.
  const firstStop = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    deps,
  );
  assert.equal(firstStop.decision, "continue");
  assert.match(firstStop.reason, /AUTO-HANDOFF: Write HANDOFF\.md to /);
  assert.ok(firstStop.reason.includes(handoffFilePath(env)));
  assert.ok(
    firstStop.reason.includes(
      `<!-- auto-handoff: conversationId=${CONVERSATION_ID} cycle=0 -->`,
    ),
  );
  assert.equal(readState(env).handoffRetries, 1);
  assert.equal(fs.existsSync(handoffFilePath(env)), false);

  // Second normal stop synthesizes the fallback and advances (no deadlock).
  const secondStop = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    }),
    deps,
  );
  assert.deepEqual(secondStop, {});

  const fallbackState = readState(env);
  assert.equal(fallbackState.phase, "AWAITING_COMPACT");
  assert.equal(fallbackState.handoffRetries, 1);
  assert.ok(fallbackState.handoffWrittenAt > 0);
  assert.equal(spawnCalls.length, 0);

  const fallbackFile = handoffFilePath(env);
  assert.equal(fs.existsSync(fallbackFile), true);
  const fallback = fs.readFileSync(fallbackFile, "utf8");
  assert.match(
    fallback,
    new RegExp(
      `^<!-- auto-handoff: conversationId=${CONVERSATION_ID} cycle=0 -->`,
    ),
  );
  assert.match(fallback, /auto-synthesized/i);
  assert.match(fallback, /Implement Task 4/);

  const info = inspectHandoffFile(fallbackFile, {
    conversationId: CONVERSATION_ID,
    artifactDirectoryPath: env.artifactDir,
  });
  assert.equal(info.ownerMatches, true);
});

// ---------------------------------------------------------------------------
// Scenario 5 — Hard stop block and bypass
// ---------------------------------------------------------------------------

test("Scenario 5: hard stop blocks, then slash and [override] bypass", () => {
  const env = makeEnv("desktop", 82);
  writeConfig(env, { hardStopBehavior: "block" });
  const deps = hookDeps(env);

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );
  handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(readState(env).phase, "HANDOFF_REQUESTED");

  appendTranscript(env.transcriptPath, [planner(2, tokensForPercent(92))]);

  const blocked = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "Keep implementing",
    }),
    deps,
  );
  assert.equal(blocked.terminationBehavior, "terminate");
  assert.equal(blocked.injectSteps.length, 1);
  assert.deepEqual(Object.keys(blocked.injectSteps[0]), ["errorMessage"]);
  assert.match(blocked.injectSteps[0].errorMessage.userMessage, /92%/);
  assert.match(blocked.injectSteps[0].errorMessage.userMessage, /\[override\]/);
  assert.equal(readState(env).phase, "HANDOFF_REQUESTED");

  const slashBypass = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "/compact",
    }),
    deps,
  );
  assert.equal(slashBypass.terminationBehavior, "");
  assert.ok(findStep(slashBypass, "<AUTO-HANDOFF-HARD-STOP>"));
  assert.equal(
    slashBypass.injectSteps.some((step) => step.errorMessage),
    false,
  );

  const overrideBypass = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Please continue [OVERRIDE] for one more step",
    }),
    deps,
  );
  assert.equal(overrideBypass.terminationBehavior, "");
  assert.ok(findStep(overrideBypass, "<AUTO-HANDOFF-HARD-STOP>"));
});

// ---------------------------------------------------------------------------
// Scenario 6 — CLI compact worker
// ---------------------------------------------------------------------------

test("Scenario 6: worker runs /compact then a safe accept-edits resume", async () => {
  const env = makeEnv("cli", 82);
  const calls = [];
  const sleeps = [];
  const execFileFn = (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(null, '{"type":"result","subtype":"success"}\n', "");
  };

  const job = {
    conversationId: CONVERSATION_ID,
    cycle: 2,
    model: MODEL,
    cwd: env.cwd,
    dataDir: env.dataDir,
    statePath: getStatePath(env.dataDir, CONVERSATION_ID),
    handoffPath: handoffFilePath(env),
    delayMs: 25,
    compactTimeoutSec: 45,
    resumeTimeoutSec: 90,
    autoResumeAfterCompact: true,
    resumeMode: "accept-edits",
    resumePrompt: "Continue immediately from HANDOFF.md.",
  };

  const result = await runCompactWorker(job, {
    execFileFn,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 123456,
  });

  assert.deepEqual(sleeps, [25]);
  assert.deepEqual(result, { status: "ok" });
  assert.equal(calls.length, 2);

  assert.equal(calls[0].file, "agy");
  assert.deepEqual(calls[0].args, [
    "--conversation",
    CONVERSATION_ID,
    "-p",
    "/compact",
    "--model",
    MODEL,
    "--output-format",
    "stream-json",
  ]);
  assert.equal(calls[0].options.timeout, 45000);
  assert.equal(calls[0].options.cwd, env.cwd);

  assert.deepEqual(calls[1].args, [
    "--conversation",
    CONVERSATION_ID,
    "-p",
    "Continue immediately from HANDOFF.md.",
    "--model",
    MODEL,
    "--output-format",
    "stream-json",
    "--mode",
    "accept-edits",
  ]);
  assert.equal(calls[1].options.timeout, 90000);

  const allArgs = calls.flatMap((call) => call.args);
  assert.equal(allArgs.includes("--dangerously-skip-permissions"), false);

  const state = readState(env);
  assert.deepEqual(state.lastWorkerResult, {
    status: "ok",
    cycle: 2,
    at: 123456,
    notified: true,
  });

  const logPath = path.join(env.dataDir, "logs", "auto-handoff.log");
  assert.equal(fs.existsSync(logPath), true);
  assert.match(fs.readFileSync(logPath, "utf8"), /compact-worker/);
});

test("Scenario 6: worker compact failure persists an unnotified error surfaced once", async () => {
  const env = makeEnv("desktop", 72);
  const failure = Object.assign(new Error("agy exited with code 7"), {
    code: 7,
  });
  const execFileFn = (file, args, options, callback) => {
    callback(failure, "", "trajectory is locked");
  };

  const job = {
    conversationId: CONVERSATION_ID,
    cycle: 0,
    model: MODEL,
    cwd: env.cwd,
    dataDir: env.dataDir,
    statePath: getStatePath(env.dataDir, CONVERSATION_ID),
    delayMs: 0,
    compactTimeoutSec: 10,
    resumeTimeoutSec: 10,
    autoResumeAfterCompact: true,
    resumeMode: "default",
    resumePrompt: "Continue.",
  };

  const result = await runCompactWorker(job, {
    execFileFn,
    sleepFn: async () => {},
    now: () => 777,
  });

  assert.equal(result.status, "error");
  assert.match(result.error, /trajectory is locked/);

  const workerState = readState(env);
  assert.equal(workerState.lastWorkerResult.status, "error");
  assert.equal(workerState.lastWorkerResult.cycle, 0);
  assert.equal(workerState.lastWorkerResult.notified, false);
  assert.equal(workerState.lastWorkerResult.at, 777);
  assert.match(workerState.lastWorkerResult.error, /trajectory is locked/);

  const deps = hookDeps(env);
  const firstPreInvocation = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.ok(findStep(firstPreInvocation, "<AUTO-HANDOFF-WORKER-FAILURE>"));
  assert.match(
    injectedSystemText(firstPreInvocation),
    /trajectory is locked/,
  );
  assert.match(injectedUserMarkdown(firstPreInvocation), /\/compact/);
  assert.equal(readState(env).lastWorkerResult.notified, true);

  const secondPreInvocation = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(
    findStep(secondPreInvocation, "<AUTO-HANDOFF-WORKER-FAILURE>"),
    undefined,
  );
});

test("Scenario 6: worker treats a stream-json error event as a compact failure", async () => {
  const env = makeEnv("cli", 82);
  const execFileFn = (file, args, options, callback) => {
    callback(
      null,
      `${JSON.stringify({ type: "error", message: "compact is unavailable" })}\n`,
      "",
    );
  };

  const result = await runCompactWorker(
    {
      conversationId: CONVERSATION_ID,
      cycle: 1,
      model: MODEL,
      cwd: env.cwd,
      dataDir: env.dataDir,
      statePath: getStatePath(env.dataDir, CONVERSATION_ID),
      delayMs: 0,
      compactTimeoutSec: 5,
      resumeTimeoutSec: 5,
      autoResumeAfterCompact: false,
      resumeMode: "default",
      resumePrompt: "Continue.",
    },
    { execFileFn, sleepFn: async () => {}, now: () => 42 },
  );

  assert.equal(result.status, "error");
  assert.match(result.error, /compact is unavailable/);
  assert.equal(readState(env).lastWorkerResult.status, "error");
  assert.equal(readState(env).lastWorkerResult.notified, false);
});

test("Scenario 6: worker supports resumeMode auto and the direct CLI fails open", () => {
  const env = makeEnv("cli", 82);
  const calls = [];

  // A promise-style exec mock proves both adapter shapes work.
  const execFileFn = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: "", stderr: "" };
  };

  return runCompactWorker(
    {
      conversationId: CONVERSATION_ID,
      cycle: 0,
      model: MODEL,
      cwd: env.cwd,
      dataDir: env.dataDir,
      statePath: getStatePath(env.dataDir, CONVERSATION_ID),
      delayMs: 0,
      compactTimeoutSec: 5,
      resumeTimeoutSec: 5,
      autoResumeAfterCompact: true,
      resumeMode: "auto",
      resumePrompt: "Resume from handoff.",
    },
    { execFileFn, sleepFn: async () => {}, now: () => 1 },
  ).then(() => {
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes("--mode"));
    assert.equal(calls[1].args[calls[1].args.indexOf("--mode") + 1], "auto");
    assert.equal(
      calls.flatMap((call) => call.args).includes("--dangerously-skip-permissions"),
      false,
    );

    // Direct CLI cleans up an unreadable job file and exits cleanly.
    const jobFile = path.join(env.dataDir, "state", "broken-job.json");
    fs.mkdirSync(path.dirname(jobFile), { recursive: true });
    fs.writeFileSync(jobFile, "not-json", "utf8");
    const child = spawnSync(process.execPath, [WORKER, jobFile], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(child.status, 0);
    assert.equal(fs.existsSync(jobFile), false);
  });
});

// ---------------------------------------------------------------------------
// Regression — modelName "auto" must not hide the transcript's real model
// ---------------------------------------------------------------------------

test("regression: modelName auto resolves the transcript model and is never passed to agy", async () => {
  const env = makeEnv("desktop", 72);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(
      1,
      Math.round((72 / 100) * 200000),
      "working with Claude",
      "claude-opus-5-5-high",
    ),
  ]);
  const deps = hookDeps(env);

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );

  const warned = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      modelName: "auto",
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );

  const state = readState(env);
  assert.equal(state.lastMetrics.model, "claude-opus-5-5-high");
  assert.equal(state.lastMetrics.limitTokens, 200000);
  assert.equal(state.lastMetrics.percent, 72);
  assert.equal(state.phase, "WARNED");
  assert.match(injectedSystemText(warned), /72%/);
  assert.equal(injectedSystemText(warned).includes("256,000"), false);

  const calls = [];
  const execFileFn = (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(null, '{"event":"result","result":{"status":"SUCCESS"}}\n', "");
  };

  const result = await runCompactWorker(
    {
      conversationId: CONVERSATION_ID,
      cycle: 0,
      model: "auto",
      cwd: env.cwd,
      dataDir: env.dataDir,
      statePath: getStatePath(env.dataDir, CONVERSATION_ID),
      delayMs: 0,
      compactTimeoutSec: 5,
      resumeTimeoutSec: 5,
      autoResumeAfterCompact: true,
      resumeMode: "default",
      resumePrompt: "Resume from HANDOFF.md.",
    },
    { execFileFn, sleepFn: async () => {}, now: () => 1 },
  );

  assert.deepEqual(result, { status: "ok" });
  assert.equal(calls.length, 2, "compact and resume should both run");
  for (const call of calls) {
    assert.equal(call.args.includes("--model"), false);
    assert.equal(call.args.includes("auto"), false);
  }
});

// ---------------------------------------------------------------------------
// Regression — Antigravity result-event failures in stream-json output
// ---------------------------------------------------------------------------

test("regression: worker detects an Antigravity result status ERROR event", async () => {
  const env = makeEnv("cli", 82);
  const calls = [];
  const execFileFn = (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(
      null,
      `${JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "trajectory not found" },
      })}\n`,
      "",
    );
  };

  const result = await runCompactWorker(
    {
      conversationId: CONVERSATION_ID,
      cycle: 3,
      model: MODEL,
      cwd: env.cwd,
      dataDir: env.dataDir,
      statePath: getStatePath(env.dataDir, CONVERSATION_ID),
      delayMs: 0,
      compactTimeoutSec: 5,
      resumeTimeoutSec: 5,
      autoResumeAfterCompact: true,
      resumeMode: "default",
      resumePrompt: "Resume from HANDOFF.md.",
    },
    { execFileFn, sleepFn: async () => {}, now: () => 55 },
  );

  assert.equal(result.status, "error");
  assert.match(result.error, /trajectory not found/);
  assert.equal(calls.length, 1, "resume must not run after a failed compact");

  const state = readState(env);
  assert.equal(state.lastWorkerResult.status, "error");
  assert.equal(state.lastWorkerResult.cycle, 3);
  assert.equal(state.lastWorkerResult.notified, false);
  assert.match(state.lastWorkerResult.error, /trajectory not found/);
});

// ---------------------------------------------------------------------------
// Scenario 7 — subprocess fail-open smoke test
// ---------------------------------------------------------------------------

test("Scenario 7: hook CLI fails open with {} and exit code 0", () => {
  const env = makeEnv("desktop", 72);

  const run = (stdin) =>
    spawnSync(process.execPath, [HOOK_RUNNER], {
      input: stdin,
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, PLUGIN_DATA: env.dataDir },
    });

  for (const stdin of ["not-json", "", "{broken", "null", "[]"]) {
    const child = run(stdin);
    assert.equal(child.status, 0, `stdin=${JSON.stringify(stdin)}: ${child.stderr}`);
    assert.equal(child.stdout.trim(), "{}");
  }

  const validSessionStart = run(
    JSON.stringify({
      hookEventName: "SessionStart",
      conversationId: CONVERSATION_ID,
      transcriptPath: env.transcriptPath,
      artifactDirectoryPath: env.artifactDir,
      cwd: env.cwd,
      modelName: MODEL,
    }),
  );
  assert.equal(validSessionStart.status, 0);
  assert.equal(validSessionStart.stdout.trim(), "{}");
  assert.equal(readState(env).surface, "desktop");
});

// ---------------------------------------------------------------------------
// Extra guard — disabled configuration is a complete no-op
// ---------------------------------------------------------------------------

test("disabled config skips SessionStart, thresholds, and spawning", () => {
  const env = makeEnv("cli", 95);
  writeConfig(env, { enabled: false });
  const spawnCalls = [];
  const deps = hookDeps(env, { spawnWorker: (job) => spawnCalls.push(job) });

  assert.deepEqual(
    handleHookEvent(hookPayload(env, "SessionStart"), deps),
    {},
  );
  assert.deepEqual(
    handleHookEvent(hookPayload(env, "PreInvocation"), deps),
    {},
  );
  assert.deepEqual(
    handleHookEvent(
      hookPayload(env, "Stop", {
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      }),
      deps,
    ),
    {},
  );

  assert.equal(fs.existsSync(getStatePath(env.dataDir, CONVERSATION_ID)), false);
  assert.equal(spawnCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Regression — host PLUGIN_DATA must still inherit shared canonical config
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// v2 — Stop instant post-/compact auto-continue and loop guard
// ---------------------------------------------------------------------------

test("v2 Stop: instant resume after /compact continues once, then executionNum 1 cannot loop", () => {
  const env = makeEnv("desktop", 18);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, tokensForPercent(82)),
    checkpoint(2),
    planner(3, tokensForPercent(18), "compacted summary"),
  ]);
  const handoffFile = writeHandoff(env, 0);
  const handoffInfo = inspectHandoffFile(handoffFile, {
    conversationId: CONVERSATION_ID,
    artifactDirectoryPath: env.artifactDir,
  });

  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    peakTokensBeforeCompact: tokensForPercent(82),
    handoffRequestedAt: Date.now() - 10_000,
    handoffPath: handoffFile,
    lastMetrics: {
      model: MODEL,
      usedTokens: tokensForPercent(82),
      limitTokens: LIMIT,
      percent: 82,
      stepIndex: 1,
    },
  });

  const stopPayload = (extra = {}) =>
    hookPayload(env, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
      ...extra,
    });

  const resumed = handleHookEvent(stopPayload(), hookDeps(env));
  assert.equal(resumed.decision, "continue");
  assert.match(resumed.reason, /<AUTO-HANDOFF-REHYDRATE>/);
  assert.match(resumed.reason, /Finish the hook runner tests/);
  assert.match(resumed.reason, /209,920 → 46,080/);

  const resumedState = readState(env);
  assert.equal(resumedState.cycle, 1);
  assert.equal(resumedState.phase, "IDLE");
  assert.equal(resumedState.lastCheckpointStep, 2);
  assert.equal(resumedState.rehydratedCheckpointStep, 2);
  assert.equal(resumedState.rehydratedHandoffMtime, handoffInfo.mtimeMs);
  assert.equal(resumedState.handoffRetries, 0);

  // PreInvocation must not duplicate a checkpoint Stop already rehydrated.
  const duplicate = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "continue",
    }),
    hookDeps(env),
  );
  assert.deepEqual(duplicate, {});
  assert.equal(readState(env).cycle, 1);

  // The actual empirical loop: continuationActive stays false on the follow-up
  // Stop (executionNum 1). It must be completely inert.
  const followUp = handleHookEvent(
    stopPayload({ executionNum: 1, continuationActive: false }),
    hookDeps(env),
  );
  assert.deepEqual(followUp, {});
  assert.equal(readState(env).cycle, 1);
});

test("v2 Stop: instant resume without HANDOFF uses pending checklist work", () => {
  const env = makeEnv("desktop", 18);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, tokensForPercent(82)),
    checkpoint(2),
    planner(3, tokensForPercent(18), "compacted summary"),
  ]);
  writeArtifact(env, "TASKS.md", "# Tasks\n\n- [ ] Finish V2-3 tests\n");
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    peakTokensBeforeCompact: tokensForPercent(82),
    handoffPath: handoffFilePath(env),
  });

  const resumed = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    hookDeps(env),
  );

  assert.equal(resumed.decision, "continue");
  assert.match(resumed.reason, /Unfinished work: 1 unchecked task/);
  const state = readState(env);
  assert.equal(state.cycle, 1);
  assert.equal(state.phase, "IDLE");
  assert.equal(state.rehydratedCheckpointStep, 2);
});

test("v2 Stop: an ineligible checkpoint with no pending work is inert and updates guards", () => {
  const env = makeEnv("desktop", 18);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, tokensForPercent(82)),
    checkpoint(2),
    planner(3, tokensForPercent(18), "compacted summary"),
  ]);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    peakTokensBeforeCompact: tokensForPercent(82),
    handoffPath: path.join(env.artifactDir, "missing-HANDOFF.md"),
  });

  const result = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    hookDeps(env),
  );

  assert.deepEqual(result, {});
  const state = readState(env);
  assert.equal(state.phase, "IDLE");
  assert.equal(state.lastCheckpointStep, 2);
  assert.equal(state.rehydratedCheckpointStep, 2);
  assert.equal(state.cycle, 0);
});

test("v2 PreInvocation: skips rehydration for a checkpoint Stop already handled", () => {
  const env = makeEnv("desktop", 18);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, tokensForPercent(82)),
    checkpoint(2),
    planner(3, tokensForPercent(18), "compacted summary"),
  ]);
  const handoffFile = writeHandoff(env, 0);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    lastCheckpointStep: -1,
    rehydratedCheckpointStep: 2,
    peakTokensBeforeCompact: tokensForPercent(82),
    handoffPath: handoffFile,
  });

  const result = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "/compact",
    }),
    hookDeps(env),
  );

  assert.deepEqual(result, {});
  const state = readState(env);
  assert.equal(state.lastCheckpointStep, 2);
  assert.equal(state.phase, "IDLE");
  assert.equal(state.cycle, 0);
});

// ---------------------------------------------------------------------------
// v2 — PreInvocation bloat alert, snapshots, and rolling/strict handoff
// ---------------------------------------------------------------------------

test("v2 PreInvocation: single-turn bloat alert fires once per transcript step", () => {
  const env = makeEnv("desktop", 10);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, 100000),
    planner(2, 140000, "big turn"),
  ]);
  const deps = hookDeps(env);

  const first = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Keep going",
    }),
    deps,
  );

  assert.ok(findStep(first, "Last turn added"));
  assert.match(injectedSystemText(first), /\+40,000 tokens/);
  assert.equal(readState(env).lastBloatWarnStep, 2);

  const second = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "Keep going",
    }),
    deps,
  );
  assert.equal(findStep(second, "Last turn added"), undefined);
});

test("v2 PreInvocation: silent workspace snapshot respects warn threshold and cooldown", () => {
  const env = makeEnv("desktop", 72);
  const calls = [];
  const snapshot = contentSnapshot();
  const deps = hookDeps(env, {
    collectSnapshotFn: (options) => {
      calls.push(options);
      return snapshot;
    },
  });

  const warned = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    cwd: env.cwd,
    artifactDirectoryPath: env.artifactDir,
  });
  assert.deepEqual(readState(env).workspaceSnapshot, snapshot);
  assert.equal(readState(env).lastSnapshotStep, 1);
  assert.ok(findStep(warned, "Context usage is 72%"));
  assert.equal(findStep(warned, "auto-handoff:snapshot"), undefined);

  // Same step stays inside the default cooldown.
  handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(calls.length, 1);

  writeConfig(env, { cooldownSteps: 0 });
  handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "Implement Task 4",
    }),
    deps,
  );
  assert.equal(calls.length, 2);
});

test("v2 PreInvocation: rolling handoff defaults on and escalates in strict/AFK modes", () => {
  const rollingEnv = makeEnv("desktop", 82);
  const rolling = handleHookEvent(
    hookPayload(rollingEnv, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    hookDeps(rollingEnv),
  );
  assert.ok(findStep(rolling, "<AUTO-HANDOFF-ROLLING>"));
  assert.equal(findStep(rolling, "<AUTO-HANDOFF-REQUIRED>"), undefined);
  assert.match(injectedSystemText(rolling), /finish the current subtask cleanly/i);

  const strictEnv = makeEnv("desktop", 82);
  writeConfig(strictEnv, { rollingHandoff: false });
  const strict = handleHookEvent(
    hookPayload(strictEnv, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    hookDeps(strictEnv),
  );
  assert.ok(findStep(strict, "<AUTO-HANDOFF-REQUIRED>"));

  const blockEnv = makeEnv("desktop", 82);
  writeConfig(blockEnv, { hardStopBehavior: "block" });
  const blocked = handleHookEvent(
    hookPayload(blockEnv, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    hookDeps(blockEnv),
  );
  assert.ok(findStep(blocked, "<AUTO-HANDOFF-REQUIRED>"));

  const afkEnv = makeEnv("desktop", 82);
  writeConfig(afkEnv, { autoContinue: { afkSuccessor: true } });
  const afk = handleHookEvent(
    hookPayload(afkEnv, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    hookDeps(afkEnv),
  );
  assert.ok(findStep(afk, "<AUTO-HANDOFF-REQUIRED>"));
});

test("v2 PreInvocation: rolling handoff carries chainDepth from the prior handoff", () => {
  const env = makeEnv("desktop", 82);
  writeHandoffWithDepth(env, 0, 2);

  const result = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "Implement Task 4",
    }),
    hookDeps(env),
  );

  assert.match(injectedSystemText(result), /cycle=0 chainDepth=2/);
});

test("v2 PostInvocation: appends snapshot once and emits a quiet rolling confirmation", () => {
  const env = makeEnv("desktop", 82);
  const handoffFile = writeHandoff(env, 0);
  saveSeededState(env, {
    surface: "desktop",
    phase: "HANDOFF_REQUESTED",
    handoffRequestedAt: Date.now() - 10_000,
    handoffPath: handoffFile,
    lastMetrics: {
      model: MODEL,
      usedTokens: tokensForPercent(82),
      limitTokens: LIMIT,
      percent: 82,
      stepIndex: 1,
    },
  });

  const calls = [];
  const snapshot = contentSnapshot();
  const result = handleHookEvent(hookPayload(env, "PostInvocation"), hookDeps(env, {
    collectSnapshotFn: (options) => {
      calls.push(options);
      return snapshot;
    },
  }));

  assert.equal(calls.length, 1);
  const state = readState(env);
  assert.equal(state.phase, "AWAITING_COMPACT");
  assert.deepEqual(state.workspaceSnapshot, snapshot);
  assert.equal(state.handoffWrittenAt, fs.statSync(handoffFile).mtimeMs);

  const updated = fs.readFileSync(handoffFile, "utf8");
  assert.match(updated, /<!-- auto-handoff:snapshot:start -->/);
  assert.match(updated, /## Git & Workspace Snapshot/);
  assert.match(updated, /Branch: `main`/);

  assert.ok(findStep(result, "<AUTO-HANDOFF-SAVED>"));
  assert.match(injectedSystemText(result), /Finish the current subtask cleanly/);
  assert.match(injectedUserMarkdown(result), /Run `\/compact` now/);
});

test("v2 PostInvocation: strict mode keeps the immediate-yield directive", () => {
  const env = makeEnv("desktop", 82);
  const handoffFile = writeHandoff(env, 0);
  writeConfig(env, { rollingHandoff: false });
  saveSeededState(env, {
    surface: "desktop",
    phase: "HANDOFF_REQUESTED",
    handoffRequestedAt: Date.now() - 10_000,
    handoffPath: handoffFile,
    workspaceSnapshot: contentSnapshot(),
  });

  const result = handleHookEvent(hookPayload(env, "PostInvocation"), hookDeps(env));

  assert.match(injectedSystemText(result), /Stop working now and yield immediately/);
  assert.equal(readState(env).phase, "AWAITING_COMPACT");
});

// ---------------------------------------------------------------------------
// v2 — Stop fallback synthesis snapshot
// ---------------------------------------------------------------------------

test("v2 Stop: fallback-synthesized HANDOFF.md also gets the verified snapshot", () => {
  const env = makeEnv("desktop", 82);
  const handoffFile = handoffFilePath(env);
  saveSeededState(env, {
    surface: "desktop",
    phase: "HANDOFF_REQUESTED",
    handoffRequestedAt: Date.now() - 10_000,
    handoffRetries: 1,
    handoffPath: handoffFile,
  });

  const result = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
      continuationActive: false,
    }),
    hookDeps(env, { collectSnapshotFn: () => contentSnapshot() }),
  );

  assert.deepEqual(result, {});
  const state = readState(env);
  assert.equal(state.phase, "AWAITING_COMPACT");
  assert.deepEqual(state.workspaceSnapshot, contentSnapshot());

  const synthesized = fs.readFileSync(handoffFile, "utf8");
  assert.match(synthesized, /auto-synthesized/i);
  assert.match(synthesized, /## Git & Workspace Snapshot/);
  assert.match(synthesized, /M scripts\/hook-runner\.mjs/);
});

// ---------------------------------------------------------------------------
// v2 — AFK successor spawning (async) and chain cap
// ---------------------------------------------------------------------------

test("v2 Stop async: AFK successor spawns once, persists result, and surfaces one notice", async () => {
  const env = makeEnv("desktop", 85);
  writeConfig(env, {
    autoContinue: { afkSuccessor: true, maxSuccessorChain: 3 },
  });
  const handoffFile = writeHandoffWithDepth(env, 1, 0);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    cycle: 1,
    successorSpawnedCycle: -1,
    handoffPath: handoffFile,
    handoffWrittenAt: Date.now() - 10_000,
    peakTokensBeforeCompact: tokensForPercent(82),
  });

  const spawnCalls = [];
  const deps = hookDeps(env, {
    spawnSuccessorFn: async (options) => {
      spawnCalls.push(options);
      return {
        status: "ok",
        newConversationId: "successor-conv",
        part: 2,
        chainDepth: 1,
        title: "Task [Part 2]",
      };
    },
  });
  const stopPayload = hookPayload(env, "Stop", {
    terminationReason: "NO_TOOL_CALL",
    executionNum: 1,
    continuationActive: false,
  });

  const result = await handleHookEventAsync(stopPayload, deps);
  assert.deepEqual(result, {});
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].conversationId, CONVERSATION_ID);
  assert.equal(spawnCalls[0].model, MODEL);
  assert.equal(spawnCalls[0].handoffPath, handoffFile);
  assert.equal(spawnCalls[0].chainDepth, 0);
  assert.match(spawnCalls[0].handoffContent, /chainDepth=0/);

  const spawnedState = readState(env);
  assert.equal(spawnedState.successorSpawnedCycle, 1);
  assert.equal(spawnedState.lastSuccessorResult.status, "ok");
  assert.equal(spawnedState.lastSuccessorResult.newConversationId, "successor-conv");
  assert.equal(spawnedState.lastSuccessorResult.part, 2);
  assert.equal(spawnedState.lastSuccessorResult.cycle, 1);
  assert.equal(spawnedState.lastSuccessorResult.notified, false);
  assert.ok(spawnedState.lastSuccessorResult.at > 0);

  // The spawn intent was persisted before the await, so a second Stop never
  // double-spawns the same cycle.
  await handleHookEventAsync(stopPayload, deps);
  assert.equal(spawnCalls.length, 1);

  const notice = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "continue",
    }),
    hookDeps(env),
  );
  assert.ok(findStep(notice, "<AUTO-HANDOFF-SUCCESSOR>"));
  assert.match(injectedUserMarkdown(notice), /Continue in Part 2/);
  assert.match(injectedUserMarkdown(notice), /conversation:\/\/successor-conv/);
  assert.equal(readState(env).lastSuccessorResult.notified, true);

  const secondNotice = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 1,
      lastUserInput: "continue",
    }),
    hookDeps(env),
  );
  assert.equal(findStep(secondNotice, "<AUTO-HANDOFF-SUCCESSOR>"), undefined);

  const logPath = path.join(env.dataDir, "logs", "auto-handoff.log");
  assert.match(fs.readFileSync(logPath, "utf8"), /successor-spawned/);
});

test("v2 Stop async: successor error is persisted and surfaced once; thrown spawns fail open", async () => {
  const env = makeEnv("desktop", 85);
  writeConfig(env, { autoContinue: { afkSuccessor: true } });
  const handoffFile = writeHandoffWithDepth(env, 0, 1);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    cycle: 0,
    successorSpawnedCycle: -1,
    handoffPath: handoffFile,
  });

  const deps = hookDeps(env, {
    spawnSuccessorFn: async () => ({ status: "error", error: "service offline" }),
  });
  const result = await handleHookEventAsync(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
    }),
    deps,
  );

  assert.deepEqual(result, {});
  assert.equal(readState(env).lastSuccessorResult.status, "error");
  assert.match(readState(env).lastSuccessorResult.error, /service offline/);

  const notice = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "continue",
    }),
    hookDeps(env),
  );
  assert.ok(findStep(notice, "<AUTO-HANDOFF-SUCCESSOR-ERROR>"));
  assert.match(injectedUserMarkdown(notice), /Successor spawn failed/);

  // A throwing injected spawner is caught and persisted as an error outcome.
  const throwEnv = makeEnv("desktop", 85);
  writeConfig(throwEnv, { autoContinue: { afkSuccessor: true } });
  const throwHandoff = writeHandoffWithDepth(throwEnv, 0, 0);
  saveSeededState(throwEnv, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    cycle: 0,
    successorSpawnedCycle: -1,
    handoffPath: throwHandoff,
  });
  const thrown = await handleHookEventAsync(
    hookPayload(throwEnv, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
    }),
    hookDeps(throwEnv, {
      spawnSuccessorFn: async () => {
        throw new Error("network down");
      },
    }),
  );

  assert.deepEqual(thrown, {});
  assert.equal(readState(throwEnv).lastSuccessorResult.status, "error");
  assert.match(readState(throwEnv).lastSuccessorResult.error, /network down/);
});

test("v2 Stop: maxSuccessorChain cap prevents a spawn past the configured depth", async () => {
  const env = makeEnv("desktop", 85);
  writeConfig(env, { autoContinue: { afkSuccessor: true, maxSuccessorChain: 3 } });
  const handoffFile = writeHandoffWithDepth(env, 2, 3);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    cycle: 2,
    successorSpawnedCycle: -1,
    handoffPath: handoffFile,
  });

  let spawns = 0;
  const result = await handleHookEventAsync(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
    }),
    hookDeps(env, {
      spawnSuccessorFn: async () => {
        spawns += 1;
        return { status: "ok", newConversationId: "nope", part: 5, chainDepth: 4 };
      },
    }),
  );

  assert.deepEqual(result, {});
  assert.equal(spawns, 0);
  assert.equal(readState(env).successorSpawnedCycle, -1);
  assert.equal(readState(env).lastSuccessorResult, null);
});

test("v2 Stop: AFK successor is Desktop/IDE-only; CLI keeps the detached worker", async () => {
  const env = makeEnv("cli", 85);
  writeConfig(env, { autoContinue: { afkSuccessor: true } });
  const handoffFile = writeHandoffWithDepth(env, 0, 0);
  saveSeededState(env, {
    surface: "cli",
    phase: "AWAITING_COMPACT",
    cycle: 0,
    successorSpawnedCycle: -1,
    cliSpawnedCycle: -1,
    handoffPath: handoffFile,
  });

  let successorSpawns = 0;
  const workerCalls = [];
  const result = await handleHookEventAsync(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
    }),
    hookDeps(env, {
      spawnSuccessorFn: async () => {
        successorSpawns += 1;
        return { status: "ok", newConversationId: "x", part: 2, chainDepth: 1 };
      },
      spawnWorker: (job) => workerCalls.push(job),
    }),
  );

  assert.deepEqual(result, {});
  assert.equal(successorSpawns, 0);
  assert.equal(workerCalls.length, 1);
  assert.equal(readState(env).lastSuccessorResult, null);
});

test("v2 hook CLI: runCli awaits the async AFK path and still fails open", () => {
  const env = makeEnv("desktop", 85);
  writeConfig(env, { autoContinue: { afkSuccessor: true } });
  const handoffFile = writeHandoffWithDepth(env, 0, 0);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    cycle: 0,
    successorSpawnedCycle: -1,
    handoffPath: handoffFile,
  });

  const childEnv = { ...process.env, PLUGIN_DATA: env.dataDir };
  delete childEnv.ANTIGRAVITY_LS_ADDRESS;
  delete childEnv.ANTIGRAVITY_CSRF_TOKEN;

  const child = spawnSync(process.execPath, [HOOK_RUNNER], {
    input: JSON.stringify(
      hookPayload(env, "Stop", {
        terminationReason: "NO_TOOL_CALL",
        executionNum: 1,
      }),
    ),
    encoding: "utf8",
    timeout: 15000,
    env: childEnv,
  });

  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "{}");
  const state = readState(env);
  assert.equal(state.successorSpawnedCycle, 0);
  assert.equal(state.lastSuccessorResult.status, "error");
  assert.match(state.lastSuccessorResult.error, /ANTIGRAVITY_/);
  assert.equal(state.lastSuccessorResult.notified, false);
});

// ---------------------------------------------------------------------------
// v2 — Opt-in auto-continue until done
// ---------------------------------------------------------------------------

test("v2 Stop: untilDone continues on pending work, stops on questions, and respects the cap", () => {
  const env = makeEnv("desktop", 10);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, 20000, "Phase summary. No question here."),
  ]);
  writeArtifact(env, "TASKS.md", "# Tasks\n\n- [ ] Finish V2-3\n");
  writeConfig(env, {
    autoContinue: { untilDone: true, maxAutoContinues: 2 },
  });
  saveSeededState(env, { surface: "desktop", phase: "IDLE" });

  const stop = () =>
    handleHookEvent(
      hookPayload(env, "Stop", {
        terminationReason: "NO_TOOL_CALL",
        executionNum: 1,
        continuationActive: false,
      }),
      hookDeps(env),
    );

  const first = stop();
  assert.equal(first.decision, "continue");
  assert.match(first.reason, /AUTO-CONTINUE: Unfinished work remains/);
  assert.match(first.reason, /Remaining auto-continues: 1/);
  assert.equal(readState(env).consecutiveAutoContinues, 1);

  const second = stop();
  assert.equal(second.decision, "continue");
  assert.equal(readState(env).consecutiveAutoContinues, 2);

  const third = stop();
  assert.deepEqual(third, {});
  assert.equal(readState(env).consecutiveAutoContinues, 2);
});

test("v2 Stop: untilDone allows stop when the model asks a question", () => {
  const env = makeEnv("desktop", 10);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, 20000, "Implementation complete.\n\nShould I proceed with deployment?"),
  ]);
  writeArtifact(env, "TASKS.md", "# Tasks\n\n- [ ] Finish V2-3\n");
  writeConfig(env, {
    autoContinue: { untilDone: true, maxAutoContinues: 5 },
  });
  saveSeededState(env, { surface: "desktop", phase: "IDLE" });

  const result = handleHookEvent(
    hookPayload(env, "Stop", {
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
    }),
    hookDeps(env),
  );

  assert.deepEqual(result, {});
  assert.equal(readState(env).consecutiveAutoContinues, 0);
});

test("v2 PreInvocation: a real human turn resets consecutiveAutoContinues but resume prompts do not", () => {
  const env = makeEnv("desktop", 10);
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, 20000, "summary"),
  ]);

  saveSeededState(env, {
    surface: "desktop",
    phase: "IDLE",
    consecutiveAutoContinues: 2,
    consecutiveAutoCompacts: 2,
  });
  handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput: "A brand new human request",
    }),
    hookDeps(env),
  );
  assert.equal(readState(env).consecutiveAutoContinues, 0);
  assert.equal(readState(env).consecutiveAutoCompacts, 0);

  saveSeededState(env, {
    surface: "desktop",
    phase: "IDLE",
    consecutiveAutoContinues: 2,
    consecutiveAutoCompacts: 2,
  });
  handleHookEvent(
    hookPayload(env, "PreInvocation", {
      invocationNum: 0,
      lastUserInput:
        "Continue immediately from the restored HANDOFF.md in this same session.",
    }),
    hookDeps(env),
  );
  assert.equal(readState(env).consecutiveAutoContinues, 2);
  assert.equal(readState(env).consecutiveAutoCompacts, 2);
});

// ---------------------------------------------------------------------------
// Regression — hook inherits shared canonical modelContextLimits (512k) when PLUGIN_DATA points to a surface dir
// ---------------------------------------------------------------------------

test("regression: hook inherits shared canonical modelContextLimits (512k) when PLUGIN_DATA points to a surface dir", () => {
  const env = makeEnv("desktop", 10);
  // Simulate Antigravity Desktop passing PLUGIN_DATA to a surface dir with no
  // local config.json, while Settings UI wrote 512k to the shared canonical file.
  const surfacePluginData = path.join(env.root, "antigravity", "plugin_data", "auto-handoff");
  const sharedConfigPath = path.join(env.root, "shared-canonical", "config.json");
  fs.mkdirSync(path.dirname(sharedConfigPath), { recursive: true });
  fs.writeFileSync(
    sharedConfigPath,
    JSON.stringify({
      warnPercent: 70,
      handoffPercent: 80,
      hardStopPercent: 90,
      modelContextLimits: {
        "gemini-4-neon-*": 512000,
      },
    }),
    "utf8",
  );

  // 260,000 tokens is >100% of 256k (would wrongly trigger HANDOFF_REQUESTED)
  // but only 50.8% of 512k (must remain IDLE!).
  writeTranscript(env.transcriptPath, [
    userInput(0),
    planner(1, 260000, "deep work on 512k window", "gemini-4-neon-high"),
  ]);

  const result = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      modelName: "auto",
      invocationNum: 0,
      lastUserInput: "Keep going",
    }),
    {
      // NOTE: omit explicit `dataDir` just like real `runCli()` does!
      env: { PLUGIN_DATA: surfacePluginData },
      sharedGlobalPath: sharedConfigPath,
      usageMonitorPaths: [],
      now: () => env.clock,
    },
  );

  assert.deepEqual(result, {}, "260k / 512k (50.8%) must NOT trigger warn or handoff");
  const persisted = JSON.parse(
    fs.readFileSync(getStatePath(surfacePluginData, CONVERSATION_ID), "utf8"),
  );
  assert.equal(persisted.phase, "IDLE");
  assert.equal(persisted.lastMetrics.limitTokens, 512000);
  assert.ok(
    persisted.lastMetrics.percent > 50 && persisted.lastMetrics.percent < 52,
    `expected ~50.8%, got ${persisted.lastMetrics.percent}`,
  );
});

// ---------------------------------------------------------------------------
// Regression — live Desktop /compact flow (CHECKPOINT before post-compact PLANNER_RESPONSE)
// ---------------------------------------------------------------------------

test("regression: post-/compact Stop + immediate PreInvocation do NOT treat pre-checkpoint tokens as live usage", () => {
  const env = makeEnv("desktop", 10);
  writeConfig(env, {
    warnPercent: 70,
    handoffPercent: 80,
    hardStopPercent: 90,
    modelContextLimits: { "gemini-4-neon-*": 512000 },
  });

  // Exact real Antigravity transcript shape right after /compact:
  // CHECKPOINT(572) is the last entry; no post-checkpoint PLANNER_RESPONSE yet.
  writeTranscript(env.transcriptPath, [
    userInput(0, "build v0.2.0"),
    planner(569, 496615, "v0.2.0 complete", "gemini-4-neon-high"),
    userInput(571, "/compact"),
    checkpoint(572),
  ]);

  const handoffFile = writeHandoff(env, 0);
  saveSeededState(env, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    handoffPath: handoffFile,
    handoffWrittenStep: 569,
    peakTokensBeforeCompact: 0,
    lastMetrics: {
      model: "gemini-4-neon-high",
      usedTokens: 263791,
      limitTokens: 512000,
      percent: 51.5,
      stepIndex: 500,
    },
  });

  const nowMs = Date.now();
  const deps = hookDeps(env, { now: () => nowMs });

  // 1. Stop immediately after /compact: resumes cleanly with true pre-compact
  //    token count (496,615) and NOT "263,791 → 496,615".
  const resumed = handleHookEvent(
    hookPayload(env, "Stop", {
      modelName: "auto",
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    deps,
  );
  assert.equal(resumed.decision, "continue");
  assert.match(resumed.reason, /from 496,615 tokens/);
  assert.doesNotMatch(resumed.reason, /263,791 → 496,615/);

  // 2. Immediately following PreInvocation (step 573 SYSTEM_MESSAGE injected,
  //    still NO post-checkpoint PLANNER_RESPONSE): MUST stay IDLE and return {}.
  appendTranscript(env.transcriptPath, [
    { step_index: 573, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "Stop hook blocked termination" },
  ]);
  const pre = handleHookEvent(
    hookPayload(env, "PreInvocation", {
      modelName: "auto",
      invocationNum: 0,
      lastUserInput: "/compact",
    }),
    deps,
  );
  assert.deepEqual(pre, {}, "PreInvocation right after /compact must NOT trigger handoff on pre-checkpoint tokens");
  assert.equal(readState(env).phase, "IDLE");
  assert.equal(readState(env).lastMetrics.usedTokens, 0);

  // 3. First post-compact PLANNER_RESPONSE arrives at 39,274 tokens (7.7%):
  //    Stop MUST NOT block asking for HANDOFF.md!
  appendTranscript(env.transcriptPath, [
    planner(574, 39274, "Resumed cleanly.", "gemini-4-neon-high"),
  ]);
  const postStop = handleHookEvent(
    hookPayload(env, "Stop", {
      modelName: "auto",
      terminationReason: "NO_TOOL_CALL",
      executionNum: 1,
      continuationActive: false,
    }),
    deps,
  );
  assert.deepEqual(postStop, {});
  assert.equal(readState(env).phase, "IDLE");
});

test("regression: stale HANDOFF.md, drifted HANDOFF.md, consumed HANDOFF.md, and old plan artifacts do NOT falsely resume on /compact", () => {
  const nowMs = Date.now();
  const sixDaysAgo = new Date(nowMs - 6 * 24 * 60 * 60 * 1000);
  const twelveHoursAgo = new Date(nowMs - 12 * 60 * 60 * 1000);

  // Case A: 6-day-old untracked HANDOFF.md + 6-day-old plan artifact with `- [ ]`
  const envOld = makeEnv("desktop", 90);
  writeTranscript(envOld.transcriptPath, [
    userInput(0, "old task"),
    planner(569, 240000, "done"),
    userInput(571, "/compact"),
    checkpoint(572),
  ]);
  const oldHandoff = writeHandoff(envOld, 0);
  fs.utimesSync(oldHandoff, sixDaysAgo, sixDaysAgo);
  writeArtifact(envOld, "old-plan.md", "# Plan\n- [ ] Old step 1\n");
  fs.utimesSync(path.join(envOld.artifactDir, "old-plan.md"), sixDaysAgo, sixDaysAgo);
  saveSeededState(envOld, { surface: "desktop", phase: "IDLE", handoffPath: oldHandoff });

  const oldResult = handleHookEvent(
    hookPayload(envOld, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    hookDeps(envOld, { now: () => nowMs }),
  );
  assert.deepEqual(oldResult, {}, "6-day-old untracked HANDOFF.md and old plan must not trigger instant resume");

  // Case B: Tracked HANDOFF.md written 40 steps before /compact (session moved on!)
  const envDrift = makeEnv("desktop", 90);
  writeTranscript(envDrift.transcriptPath, [
    userInput(0, "work"),
    planner(139, 240000, "much later work"),
    checkpoint(140),
  ]);
  const driftHandoff = writeHandoff(envDrift, 0);
  saveSeededState(envDrift, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    handoffPath: driftHandoff,
    handoffWrittenStep: 100,
  });

  const driftResult = handleHookEvent(
    hookPayload(envDrift, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    hookDeps(envDrift, { now: () => nowMs }),
  );
  assert.deepEqual(driftResult, {}, "HANDOFF.md written >25 steps before checkpoint must be treated as stale");

  // Case C: Legitimate overnight pause — HANDOFF.md written 12h ago at step 100,
  // compacted next morning at step 101 (drift = 1 <= 25) MUST still rehydrate!
  const envOvernight = makeEnv("desktop", 90);
  writeTranscript(envOvernight.transcriptPath, [
    userInput(0, "work"),
    planner(100, 240000, "saved handoff"),
    checkpoint(101),
  ]);
  const overnightHandoff = writeHandoff(envOvernight, 0);
  fs.utimesSync(overnightHandoff, twelveHoursAgo, twelveHoursAgo);
  saveSeededState(envOvernight, {
    surface: "desktop",
    phase: "AWAITING_COMPACT",
    handoffPath: overnightHandoff,
    handoffWrittenStep: 100,
  });

  const overnightResult = handleHookEvent(
    hookPayload(envOvernight, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    hookDeps(envOvernight, { now: () => nowMs }),
  );
  assert.equal(overnightResult.decision, "continue", "tracked HANDOFF.md after overnight pause with low step drift must still rehydrate");

  // Case D: Already-consumed HANDOFF.md must NOT sneak through extractPendingWork on second /compact!
  const envConsumed = makeEnv("desktop", 50);
  writeTranscript(envConsumed.transcriptPath, [
    userInput(0, "work"),
    planner(10, 120000, "after first compact"),
    checkpoint(11),
  ]);
  const consumedHandoff = writeHandoff(envConsumed, 0);
  const consumedStat = fs.statSync(consumedHandoff);
  saveSeededState(envConsumed, {
    surface: "desktop",
    phase: "IDLE",
    cycle: 1,
    lastCheckpointStep: 5,
    rehydratedCheckpointStep: 5,
    rehydratedHandoffMtime: consumedStat.mtimeMs,
    handoffPath: consumedHandoff,
  });

  const consumedResult = handleHookEvent(
    hookPayload(envConsumed, "Stop", {
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      executionNum: 0,
      continuationActive: false,
    }),
    hookDeps(envConsumed, { now: () => nowMs }),
  );
  assert.deepEqual(consumedResult, {}, "already-consumed HANDOFF.md must not bypass rehydratedHandoffMtime via extractPendingWork");
});
