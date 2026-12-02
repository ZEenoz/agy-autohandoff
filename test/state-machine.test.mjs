import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createInitialState,
  getStatePath,
  loadState,
  saveState,
  resolveHandoffPath,
  inspectHandoffFile,
  synthesizeFallbackHandoff,
  appendLog,
} from "../scripts/lib/state.mjs";

import {
  buildWarnStep,
  buildHandoffRequestStep,
  buildYieldAfterHandoffStep,
  buildHardStopStep,
  buildRehydrateStep,
  buildWorkerFailureStep,
} from "../scripts/lib/prompts.mjs";

const tempDirs = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-state-"));
  tempDirs.push(dir);
  return dir;
}

function writeHandoff(dir, name, contents) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, "utf8");
  return file;
}

function expectedInitialState(conversationId, surface = "unknown") {
  return {
    conversationId,
    surface,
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

function assertSystemEnvelope(step) {
  assert.equal(typeof step, "object");
  assert.deepEqual(Object.keys(step), ["systemMessage"]);
  assert.equal(typeof step.systemMessage.systemMessage, "string");
  assert.ok(step.systemMessage.systemMessage.length > 0);
  assert.equal(typeof step.systemMessage.metadata.user_markdown, "string");
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// State shape & paths
// ---------------------------------------------------------------------------

test("createInitialState matches the exact Spec §7 schema and defaults", () => {
  assert.deepEqual(createInitialState("conv-1"), expectedInitialState("conv-1"));
  assert.deepEqual(
    createInitialState("conv-2", "desktop"),
    expectedInitialState("conv-2", "desktop"),
  );
});

test("createInitialState returns isolated lastMetrics objects", () => {
  const first = createInitialState("a");
  first.lastMetrics.usedTokens = 123;
  const second = createInitialState("b");
  assert.equal(second.lastMetrics.usedTokens, 0);
});

test("getStatePath builds a safe state filename without traversal", () => {
  const dir = makeTmpDir();
  const simple = getStatePath(dir, "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab");
  assert.equal(path.dirname(simple), path.join(dir, "state"));
  assert.equal(path.basename(simple), "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab.json");

  const hostile = getStatePath(dir, "../../evil/conversation id?.json\\x");
  const base = path.basename(hostile);
  assert.ok(!base.includes("/"));
  assert.ok(!base.includes("\\"));
  assert.ok(!base.includes(".."));
  assert.equal(path.dirname(hostile), path.join(dir, "state"));

  const windowsReserved = getStatePath(dir, "CON");
  assert.notEqual(path.basename(windowsReserved).toLowerCase(), "con.json");
});

// ---------------------------------------------------------------------------
// Atomic persistence + Review Focus #2: corrupt state fails open
// ---------------------------------------------------------------------------

test("saveState then loadState round-trips every state field", () => {
  const dir = makeTmpDir();
  const state = createInitialState("conv-roundtrip", "cli");
  Object.assign(state, {
    phase: "AWAITING_COMPACT",
    cycle: 2,
    consecutiveAutoCompacts: 1,
    lastCheckpointStep: 42,
    lastTriggerStep: 37,
    handoffPath: path.join(dir, "HANDOFF.md"),
    handoffRequestedAt: 111,
    handoffWrittenAt: 222,
    rehydratedHandoffMtime: 333,
    handoffRetries: 1,
    peakTokensBeforeCompact: 210000,
    cliSpawnedCycle: 2,
    lastWorkerResult: { status: "ok", cycle: 2, notified: true },
  });
  state.lastMetrics = {
    model: "gemini-4-hydrogen-high",
    usedTokens: 106922,
    limitTokens: 256000,
    percent: 41.8,
    stepIndex: 51,
  };

  saveState(dir, state);
  assert.deepEqual(loadState(dir, "conv-roundtrip"), state);
});

test("saveState writes atomically without leaving temp files", () => {
  const dir = makeTmpDir();
  const state = createInitialState("atomic");
  saveState(dir, state);
  saveState(dir, { ...state, cycle: 1 });

  const stateDir = path.join(dir, "state");
  const files = fs.readdirSync(stateDir);
  assert.deepEqual(files, ["atomic.json"]);
  assert.equal(loadState(dir, "atomic").cycle, 1);
});

test("loadState fails open to createInitialState when the file is missing", () => {
  const dir = makeTmpDir();
  assert.deepEqual(loadState(dir, "missing"), createInitialState("missing"));
});

test("loadState recovers cleanly from corrupt JSON (Review Focus #2)", () => {
  const dir = makeTmpDir();
  const statePath = getStatePath(dir, "corrupt");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, '{"conversationId": "corrupt", "phase":', "utf8");

  assert.deepEqual(loadState(dir, "corrupt"), createInitialState("corrupt"));
});

test("loadState merges partial state with defaults and keeps the requested id", () => {
  const dir = makeTmpDir();
  const statePath = getStatePath(dir, "partial");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      conversationId: "someone-else",
      phase: "UNKNOWN_PHASE",
      isSubagent: "yes",
      handoffRetries: 9,
      lastMetrics: { usedTokens: 1500 },
    }),
    "utf8",
  );

  const state = loadState(dir, "partial");
  assert.equal(state.conversationId, "partial");
  assert.equal(state.phase, "IDLE");
  assert.equal(state.isSubagent, false);
  assert.equal(state.handoffRetries, 9);
  assert.equal(state.lastMetrics.usedTokens, 1500);
  assert.equal(state.lastMetrics.limitTokens, 256000);
});

test("saveState can overwrite a corrupt state file", () => {
  const dir = makeTmpDir();
  const statePath = getStatePath(dir, "repair");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "{broken", "utf8");

  saveState(dir, createInitialState("repair"));
  assert.deepEqual(loadState(dir, "repair"), createInitialState("repair"));
});

// ---------------------------------------------------------------------------
// HANDOFF.md path resolution
// ---------------------------------------------------------------------------

test("resolveHandoffPath auto prefers the artifact directory", () => {
  const cwd = makeTmpDir();
  const artifacts = path.join(cwd, "brain", "session with spaces");
  assert.equal(
    resolveHandoffPath({ handoffFile: "auto", artifactDirectoryPath: artifacts, cwd }),
    path.join(artifacts, "HANDOFF.md"),
  );
});

test("resolveHandoffPath auto falls back to <cwd>/.agents/HANDOFF.md", () => {
  const cwd = path.join(makeTmpDir(), "workspace with spaces");
  assert.equal(
    resolveHandoffPath({ handoffFile: "auto", cwd }),
    path.join(cwd, ".agents", "HANDOFF.md"),
  );
  assert.equal(
    resolveHandoffPath({ handoffFile: "auto", artifactDirectoryPath: "   ", cwd }),
    path.join(cwd, ".agents", "HANDOFF.md"),
  );
});

test("resolveHandoffPath resolves custom relative paths from cwd", () => {
  const cwd = path.join(makeTmpDir(), "my project");
  assert.equal(
    resolveHandoffPath({ handoffFile: "notes/HANDOFF.md", cwd }),
    path.resolve(cwd, "notes", "HANDOFF.md"),
  );
});

test("resolveHandoffPath keeps absolute custom paths unchanged", () => {
  const cwd = makeTmpDir();
  const absolute = path.join(makeTmpDir(), "outside", "MY-HANDOFF.md");
  assert.equal(resolveHandoffPath({ handoffFile: absolute, cwd }), absolute);
});

// ---------------------------------------------------------------------------
// Review Focus #3: ownership, freshness data, and safe truncation
// ---------------------------------------------------------------------------

test("inspectHandoffFile reports a missing file without throwing", () => {
  const dir = makeTmpDir();
  assert.deepEqual(inspectHandoffFile(path.join(dir, "nope.md"), { conversationId: "c1" }), {
    exists: false,
    mtimeMs: 0,
    ownerMatches: false,
    content: "",
    cycle: null,
    chainDepth: null,
  });
});

test("inspectHandoffFile parses a matching ownership header", () => {
  const dir = makeTmpDir();
  const file = writeHandoff(
    dir,
    "HANDOFF.md",
    "<!-- auto-handoff: conversationId=conv-abc cycle=3 -->\n# Handoff\n\n## Exact Next Step\nRun tests.\n",
  );
  const info = inspectHandoffFile(file, { conversationId: "conv-abc" });
  assert.equal(info.exists, true);
  assert.ok(info.mtimeMs > 0);
  assert.equal(info.ownerMatches, true);
  assert.equal(info.cycle, 3);
  assert.match(info.content, /Exact Next Step/);
});

test("inspectHandoffFile accepts a header with loose whitespace", () => {
  const dir = makeTmpDir();
  const file = writeHandoff(
    dir,
    "HANDOFF.md",
    "<!--   auto-handoff:  conversationId=conv-xyz   cycle=7   -->\nbody\n",
  );
  const info = inspectHandoffFile(file, { conversationId: "conv-xyz" });
  assert.equal(info.ownerMatches, true);
  assert.equal(info.cycle, 7);
});

test("inspectHandoffFile rejects a shared .agents/HANDOFF.md from another conversation (Review Focus #3)", () => {
  const dir = makeTmpDir();
  const cwd = makeTmpDir();
  const shared = writeHandoff(
    cwd,
    path.join(".agents", "HANDOFF.md"),
    "<!-- auto-handoff: conversationId=other-conversation cycle=0 -->\n# Other session\n",
  );
  const info = inspectHandoffFile(shared, {
    conversationId: "mine",
    artifactDirectoryPath: path.join(dir, "mine-artifacts"),
  });
  assert.equal(info.exists, true);
  assert.equal(info.ownerMatches, false);
  assert.equal(info.cycle, 0);
});

test("inspectHandoffFile rejects a foreign header even inside our artifact directory", () => {
  const artifacts = makeTmpDir();
  const file = writeHandoff(
    artifacts,
    "HANDOFF.md",
    "<!-- auto-handoff: conversationId=other cycle=1 -->\nbody\n",
  );
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: artifacts,
  });
  assert.equal(info.ownerMatches, false);
});

test("inspectHandoffFile accepts an unheadered file strictly inside our artifact directory", () => {
  const artifacts = makeTmpDir();
  const file = writeHandoff(artifacts, "HANDOFF.md", "# Handoff without header\n");
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: artifacts,
  });
  assert.equal(info.ownerMatches, true);
  assert.equal(info.cycle, null);
});

test("inspectHandoffFile rejects an unheadered file outside our artifact directory", () => {
  const file = writeHandoff(makeTmpDir(), "HANDOFF.md", "# no header\n");
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: makeTmpDir(),
  });
  assert.equal(info.ownerMatches, false);
});

test("inspectHandoffFile accepts a matching header even outside our artifact directory", () => {
  const file = writeHandoff(
    makeTmpDir(),
    "HANDOFF.md",
    "<!-- auto-handoff: conversationId=mine cycle=4 -->\nbody\n",
  );
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: makeTmpDir(),
  });
  assert.equal(info.ownerMatches, true);
});

test("inspectHandoffFile treats a malformed auto-handoff header as foreign", () => {
  const artifacts = makeTmpDir();
  const file = writeHandoff(artifacts, "HANDOFF.md", "<!-- auto-handoff: garbage -->\nbody\n");
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: artifacts,
  });
  assert.equal(info.ownerMatches, false);
  assert.equal(info.cycle, null);
});

test("inspectHandoffFile truncates content above 12 KB with a clean note", () => {
  const artifacts = makeTmpDir();
  const header = "<!-- auto-handoff: conversationId=mine cycle=0 -->\n";
  const file = writeHandoff(artifacts, "HANDOFF.md", header + "x".repeat(30000));
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: artifacts,
  });

  assert.ok(Buffer.byteLength(info.content, "utf8") <= 12288);
  assert.ok(info.content.startsWith(header));
  assert.match(info.content, /truncated/i);
  assert.ok(!info.content.includes("\uFFFD"));
});

test("inspectHandoffFile truncates multi-byte UTF-8 without splitting characters", () => {
  const artifacts = makeTmpDir();
  const header = "<!-- auto-handoff: conversationId=mine cycle=2 -->\n";
  const file = writeHandoff(artifacts, "HANDOFF.md", `${header}${"😀".repeat(8000)}`);
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: artifacts,
  });

  assert.ok(Buffer.byteLength(info.content, "utf8") <= 12288);
  assert.ok(!info.content.includes("\uFFFD"));
  assert.match(info.content, /truncated/i);
  // Buffer round-trip proves the string is valid UTF-8.
  assert.equal(Buffer.from(info.content, "utf8").toString("utf8"), info.content);
});

test("inspectHandoffFile leaves content of exactly 12 KB untouched", () => {
  const artifacts = makeTmpDir();
  const content = "a".repeat(12288);
  const file = writeHandoff(artifacts, "HANDOFF.md", content);
  const info = inspectHandoffFile(file, {
    conversationId: "mine",
    artifactDirectoryPath: artifacts,
  });
  assert.equal(info.content, content);
  assert.equal(Buffer.byteLength(info.content, "utf8"), 12288);
});

// ---------------------------------------------------------------------------
// Fallback handoff synthesis
// ---------------------------------------------------------------------------

test("synthesizeFallbackHandoff writes UTF-8 Markdown with header, inputs, and metrics", () => {
  const dir = makeTmpDir();
  const handoffPath = path.join(dir, "nested dir", "brain", "HANDOFF.md");
  const metrics = {
    model: "gemini-4-hydrogen-high",
    inputTokens: 4174,
    cacheReadTokens: 102748,
    outputTokens: 512,
    usedTokens: 106922,
    limitTokens: 256000,
    percent: 41.8,
    recentUserInputs: ["first request", "second request"],
    lastModelSummary: "Implemented the state store and prompts.",
  };
  const cwd = "C:\\work\\my project";

  const before = Date.now();
  const result = synthesizeFallbackHandoff({
    handoffPath,
    conversationId: "conv-fallback",
    cycle: 2,
    lastUserInput: "finish task 3",
    metrics,
    cwd,
  });
  const after = Date.now();

  assert.equal(typeof result.writtenAt, "number");
  assert.ok(result.writtenAt >= before && result.writtenAt <= after);

  const raw = fs.readFileSync(handoffPath, "utf8");
  const firstLine = raw.split(/\r?\n/, 1)[0];
  assert.equal(firstLine, "<!-- auto-handoff: conversationId=conv-fallback cycle=2 -->");
  assert.match(raw, /auto-synthesized/i);
  assert.match(raw, /finish task 3/);
  assert.match(raw, /first request/);
  assert.match(raw, /second request/);
  assert.match(raw, /Implemented the state store and prompts\./);
  assert.match(raw, /106,922/);
  assert.match(raw, /256,000/);
  assert.match(raw, /41\.8%/);
  assert.match(raw, new RegExp(cwd.replace(/\\/g, "\\\\")));

  // Valid UTF-8 round-trip.
  assert.equal(Buffer.from(raw, "utf8").toString("utf8"), raw);
  const files = fs.readdirSync(path.dirname(handoffPath));
  assert.deepEqual(files, ["HANDOFF.md"]);
});

test("synthesizeFallbackHandoff tolerates missing metrics and input", () => {
  const dir = makeTmpDir();
  const handoffPath = path.join(dir, "HANDOFF.md");
  assert.doesNotThrow(() =>
    synthesizeFallbackHandoff({
      handoffPath,
      conversationId: "c",
      cycle: 0,
      cwd: dir,
    }),
  );
  const raw = fs.readFileSync(handoffPath, "utf8");
  assert.equal(raw.split(/\r?\n/, 1)[0], "<!-- auto-handoff: conversationId=c cycle=0 -->");
  assert.match(raw, /not available/i);
});

// ---------------------------------------------------------------------------
// NDJSON diagnostics log
// ---------------------------------------------------------------------------

test("appendLog writes parseable NDJSON lines under <dataDir>/logs", () => {
  const dir = makeTmpDir();
  appendLog(dir, { event: "first", ok: true });
  appendLog(dir, { event: "second", value: 42 });

  const logPath = path.join(dir, "logs", "auto-handoff.log");
  const lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { event: "first", ok: true });
  assert.deepEqual(JSON.parse(lines[1]), { event: "second", value: 42 });
});

test("appendLog rotates the log above 256 KB", () => {
  const dir = makeTmpDir();
  const logPath = path.join(dir, "logs", "auto-handoff.log");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, "z".repeat(270000), "utf8");

  appendLog(dir, { event: "after-rotation" });

  const main = fs.readFileSync(logPath, "utf8");
  assert.ok(Buffer.byteLength(main, "utf8") < 262144);
  assert.deepEqual(JSON.parse(main.trim()), { event: "after-rotation" });
  assert.equal(fs.statSync(`${logPath}.1`).size, 270000);
});

test("appendLog fails silently on IO errors and unserializable entries", () => {
  const dir = makeTmpDir();
  const blocked = path.join(dir, "not-a-directory");
  fs.writeFileSync(blocked, "file", "utf8");

  assert.doesNotThrow(() => appendLog(blocked, { event: "io-error" }));
  assert.doesNotThrow(() => appendLog(dir, { event: "bigint", value: 1n }));
  assert.doesNotThrow(() => appendLog(dir, undefined));
  assert.doesNotThrow(() => appendLog(null, { event: "no-dir" }));
});

// ---------------------------------------------------------------------------
// Prompt envelopes
// ---------------------------------------------------------------------------

test("buildWarnStep returns a valid lightweight system envelope", () => {
  const step = buildWarnStep({
    percent: 72,
    usedTokens: 184320,
    limitTokens: 256000,
    handoffPercent: 80,
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);
  assert.match(step.systemMessage.systemMessage, /72%/);
  assert.match(step.systemMessage.systemMessage, /184,320/);
  assert.match(step.systemMessage.systemMessage, /80%/);
  assert.match(step.systemMessage.metadata.user_markdown, /72%/);
  assert.match(step.systemMessage.metadata.user_markdown, /80%/);
});

test("buildWarnStep omits the banner when showStatusBanner is false", () => {
  const step = buildWarnStep({
    percent: 72,
    usedTokens: 1,
    limitTokens: 2,
    handoffPercent: 80,
    showStatusBanner: false,
  });
  assertSystemEnvelope(step);
  assert.equal(step.systemMessage.metadata.user_markdown, "");
});

test("buildHandoffRequestStep includes the exact ownership header and immediate-yield directive", () => {
  const step = buildHandoffRequestStep({
    percent: 82,
    usedTokens: 209920,
    limitTokens: 256000,
    handoffPath: "C:\\Users\\napha\\brain\\conv\\HANDOFF.md",
    conversationId: "conv-123",
    cycle: 1,
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);

  const text = step.systemMessage.systemMessage;
  assert.match(text, /<AUTO-HANDOFF-REQUIRED>/);
  assert.ok(
    text.includes("<!-- auto-handoff: conversationId=conv-123 cycle=1 -->"),
    "must include the exact ownership header",
  );
  assert.match(text, /C:\\Users\\napha\\brain\\conv\\HANDOFF\.md/);
  assert.match(text, /IMMEDIATELY/i);
  assert.match(text, /end this turn/i);
  assert.match(text, /150 lines/);
  for (const section of [
    "## Goal",
    "## Completed",
    "## Modified Files & Key Lines",
    "## Decisions & Constraints",
    "## Exact Next Step",
    "## Verification Commands",
  ]) {
    assert.ok(text.includes(section), `missing section ${section}`);
  }
  assert.ok(text.split(/\r?\n/).length <= 150);
  assert.match(step.systemMessage.metadata.user_markdown, /HANDOFF\.md/);
});

test("buildHandoffRequestStep omits the banner when showStatusBanner is false", () => {
  const step = buildHandoffRequestStep({
    percent: 82,
    usedTokens: 1,
    limitTokens: 2,
    handoffPath: "/tmp/HANDOFF.md",
    conversationId: "c",
    cycle: 0,
    showStatusBanner: false,
  });
  assert.equal(step.systemMessage.metadata.user_markdown, "");
});

test("buildYieldAfterHandoffStep uses the CLI banner for auto-cli", () => {
  const step = buildYieldAfterHandoffStep({
    percent: 82,
    strategy: "auto-cli",
    handoffPath: "/tmp/HANDOFF.md",
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);
  assert.match(step.systemMessage.systemMessage, /yield immediately/i);
  assert.match(step.systemMessage.metadata.user_markdown, /Auto-compacting/i);
  assert.match(step.systemMessage.metadata.user_markdown, /82%/);
});

test("buildYieldAfterHandoffStep tells Desktop/IDE users to run /compact", () => {
  const step = buildYieldAfterHandoffStep({
    percent: 82,
    strategy: "assisted",
    handoffPath: "/tmp/HANDOFF.md",
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);
  assert.match(step.systemMessage.metadata.user_markdown, /\/compact/);
  assert.match(step.systemMessage.metadata.user_markdown, /auto-restore/i);
});

test("buildYieldAfterHandoffStep respects showStatusBanner", () => {
  const step = buildYieldAfterHandoffStep({
    percent: 82,
    strategy: "assisted",
    handoffPath: "/tmp/HANDOFF.md",
    showStatusBanner: false,
  });
  assert.equal(step.systemMessage.metadata.user_markdown, "");
});

test("buildHardStopStep blocks with terminationBehavior terminate and an errorMessage", () => {
  const result = buildHardStopStep({
    percent: 92,
    usedTokens: 235520,
    limitTokens: 256000,
    handoffPath: "/tmp/HANDOFF.md",
    behavior: "block",
  });
  assert.equal(result.terminationBehavior, "terminate");
  assert.equal(result.injectSteps.length, 1);
  assert.deepEqual(Object.keys(result.injectSteps[0]), ["errorMessage"]);
  const message = result.injectSteps[0].errorMessage.userMessage;
  assert.match(message, /92%/);
  assert.match(message, /235,520/);
  assert.match(message, /\/compact/);
  assert.match(message, /\[override\]/);
  assert.match(message, /\/tmp\/HANDOFF\.md/);
});

test("buildHardStopStep warns without terminating when behavior is warn", () => {
  const result = buildHardStopStep({
    percent: 92,
    usedTokens: 235520,
    limitTokens: 256000,
    handoffPath: "/tmp/HANDOFF.md",
    behavior: "warn",
  });
  assert.equal(result.terminationBehavior, "");
  assert.equal(result.injectSteps.length, 1);
  assertSystemEnvelope(result.injectSteps[0]);
  const step = result.injectSteps[0];
  assert.match(step.systemMessage.systemMessage, /92%/);
  assert.match(step.systemMessage.metadata.user_markdown, /\/compact/);
  assert.match(step.systemMessage.metadata.user_markdown, /235,520/);
});

test("buildRehydrateStep embeds the handoff and both resume directives", () => {
  const handoff = "<!-- auto-handoff: conversationId=c cycle=1 -->\n## Exact Next Step\nRun tests.";
  const step = buildRehydrateStep({
    oldTokens: 106922,
    newTokens: 18000,
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: handoff,
    cycle: 1,
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);

  const text = step.systemMessage.systemMessage;
  assert.ok(text.includes(handoff));
  assert.match(text, /106,922/);
  assert.match(text, /18,000/);
  assert.match(text, /resume immediately/i);
  assert.match(text, /Exact Next Step/);
  assert.match(text, /brand-new unrelated request/i);
  assert.match(step.systemMessage.metadata.user_markdown, /Compacted/i);
  assert.match(step.systemMessage.metadata.user_markdown, /106,922/);
});

test("buildRehydrateStep respects showStatusBanner", () => {
  const step = buildRehydrateStep({
    oldTokens: 10,
    newTokens: 5,
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "body",
    cycle: 0,
    showStatusBanner: false,
  });
  assert.equal(step.systemMessage.metadata.user_markdown, "");
});

test("buildWorkerFailureStep surfaces the error and the handoff path", () => {
  const step = buildWorkerFailureStep({
    error: "agy exited with code 1",
    handoffPath: "/tmp/HANDOFF.md",
  });
  assertSystemEnvelope(step);
  assert.match(step.systemMessage.systemMessage, /agy exited with code 1/);
  assert.match(step.systemMessage.systemMessage, /\/tmp\/HANDOFF\.md/);
  assert.match(step.systemMessage.metadata.user_markdown, /\/compact/);
});
