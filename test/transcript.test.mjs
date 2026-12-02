import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  detectSurface,
  resolveReadableTranscriptPath,
  detectIsSubagent,
  readTranscriptMetrics,
} from "../scripts/lib/transcript.mjs";

const tempDirs = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-transcript-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(dir, name, contents) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents, "utf8");
  return file;
}

function jsonl(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function userInput(step, content) {
  return {
    step_index: step,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    content,
  };
}

function planner(step, { model = "gemini-4-hydrogen-high", input = 0, cache = 0, output = 0, content = "" } = {}) {
  return {
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    model,
    input_tokens: input,
    cache_read_tokens: cache,
    output_tokens: output,
    content,
  };
}

function checkpoint(step) {
  return { step_index: step, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" };
}

function generic(step, content) {
  return { step_index: step, source: "SYSTEM", type: "GENERIC", status: "DONE", content };
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Assertion 1 + Review Focus #4: surface detection across path styles
// ---------------------------------------------------------------------------

test("detectSurface identifies cli, desktop, and ide on Windows and POSIX paths", () => {
  const cases = [
    [
      "C:\\Users\\napha\\.gemini\\antigravity-cli\\brain\\abc\\.system_generated\\logs\\transcript_full.jsonl",
      "cli",
    ],
    ["/home/napha/.gemini/antigravity-cli/brain/abc/.system_generated/logs/transcript.jsonl", "cli"],
    [
      "C:\\Users\\napha\\.gemini\\antigravity\\brain\\abc\\.system_generated\\logs\\transcript_full.jsonl",
      "desktop",
    ],
    ["/home/napha/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl", "desktop"],
    [
      "C:\\Users\\napha\\.gemini\\antigravity-ide\\brain\\abc\\.system_generated\\logs\\transcript.jsonl",
      "ide",
    ],
    ["/home/napha/.gemini/antigravity-ide/brain/abc/.system_generated/logs/transcript_full.jsonl", "ide"],
    ["C:\\Users\\napha\\.gemini\\ANTIGRAVITY-CLI\\brain\\abc\\transcript.jsonl", "cli"],
  ];

  for (const [input, expected] of cases) {
    assert.equal(detectSurface(input), expected, input);
  }
});

test("detectSurface handles paths with spaces and mixed separators (Review Focus #4)", () => {
  assert.equal(
    detectSurface(
      "C:\\Users\\Jane Doe\\AppData\\Roaming\\.gemini\\antigravity-cli\\brain\\id\\transcript.jsonl",
    ),
    "cli",
  );
  assert.equal(
    detectSurface(
      "C:\\Users\\Jane Doe\\My Projects\\.gemini\\antigravity-ide\\brain\\id\\transcript.jsonl",
    ),
    "ide",
  );
  assert.equal(
    detectSurface(
      "C:\\Users\\Jane Doe\\My Projects\\.gemini\\antigravity\\brain\\id\\transcript.jsonl",
    ),
    "desktop",
  );
  assert.equal(
    detectSurface("C:\\Users\\Jane Doe/.gemini/antigravity-cli\\brain/id/transcript.jsonl"),
    "cli",
  );
});

test("detectSurface returns unknown for unrecognized or invalid paths", () => {
  assert.equal(detectSurface("C:\\tmp\\logs\\transcript_full.jsonl"), "unknown");
  assert.equal(detectSurface("/var/log/transcript.jsonl"), "unknown");
  assert.equal(detectSurface("C:\\Users\\x\\myantigravity\\brain\\id\\transcript.jsonl"), "unknown");
  assert.equal(detectSurface("C:\\Users\\x\\antigravity-cli-old\\brain\\id\\transcript.jsonl"), "unknown");
  assert.equal(detectSurface(""), "unknown");
  assert.equal(detectSurface(undefined), "unknown");
  assert.equal(detectSurface(null), "unknown");
});

// ---------------------------------------------------------------------------
// resolveReadableTranscriptPath: compact sibling preference
// ---------------------------------------------------------------------------

test("resolveReadableTranscriptPath prefers the compact transcript.jsonl sibling", () => {
  const dir = makeTmpDir();
  const full = writeFile(dir, "transcript_full.jsonl", jsonl([userInput(0, "full")]));
  const compact = writeFile(dir, "transcript.jsonl", jsonl([userInput(0, "compact")]));

  assert.equal(resolveReadableTranscriptPath(full), compact);
  assert.equal(resolveReadableTranscriptPath(compact), compact);
});

test("resolveReadableTranscriptPath falls back to transcript_full.jsonl or the supplied file", () => {
  const dir = makeTmpDir();
  const full = writeFile(dir, "transcript_full.jsonl", jsonl([userInput(0, "full")]));

  assert.equal(resolveReadableTranscriptPath(full), full);
  assert.equal(resolveReadableTranscriptPath(path.join(dir, "transcript.jsonl")), full);

  const customDir = makeTmpDir();
  const custom = writeFile(customDir, "custom-transcript.jsonl", jsonl([userInput(0, "custom")]));
  assert.equal(resolveReadableTranscriptPath(custom), custom);
});

test("resolveReadableTranscriptPath handles paths containing spaces", () => {
  const root = makeTmpDir();
  const dir = path.join(root, "Jane Doe", "brain with spaces", ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  writeFile(dir, "transcript_full.jsonl", jsonl([userInput(0, "full")]));
  const compact = writeFile(dir, "transcript.jsonl", jsonl([userInput(0, "compact")]));

  assert.equal(resolveReadableTranscriptPath(path.join(dir, "transcript_full.jsonl")), compact);
});

test("resolveReadableTranscriptPath returns null for missing or non-file paths", () => {
  const dir = makeTmpDir();

  assert.equal(resolveReadableTranscriptPath(path.join(dir, "transcript_full.jsonl")), null);
  assert.equal(resolveReadableTranscriptPath(dir), null);
  assert.equal(resolveReadableTranscriptPath(""), null);
  assert.equal(resolveReadableTranscriptPath(null), null);
});

// ---------------------------------------------------------------------------
// Assertion 6: subagent guard (head <= 4 KB only)
// ---------------------------------------------------------------------------

test("detectIsSubagent returns true for a spawned subagent transcript", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "spawned child" },
      userInput(1, "child task"),
    ]),
  );

  assert.equal(detectIsSubagent(file), true);
});

test("detectIsSubagent returns false for an interactive transcript", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([userInput(0, "interactive request"), planner(1, { input: 1, cache: 2 })]),
  );

  assert.equal(detectIsSubagent(file), false);
});

test("detectIsSubagent skips a leading blank line before step 0", () => {
  const dir = makeTmpDir();
  const file = writeFile(dir, "transcript.jsonl", `\n${jsonl([userInput(0, "interactive request")])}`);

  assert.equal(detectIsSubagent(file), false);
});

test("detectIsSubagent returns null for missing, empty, or unparseable transcripts", () => {
  const dir = makeTmpDir();

  assert.equal(detectIsSubagent(path.join(dir, "missing.jsonl")), null);
  assert.equal(detectIsSubagent(writeFile(dir, "empty.jsonl", "")), null);
  assert.equal(detectIsSubagent(writeFile(dir, "garbage.jsonl", 'not-json\n{"broken":\n')), null);
  assert.equal(detectIsSubagent(dir), null);
  assert.equal(detectIsSubagent(null), null);
});

test("detectIsSubagent reads only the first 4 KB of the transcript", () => {
  const dir = makeTmpDir();
  const hugeFirstLine = JSON.stringify({
    step_index: 0,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    content: "x".repeat(8192),
  });
  const file = writeFile(
    dir,
    "transcript.jsonl",
    `${hugeFirstLine}\n${JSON.stringify(userInput(1, "late user turn"))}\n`,
  );

  assert.equal(detectIsSubagent(file), null);
});

// ---------------------------------------------------------------------------
// Assertions 2 + 3: latest PLANNER_RESPONSE token math and CHECKPOINT steps
// ---------------------------------------------------------------------------

test("readTranscriptMetrics returns token usage from the latest PLANNER_RESPONSE", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript_full.jsonl",
    jsonl([
      userInput(0, "first request"),
      planner(1, { input: 100, cache: 900, output: 50, content: "early plan" }),
      userInput(2, "second request"),
      checkpoint(3),
      planner(4, {
        model: "gemini-4-hydrogen-xhigh",
        input: 4174,
        cache: 102748,
        output: 77,
        content: "latest summary",
      }),
      userInput(5, "third request"),
      userInput(6, "fourth request"),
      userInput(7, "  fifth request  "),
      generic(8, "tool output"),
    ]),
  );

  assert.deepEqual(readTranscriptMetrics(file), {
    model: "gemini-4-hydrogen-xhigh",
    inputTokens: 4174,
    cacheReadTokens: 102748,
    outputTokens: 77,
    usedTokens: 106922,
    preCheckpointUsedTokens: 1000,
    awaitingPostCompactMetrics: false,
    latestStep: 8,
    latestCheckpointStep: 3,
    recentUserInputs: ["third request", "fourth request", "fifth request"],
    lastModelSummary: "latest summary",
    lastTurnDelta: 0,
    burnRatePerTurn: 0,
    lastModelResponseFull: "latest summary",
  });
});

test("latestCheckpointStep is the highest CHECKPOINT step_index and -1 when none exist", () => {
  const dir = makeTmpDir();
  const withCheckpoints = writeFile(
    dir,
    "with-checkpoints.jsonl",
    jsonl([
      checkpoint(2),
      planner(3, { input: 10, cache: 20, output: 5 }),
      checkpoint(9),
      userInput(10, "next turn"),
    ]),
  );
  const withoutCheckpoints = writeFile(
    dir,
    "without-checkpoints.jsonl",
    jsonl([userInput(0, "hello"), planner(1, { input: 1, cache: 2, output: 3 })]),
  );

  assert.equal(readTranscriptMetrics(withCheckpoints).latestCheckpointStep, 9);
  assert.equal(readTranscriptMetrics(withoutCheckpoints).latestCheckpointStep, -1);
});

// ---------------------------------------------------------------------------
// recentUserInputs / lastModelSummary trimming
// ---------------------------------------------------------------------------

test("recentUserInputs keeps the last three inputs, trimmed to 240 characters", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      userInput(0, "one"),
      userInput(1, "two"),
      userInput(2, `  ${"a".repeat(300)}  `),
      userInput(3, "three"),
      userInput(4, "four"),
      planner(5, { input: 1, cache: 2, output: 3, content: "summary" }),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.deepEqual(metrics.recentUserInputs, ["a".repeat(240), "three", "four"]);
});

test("lastModelSummary is trimmed from the latest PLANNER_RESPONSE to 300 characters", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      userInput(0, "hello"),
      planner(1, { input: 1, cache: 2, output: 3, content: `  ${"s".repeat(400)}  ` }),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.equal(metrics.lastModelSummary.length, 300);
  assert.equal(metrics.lastModelSummary, "s".repeat(300));
});

test("lastTurnDelta and burnRatePerTurn only count responses after the latest checkpoint", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      planner(0, { input: 100000, content: "pre-checkpoint plan" }),
      planner(1, { input: 200000, content: "pre-checkpoint plan 2" }),
      checkpoint(2),
      planner(3, { input: 1000, content: "after checkpoint" }),
      planner(4, { input: 3000 }),
      planner(5, { input: 2500 }),
      planner(6, { input: 3500 }),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.equal(metrics.latestCheckpointStep, 2);
  assert.equal(metrics.lastTurnDelta, 1000);
  assert.equal(metrics.burnRatePerTurn, 1500);
});

test("lastTurnDelta is clamped to zero when the final delta is negative", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      checkpoint(0),
      planner(1, { input: 1000 }),
      planner(2, { input: 5000 }),
      planner(3, { input: 4000 }),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.equal(metrics.lastTurnDelta, 0);
  assert.equal(metrics.burnRatePerTurn, 4000);
});

test("burnRatePerTurn averages at most the last five positive deltas and rounds", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      checkpoint(0),
      planner(1, { input: 1000 }),
      planner(2, { input: 3000 }),
      planner(3, { input: 6000 }),
      planner(4, { input: 10000 }),
      planner(5, { input: 15000 }),
      planner(6, { input: 14000 }),
      planner(7, { input: 20000 }),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.equal(metrics.lastTurnDelta, 6000);
  assert.equal(metrics.burnRatePerTurn, 4000);

  const rounded = writeFile(
    dir,
    "rounded.jsonl",
    jsonl([
      checkpoint(0),
      planner(1, { input: 0 }),
      planner(2, { input: 1 }),
      planner(3, { input: 3 }),
    ]),
  );
  const roundedMetrics = readTranscriptMetrics(rounded);
  assert.equal(roundedMetrics.lastTurnDelta, 2);
  assert.equal(roundedMetrics.burnRatePerTurn, 2);
});

test("delta metrics are zero when fewer than two responses follow the checkpoint", () => {
  const dir = makeTmpDir();
  const single = writeFile(
    dir,
    "single.jsonl",
    jsonl([
      planner(0, { input: 9000 }),
      checkpoint(1),
      planner(2, { input: 12000 }),
    ]),
  );
  const none = writeFile(
    dir,
    "none.jsonl",
    jsonl([
      planner(0, { input: 9000 }),
      planner(1, { input: 12000 }),
      checkpoint(2),
    ]),
  );

  for (const file of [single, none]) {
    const metrics = readTranscriptMetrics(file);
    assert.ok(metrics);
    assert.equal(metrics.lastTurnDelta, 0);
    assert.equal(metrics.burnRatePerTurn, 0);
  }
});

test("lastModelResponseFull keeps 1200 characters of the latest response", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      checkpoint(0),
      planner(1, { input: 1, content: `  ${"f".repeat(1500)}  ` }),
      generic(2, "tool output"),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.equal(metrics.lastModelSummary.length, 300);
  assert.equal(metrics.lastModelSummary, "f".repeat(300));
  assert.equal(metrics.lastModelResponseFull.length, 1200);
  assert.equal(metrics.lastModelResponseFull, "f".repeat(1200));
});

test("readTranscriptMetrics tolerates missing summaries, user inputs, and token fields", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([checkpoint(0), planner(1), planner(2, { input: "4174", cache: "102748", output: "9" })]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.deepEqual(metrics.recentUserInputs, []);
  assert.equal(metrics.lastModelSummary, "");
  assert.equal(metrics.inputTokens, 4174);
  assert.equal(metrics.cacheReadTokens, 102748);
  assert.equal(metrics.outputTokens, 9);
  assert.equal(metrics.usedTokens, 106922);
});

// ---------------------------------------------------------------------------
// Review Focus #1: broken tail boundaries on a multi-hundred-KB transcript
// ---------------------------------------------------------------------------

test("readTranscriptMetrics survives a >300 KB transcript with broken boundary lines (Review Focus #1)", () => {
  const dir = makeTmpDir();
  const lines = [];
  for (let step = 0; step < 400; step += 1) {
    lines.push(generic(step, "f".repeat(1000)));
  }
  lines.push(checkpoint(1000));
  lines.push(
    planner(1001, {
      model: "gemini-4-hydrogen-high",
      input: 4174,
      cache: 102748,
      output: 321,
      content: "validated plan",
    }),
  );
  lines.push(generic(1002, "g".repeat(8000)));
  const truncatedTail = '{"step_index":1003,"source":"MODEL","type":"PLANNER_RESPONSE"';

  const file = writeFile(dir, "transcript_full.jsonl", `${jsonl(lines)}${truncatedTail}`);
  assert.ok(fs.statSync(file).size > 300 * 1024, "fixture must exceed 300 KB");

  const metrics = readTranscriptMetrics(file, { tailBytes: 4096 });

  assert.ok(metrics, "metrics must be found after widening the read window");
  assert.equal(metrics.model, "gemini-4-hydrogen-high");
  assert.equal(metrics.inputTokens, 4174);
  assert.equal(metrics.cacheReadTokens, 102748);
  assert.equal(metrics.outputTokens, 321);
  assert.equal(metrics.usedTokens, 106922);
  assert.equal(metrics.latestStep, 1002);
  assert.equal(metrics.latestCheckpointStep, 1000);
  assert.equal(metrics.lastModelSummary, "validated plan");
});

test("readTranscriptMetrics ignores a malformed trailing line while AGY flushes", () => {
  const dir = makeTmpDir();
  const valid = jsonl([
    userInput(0, "hello"),
    planner(1, { input: 4174, cache: 102748, output: 9, content: "still valid" }),
  ]);
  const file = writeFile(
    dir,
    "transcript.jsonl",
    `${valid}{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE"`,
  );

  const metrics = readTranscriptMetrics(file);
  assert.ok(metrics);
  assert.equal(metrics.usedTokens, 106922);
  assert.equal(metrics.latestStep, 1);
});

test("readTranscriptMetrics parses a final valid line without a trailing newline", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    JSON.stringify(planner(1, { input: 10, cache: 20, output: 30, content: "no newline" })),
  );

  const metrics = readTranscriptMetrics(file);
  assert.equal(metrics.usedTokens, 30);
  assert.equal(metrics.lastModelSummary, "no newline");
});

// ---------------------------------------------------------------------------
// Assertion 5: widen the window when the tail has no PLANNER_RESPONSE
// ---------------------------------------------------------------------------

test("readTranscriptMetrics widens the window when the tail holds only huge tool output", () => {
  const dir = makeTmpDir();
  const entries = [
    userInput(0, "start"),
    planner(1, {
      model: "gemini-4-neon-high",
      input: 2000,
      cache: 3000,
      output: 10,
      content: "plan before the tool storm",
    }),
  ];
  for (let step = 2; step < 202; step += 1) {
    entries.push(generic(step, "z".repeat(2000)));
  }
  const file = writeFile(dir, "transcript_full.jsonl", jsonl(entries));
  assert.ok(fs.statSync(file).size > 256 * 1024, "fixture must exceed the default tail window");

  const defaultMetrics = readTranscriptMetrics(file);
  assert.ok(defaultMetrics, "default tail window must widen to find the planner response");
  assert.equal(defaultMetrics.model, "gemini-4-neon-high");
  assert.equal(defaultMetrics.usedTokens, 5000);
  assert.equal(defaultMetrics.latestStep, 201);

  const smallWindowMetrics = readTranscriptMetrics(file, { tailBytes: 1024 });
  assert.ok(smallWindowMetrics, "custom small tail window must also widen");
  assert.equal(smallWindowMetrics.usedTokens, 5000);
});

// ---------------------------------------------------------------------------
// Fail-open behaviour
// ---------------------------------------------------------------------------

test("readTranscriptMetrics returns null when no PLANNER_RESPONSE is available", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([userInput(0, "hello"), checkpoint(1), generic(2, "tool output")]),
  );

  assert.equal(readTranscriptMetrics(file), null);
  assert.equal(readTranscriptMetrics(path.join(dir, "missing.jsonl")), null);
  assert.equal(readTranscriptMetrics(writeFile(dir, "empty.jsonl", "")), null);
  assert.equal(readTranscriptMetrics(dir), null);
  assert.equal(readTranscriptMetrics(null), null);
});

// ---------------------------------------------------------------------------
// Regression — pre-checkpoint PLANNER_RESPONSE must NOT report stale tokens
// ---------------------------------------------------------------------------

test("readTranscriptMetrics marks post-compact metrics pending when CHECKPOINT is newer than latest PLANNER_RESPONSE", () => {
  const dir = makeTmpDir();
  const file = writeFile(
    dir,
    "transcript.jsonl",
    jsonl([
      userInput(0, "work"),
      planner(569, {
        model: "gemini-4-neon-high",
        input: 6615,
        cache: 490000,
        output: 400,
        content: "pre-compact final response",
      }),
      userInput(571, "/compact"),
      checkpoint(572),
    ]),
  );

  const metrics = readTranscriptMetrics(file);
  assert.ok(metrics);
  assert.equal(metrics.model, "gemini-4-neon-high");
  assert.equal(metrics.latestCheckpointStep, 572);
  assert.equal(metrics.latestStep, 572);
  assert.equal(metrics.awaitingPostCompactMetrics, true);
  assert.equal(metrics.preCheckpointUsedTokens, 496615);
  assert.equal(metrics.usedTokens, 0);
  assert.equal(metrics.inputTokens, 0);
  assert.equal(metrics.cacheReadTokens, 0);
  assert.equal(metrics.outputTokens, 0);
  assert.equal(metrics.lastModelSummary, "");
  assert.equal(metrics.lastModelResponseFull, "");
});
