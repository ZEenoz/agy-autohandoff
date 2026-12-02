import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  collectWorkspaceSnapshot,
  appendSnapshotToHandoff,
  parseChainDepth,
} from "../scripts/lib/snapshot.mjs";

import {
  looksLikeUserQuestionOrApproval,
  extractPendingWork,
} from "../scripts/lib/continue-guard.mjs";

import { spawnSuccessorConversation } from "../scripts/lib/successor.mjs";

import {
  createInitialState,
  getStatePath,
  inspectHandoffFile,
  loadState,
  saveState,
} from "../scripts/lib/state.mjs";

import {
  buildRollingHandoffStep,
  buildBloatWarnStep,
  buildSuccessorNoticeStep,
  buildCompactContinueReason,
  buildAutoContinueReason,
} from "../scripts/lib/prompts.mjs";

const tempDirs = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-v2-"));
  tempDirs.push(dir);
  return dir;
}

function writeFileIn(dir, name, contents) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, "utf8");
  return file;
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

/* ------------------------------------------------------------------ */
/* snapshot.mjs                                                        */
/* ------------------------------------------------------------------ */

function makeGitRunner({ branch = "main\n", status = "", diff = "", throwAll = false } = {}) {
  const calls = [];
  const runner = (file, args, options) => {
    calls.push({ file, args, options });
    if (throwAll) throw new Error("not a git repository");
    const key = args.join(" ");
    if (key === "rev-parse --abbrev-ref HEAD") return branch;
    if (key === "status --short") return status;
    if (key === "diff --stat") return diff;
    throw new Error(`unexpected git command: ${key}`);
  };
  return { runner, calls };
}

test("collectWorkspaceSnapshot gathers capped git state and top-level artifacts", () => {
  const cwd = makeTmpDir();
  const artifacts = makeTmpDir();
  writeFileIn(artifacts, "b.md", "- [ ] task B\n");
  writeFileIn(
    artifacts,
    "a.md",
    "# Tasks\n- [x] done\n- [ ] task A\n  - [ ] nested task\n",
  );
  writeFileIn(artifacts, "HANDOFF.md", "- [ ] handoff internals\n");
  writeFileIn(artifacts, "notes.txt", "- [ ] not markdown\n");
  fs.mkdirSync(path.join(artifacts, "sub"), { recursive: true });
  writeFileIn(artifacts, "sub/c.md", "- [ ] nested file\n");

  const { runner, calls } = makeGitRunner({
    branch: "feature/v2\n",
    status: " M a.md\n?? b.md\n",
    diff: " a.md | 2 +-\n",
  });

  const snapshot = collectWorkspaceSnapshot({
    cwd,
    artifactDirectoryPath: artifacts,
    execFileSyncFn: runner,
  });

  assert.equal(snapshot.branch, "feature/v2");
  assert.equal(snapshot.statusShort, " M a.md\n?? b.md");
  assert.equal(snapshot.diffStat, " a.md | 2 +-");
  assert.deepEqual(snapshot.artifacts, ["a.md", "b.md"]);
  assert.deepEqual(snapshot.uncheckedTasks, ["task A", "nested task", "task B"]);
  assert.equal(typeof snapshot.capturedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(snapshot.capturedAt)));

  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.file, "git");
    assert.equal(call.options.cwd, cwd);
    assert.equal(call.options.encoding, "utf8");
    assert.equal(call.options.timeout, 1500);
    assert.equal(call.options.windowsHide, true);
  }
});

test("collectWorkspaceSnapshot caps each git output at 25 lines", () => {
  const cwd = makeTmpDir();
  const artifacts = makeTmpDir();
  const long = Array.from({ length: 40 }, (_, index) => `line-${index}`).join("\n");
  const { runner } = makeGitRunner({ branch: long, status: long, diff: long });

  const snapshot = collectWorkspaceSnapshot({
    cwd,
    artifactDirectoryPath: artifacts,
    execFileSyncFn: runner,
  });

  for (const value of [snapshot.branch, snapshot.statusShort, snapshot.diffStat]) {
    assert.equal(value.split("\n").length, 25);
    assert.ok(value.endsWith("line-24"));
  }
});

test("collectWorkspaceSnapshot fails open outside a git repository", () => {
  const artifacts = makeTmpDir();
  writeFileIn(artifacts, "task.md", "- [ ] still collect artifacts\n");
  const { runner } = makeGitRunner({ throwAll: true });

  const snapshot = collectWorkspaceSnapshot({
    cwd: makeTmpDir(),
    artifactDirectoryPath: artifacts,
    execFileSyncFn: runner,
  });

  assert.equal(snapshot.branch, "");
  assert.equal(snapshot.statusShort, "");
  assert.equal(snapshot.diffStat, "");
  assert.deepEqual(snapshot.artifacts, ["task.md"]);
  assert.deepEqual(snapshot.uncheckedTasks, ["still collect artifacts"]);
});

test("collectWorkspaceSnapshot tolerates missing directories and empty input", () => {
  const { runner } = makeGitRunner();
  assert.doesNotThrow(() => collectWorkspaceSnapshot({ execFileSyncFn: runner }));
  const snapshot = collectWorkspaceSnapshot({
    cwd: makeTmpDir(),
    artifactDirectoryPath: path.join(makeTmpDir(), "missing"),
    execFileSyncFn: runner,
  });
  assert.deepEqual(snapshot.artifacts, []);
  assert.deepEqual(snapshot.uncheckedTasks, []);
});

test("collectWorkspaceSnapshot caps artifacts and unchecked tasks at 10", () => {
  const artifacts = makeTmpDir();
  const tasks = [];
  for (let index = 0; index < 14; index += 1) {
    tasks.push(`- [ ] task ${index}`);
  }
  for (let index = 0; index < 14; index += 1) {
    writeFileIn(artifacts, `file-${String(index).padStart(2, "0")}.md`, `${tasks[index]}\n`);
  }

  const { runner } = makeGitRunner();
  const snapshot = collectWorkspaceSnapshot({
    cwd: makeTmpDir(),
    artifactDirectoryPath: artifacts,
    execFileSyncFn: runner,
  });

  assert.equal(snapshot.artifacts.length, 10);
  assert.equal(snapshot.artifacts[0], "file-00.md");
  assert.equal(snapshot.uncheckedTasks.length, 10);
  assert.equal(snapshot.uncheckedTasks[9], "task 9");
});

test("appendSnapshotToHandoff returns false for a missing handoff or empty snapshot", () => {
  const dir = makeTmpDir();
  assert.equal(appendSnapshotToHandoff(path.join(dir, "HANDOFF.md"), { branch: "main" }), false);

  const handoffPath = writeFileIn(dir, "HANDOFF.md", "# Handoff\n");
  assert.equal(appendSnapshotToHandoff(handoffPath, null), false);
  assert.equal(
    appendSnapshotToHandoff(handoffPath, {
      capturedAt: "2026-01-01T00:00:00.000Z",
      branch: "",
      statusShort: "",
      diffStat: "",
      artifacts: [],
      uncheckedTasks: [],
    }),
    false,
  );
  assert.equal(fs.readFileSync(handoffPath, "utf8"), "# Handoff\n");
});

test("appendSnapshotToHandoff appends a bounded snapshot section atomically", () => {
  const dir = makeTmpDir();
  const handoffPath = writeFileIn(
    dir,
    "HANDOFF.md",
    "<!-- auto-handoff: conversationId=c1 cycle=0 -->\n# Handoff\n\n## Exact Next Step\nRun tests.\n",
  );

  const ok = appendSnapshotToHandoff(handoffPath, {
    capturedAt: "2026-01-01T00:00:00.000Z",
    branch: "main",
    statusShort: " M scripts/lib/state.mjs",
    diffStat: " state.mjs | 4 ++--",
    artifacts: ["notes.md", "plan.md"],
    uncheckedTasks: ["Run tests"],
  });
  assert.equal(ok, true);

  const raw = fs.readFileSync(handoffPath, "utf8");
  assert.ok(raw.startsWith("<!-- auto-handoff: conversationId=c1 cycle=0 -->"));
  assert.ok(raw.includes("## Exact Next Step"));
  assert.ok(raw.includes("<!-- auto-handoff:snapshot:start -->"));
  assert.ok(raw.includes("<!-- auto-handoff:snapshot:end -->"));
  assert.match(raw, /## Git & Workspace Snapshot/);
  assert.match(raw, /Branch: `main`/);
  assert.match(raw, / M scripts\/lib\/state\.mjs/);
  assert.match(raw, /state\.mjs \| 4 \+\+--/);
  assert.match(raw, /- notes\.md/);
  assert.match(raw, /- \[ \] Run tests/);
  assert.equal(raw.match(/auto-handoff:snapshot:start/g).length, 1);
  assert.deepEqual(fs.readdirSync(dir), ["HANDOFF.md"]);
});

test("appendSnapshotToHandoff replaces its section idempotently", () => {
  const dir = makeTmpDir();
  const handoffPath = writeFileIn(dir, "HANDOFF.md", "# Handoff\n\nGoal text.\n");
  const base = {
    capturedAt: "2026-01-01T00:00:00.000Z",
    branch: "main",
    statusShort: "",
    diffStat: "",
    artifacts: [],
    uncheckedTasks: [],
  };

  assert.equal(appendSnapshotToHandoff(handoffPath, base), true);
  assert.equal(
    appendSnapshotToHandoff(handoffPath, { ...base, branch: "release" }),
    true,
  );

  const raw = fs.readFileSync(handoffPath, "utf8");
  assert.equal(raw.match(/auto-handoff:snapshot:start/g).length, 1);
  assert.equal(raw.match(/auto-handoff:snapshot:end/g).length, 1);
  assert.equal(raw.match(/Branch: `main`/g), null);
  assert.match(raw, /Branch: `release`/);
  assert.match(raw, /Goal text\./);
});

test("appendSnapshotToHandoff recovers from an unterminated snapshot section", () => {
  const dir = makeTmpDir();
  const handoffPath = writeFileIn(
    dir,
    "HANDOFF.md",
    "# Handoff\n<!-- auto-handoff:snapshot:start -->\nstale junk\n",
  );

  assert.equal(
    appendSnapshotToHandoff(handoffPath, {
      branch: "main",
      statusShort: "",
      diffStat: "",
      artifacts: [],
      uncheckedTasks: [],
    }),
    true,
  );

  const raw = fs.readFileSync(handoffPath, "utf8");
  assert.equal(raw.match(/auto-handoff:snapshot:start/g).length, 1);
  assert.equal(raw.match(/auto-handoff:snapshot:end/g).length, 1);
  assert.ok(!raw.includes("stale junk"));
  assert.match(raw, /# Handoff/);
});

test("parseChainDepth reads v2 headers and defaults to 0", () => {
  assert.equal(parseChainDepth("<!-- auto-handoff: conversationId=c cycle=1 -->\n"), 0);
  assert.equal(
    parseChainDepth("<!-- auto-handoff: conversationId=c cycle=1 chainDepth=4 -->\n"),
    4,
  );
  assert.equal(
    parseChainDepth("body\n<!--   auto-handoff: conversationId=c cycle=2 chainDepth=0   -->\n"),
    0,
  );
  assert.equal(parseChainDepth("no header at all"), 0);
  assert.equal(parseChainDepth("<!-- auto-handoff: garbage -->"), 0);
  assert.equal(parseChainDepth(null), 0);
  assert.equal(parseChainDepth("<!-- auto-handoff: conversationId=c cycle=1 chainDepth=abc -->"), 0);
});

/* ------------------------------------------------------------------ */
/* continue-guard.mjs                                                  */
/* ------------------------------------------------------------------ */

test("looksLikeUserQuestionOrApproval detects declarative summaries as false", () => {
  assert.equal(
    looksLikeUserQuestionOrApproval(
      "Implemented the snapshot module.\nAll 79 tests pass.\nNext I will wire the hook.",
    ),
    false,
  );
  assert.equal(looksLikeUserQuestionOrApproval(""), false);
  assert.equal(looksLikeUserQuestionOrApproval(null), false);
  assert.equal(looksLikeUserQuestionOrApproval(undefined), false);
});

test("looksLikeUserQuestionOrApproval detects question marks", () => {
  assert.equal(looksLikeUserQuestionOrApproval("Done.\nNext?"), true);
  assert.equal(looksLikeUserQuestionOrApproval("هل تريد المتابعة؟"), true);
});

test("looksLikeUserQuestionOrApproval detects Thai confirmation patterns", () => {
  const patterns = [
    "ไหมครับ",
    "ไหมคะ",
    "ดีครับ",
    "ดีไหม",
    "หรือเปล่า",
    "ใช่มั้ย",
    "ใช่ไหม",
    "ตกลงไหม",
    "ยืนยัน",
    "อนุญาต",
  ];
  for (const pattern of patterns) {
    assert.equal(
      looksLikeUserQuestionOrApproval(`งานเสร็จแล้ว\n${pattern}`),
      true,
      `missed Thai pattern: ${pattern}`,
    );
  }
});

test("looksLikeUserQuestionOrApproval detects English approval prompts", () => {
  const prompts = [
    "Please approve this change.",
    "I will proceed with the migration.",
    "Confirm the deletion before I continue.",
    "Which option do you prefer",
    "Would you like me to continue",
    "Do you want the verbose variant",
    "Let me know if this is okay",
    "Should I deploy now",
  ];
  for (const prompt of prompts) {
    assert.equal(looksLikeUserQuestionOrApproval(`Progress summary.\n${prompt}`), true, prompt);
  }
});

test("looksLikeUserQuestionOrApproval only inspects the last 3 non-empty lines", () => {
  const text = "Should I deploy?\n\nstep one\nstep two\nstep three\n";
  assert.equal(looksLikeUserQuestionOrApproval(text), false);

  const nearEnd = "step one\nstep two\nDo you want to continue\n";
  assert.equal(looksLikeUserQuestionOrApproval(nearEnd), true);
});

test("extractPendingWork prefers artifact checklists", () => {
  const artifacts = makeTmpDir();
  writeFileIn(artifacts, "HANDOFF.md", "## Exact Next Step\nIgnored handoff checklist?\n");
  writeFileIn(artifacts, "tasks.md", "- [x] done\n- [ ] first task\n- [ ] second task\n");

  const pending = extractPendingWork({
    artifactDirectoryPath: artifacts,
    handoffPath: path.join(artifacts, "HANDOFF.md"),
    conversationId: "c1",
  });

  assert.deepEqual(pending, {
    hasPending: true,
    source: "checklist",
    summary: "2 unchecked task(s): first task",
  });
});

test("extractPendingWork falls back to an owned handoff Exact Next Step", () => {
  const artifacts = makeTmpDir();
  const handoffPath = writeFileIn(
    artifacts,
    "HANDOFF.md",
    [
      "<!-- auto-handoff: conversationId=c1 cycle=2 -->",
      "# Handoff",
      "",
      "## Exact Next Step",
      "Run the full test suite and fix failures.",
      "",
      "## Verification Commands",
      "- node --test",
      "",
    ].join("\n"),
  );

  const pending = extractPendingWork({
    artifactDirectoryPath: artifacts,
    handoffPath,
    conversationId: "c1",
  });

  assert.deepEqual(pending, {
    hasPending: true,
    source: "handoff",
    summary: "Run the full test suite and fix failures.",
  });
});

test("extractPendingWork treats non-meaningful Exact Next Step values as done", () => {
  const artifacts = makeTmpDir();
  const handoffPath = path.join(artifacts, "HANDOFF.md");
  const values = ["none", "done", "(unknown)", "n/a", "complete", "  ", "- none"];

  for (const value of values) {
    fs.writeFileSync(
      handoffPath,
      `<!-- auto-handoff: conversationId=c1 cycle=0 -->\n## Exact Next Step\n${value}\n`,
      "utf8",
    );
    const pending = extractPendingWork({
      artifactDirectoryPath: artifacts,
      handoffPath,
      conversationId: "c1",
    });
    assert.deepEqual(
      pending,
      { hasPending: false, source: "none", summary: "" },
      `value should be ignored: ${JSON.stringify(value)}`,
    );
  }
});

test("extractPendingWork ignores foreign or unowned handoffs", () => {
  const artifacts = makeTmpDir();
  const handoffPath = writeFileIn(
    artifacts,
    "HANDOFF.md",
    "<!-- auto-handoff: conversationId=other cycle=0 -->\n## Exact Next Step\nDo foreign work.\n",
  );

  assert.deepEqual(
    extractPendingWork({ artifactDirectoryPath: artifacts, handoffPath, conversationId: "mine" }),
    { hasPending: false, source: "none", summary: "" },
  );

  const unowned = writeFileIn(
    makeTmpDir(),
    "HANDOFF.md",
    "## Exact Next Step\nDo unowned work.\n",
  );
  assert.deepEqual(
    extractPendingWork({
      artifactDirectoryPath: makeTmpDir(),
      handoffPath: unowned,
      conversationId: "mine",
    }),
    { hasPending: false, source: "none", summary: "" },
  );
});

test("extractPendingWork returns none when nothing is pending", () => {
  assert.deepEqual(extractPendingWork({}), { hasPending: false, source: "none", summary: "" });
  const artifacts = makeTmpDir();
  writeFileIn(artifacts, "tasks.md", "- [x] all done\n");
  assert.deepEqual(
    extractPendingWork({ artifactDirectoryPath: artifacts, handoffPath: "", conversationId: "c" }),
    { hasPending: false, source: "none", summary: "" },
  );
});

test("extractPendingWork respects includeHandoff=false and maxFileAgeMs for stale artifacts", () => {
  const artifacts = makeTmpDir();
  const oldPlan = writeFileIn(artifacts, "old-plan.md", "- [ ] Step 1 from 6 days ago\n");
  const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldPlan, sixDaysAgo, sixDaysAgo);

  const handoffPath = writeFileIn(
    artifacts,
    "HANDOFF.md",
    "<!-- auto-handoff: conversationId=c1 cycle=0 -->\n## Exact Next Step\nAlready consumed step\n",
  );

  assert.deepEqual(
    extractPendingWork({
      artifactDirectoryPath: artifacts,
      handoffPath,
      conversationId: "c1",
      includeHandoff: false,
      maxFileAgeMs: 2 * 60 * 60 * 1000,
      nowMs: Date.now(),
    }),
    { hasPending: false, source: "none", summary: "" },
  );
});

/* ------------------------------------------------------------------ */
/* state.mjs v2 fields and headers                                     */
/* ------------------------------------------------------------------ */

test("createInitialState includes v2 defaults", () => {
  const state = createInitialState("v2");
  assert.equal(state.rehydratedCheckpointStep, -1);
  assert.equal(state.lastSnapshotStep, -1);
  assert.equal(state.workspaceSnapshot, null);
  assert.equal(state.lastBloatWarnStep, -1);
  assert.equal(state.consecutiveAutoContinues, 0);
  assert.equal(state.successorSpawnedCycle, -1);
  assert.equal(state.lastSuccessorResult, null);
});

test("loadState keeps v1 state files backward compatible", () => {
  const dir = makeTmpDir();
  const statePath = getStatePath(dir, "v1");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      conversationId: "v1",
      surface: "desktop",
      phase: "WARNED",
      cycle: 3,
      lastCheckpointStep: 12,
      handoffPath: "C:\\work\\HANDOFF.md",
      handoffRetries: 1,
    }),
    "utf8",
  );

  const state = loadState(dir, "v1");
  assert.equal(state.phase, "WARNED");
  assert.equal(state.cycle, 3);
  assert.equal(state.lastCheckpointStep, 12);
  assert.equal(state.rehydratedCheckpointStep, -1);
  assert.equal(state.lastSnapshotStep, -1);
  assert.equal(state.workspaceSnapshot, null);
  assert.equal(state.lastBloatWarnStep, -1);
  assert.equal(state.consecutiveAutoContinues, 0);
  assert.equal(state.successorSpawnedCycle, -1);
  assert.equal(state.lastSuccessorResult, null);
});

test("saveState/loadState round-trip v2 objects and reject malformed objects", () => {
  const dir = makeTmpDir();
  const state = createInitialState("v2-roundtrip", "ide");
  Object.assign(state, {
    rehydratedCheckpointStep: 9,
    lastSnapshotStep: 14,
    workspaceSnapshot: {
      capturedAt: "2026-01-01T00:00:00.000Z",
      branch: "main",
      statusShort: " M a.mjs",
      diffStat: " a.mjs | 2 +-",
      artifacts: ["a.md"],
      uncheckedTasks: ["ship it"],
    },
    lastBloatWarnStep: 20,
    consecutiveAutoContinues: 2,
    successorSpawnedCycle: 4,
    lastSuccessorResult: {
      status: "ok",
      newConversationId: "new-1",
      part: 2,
      cycle: 4,
      notified: false,
    },
  });

  saveState(dir, state);
  assert.deepEqual(loadState(dir, "v2-roundtrip"), state);

  const malformedPath = getStatePath(dir, "malformed");
  fs.writeFileSync(
    malformedPath,
    JSON.stringify({
      conversationId: "malformed",
      workspaceSnapshot: "not-an-object",
      lastSuccessorResult: ["nope"],
    }),
    "utf8",
  );
  const malformed = loadState(dir, "malformed");
  assert.equal(malformed.workspaceSnapshot, null);
  assert.equal(malformed.lastSuccessorResult, null);
});

test("inspectHandoffFile parses v1 and v2 ownership headers including chainDepth", () => {
  const dir = makeTmpDir();
  const v1 = writeFileIn(
    dir,
    "v1.md",
    "<!-- auto-handoff: conversationId=c1 cycle=1 -->\nbody\n",
  );
  const v1Info = inspectHandoffFile(v1, { conversationId: "c1" });
  assert.equal(v1Info.ownerMatches, true);
  assert.equal(v1Info.cycle, 1);
  assert.equal(v1Info.chainDepth, null);

  const v2 = writeFileIn(
    dir,
    "v2.md",
    "<!-- auto-handoff: conversationId=c1 cycle=2 chainDepth=4 -->\nbody\n",
  );
  const v2Info = inspectHandoffFile(v2, { conversationId: "c1" });
  assert.equal(v2Info.ownerMatches, true);
  assert.equal(v2Info.cycle, 2);
  assert.equal(v2Info.chainDepth, 4);

  const loose = writeFileIn(
    dir,
    "loose.md",
    "<!--   auto-handoff:  conversationId=c1   cycle=3   chainDepth=0   -->\nbody\n",
  );
  const looseInfo = inspectHandoffFile(loose, { conversationId: "c1" });
  assert.equal(looseInfo.ownerMatches, true);
  assert.equal(looseInfo.chainDepth, 0);
});

test("inspectHandoffFile treats a malformed v2 chainDepth as foreign", () => {
  const dir = makeTmpDir();
  const file = writeFileIn(
    dir,
    "bad.md",
    "<!-- auto-handoff: conversationId=c1 cycle=1 chainDepth=abc -->\nbody\n",
  );
  const info = inspectHandoffFile(file, { conversationId: "c1" });
  assert.equal(info.ownerMatches, false);
  assert.equal(info.chainDepth, null);
});

/* ------------------------------------------------------------------ */
/* prompts.mjs v2                                                      */
/* ------------------------------------------------------------------ */

test("buildRollingHandoffStep requests a <=100-line handoff without mid-task interruption", () => {
  const step = buildRollingHandoffStep({
    percent: 81,
    usedTokens: 207360,
    limitTokens: 256000,
    handoffPath: "C:\\brain\\conv\\HANDOFF.md",
    conversationId: "conv-1",
    cycle: 2,
    chainDepth: 1,
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);

  const text = step.systemMessage.systemMessage;
  assert.match(text, /<AUTO-HANDOFF-ROLLING>/);
  assert.match(text, /81%/);
  assert.match(text, /207,360/);
  assert.match(text, /100 lines/);
  assert.ok(text.includes("<!-- auto-handoff: conversationId=conv-1 cycle=2 chainDepth=1 -->"));
  assert.match(text, /Git & Workspace Snapshot/);
  assert.match(text, /automatically/);
  assert.match(text, /finish the current subtask cleanly/i);
  assert.match(text, /mid-sentence/);
  for (const section of ["## Goal", "## Decisions & Constraints", "## Exact Next Step"]) {
    assert.ok(text.includes(section), `missing section ${section}`);
  }
  assert.match(step.systemMessage.metadata.user_markdown, /81%/);
});

test("buildRollingHandoffStep respects showStatusBanner", () => {
  const step = buildRollingHandoffStep({
    percent: 81,
    handoffPath: "/tmp/HANDOFF.md",
    conversationId: "c",
    showStatusBanner: false,
  });
  assertSystemEnvelope(step);
  assert.equal(step.systemMessage.metadata.user_markdown, "");
});

test("buildBloatWarnStep returns a single-line warning", () => {
  const step = buildBloatWarnStep({
    deltaTokens: 38400,
    usedTokens: 133120,
    limitTokens: 256000,
    showStatusBanner: true,
  });
  assertSystemEnvelope(step);
  const text = step.systemMessage.systemMessage;
  assert.equal(text.split("\n").length, 1);
  assert.match(text, /\+38,400/);
  assert.match(text, /133,120/);
  assert.match(text, /256,000/);
  assert.match(text, /ranged reads/);
  assert.match(step.systemMessage.metadata.user_markdown, /38,400/);
});

test("buildBloatWarnStep respects showStatusBanner", () => {
  const step = buildBloatWarnStep({ deltaTokens: 1, showStatusBanner: false });
  assert.equal(step.systemMessage.metadata.user_markdown, "");
});

test("buildSuccessorNoticeStep renders a clickable Part link on success", () => {
  const step = buildSuccessorNoticeStep({
    status: "ok",
    newConversationId: "new-conv-42",
    part: 3,
    handoffPath: "/tmp/HANDOFF.md",
  });
  assertSystemEnvelope(step);
  assert.ok(
    step.systemMessage.metadata.user_markdown.includes(
      "[Continue in Part 3](conversation://new-conv-42)",
    ),
  );
  assert.match(step.systemMessage.systemMessage, /Part 3/);
  assert.match(step.systemMessage.systemMessage, /new-conv-42/);
});

test("buildSuccessorNoticeStep renders an error fallback without a bad link", () => {
  const step = buildSuccessorNoticeStep({
    status: "error",
    error: "CreateConversation failed: invalid model",
    handoffPath: "/tmp/HANDOFF.md",
  });
  assertSystemEnvelope(step);
  assert.ok(!step.systemMessage.metadata.user_markdown.includes("conversation://"));
  assert.match(step.systemMessage.systemMessage, /invalid model/);
  assert.match(step.systemMessage.systemMessage, /\/tmp\/HANDOFF\.md/);
  assert.match(step.systemMessage.metadata.user_markdown, /\/compact/);
});

test("buildSuccessorNoticeStep treats a missing id as an error", () => {
  const step = buildSuccessorNoticeStep({ status: "ok", part: 2, handoffPath: "/tmp/HANDOFF.md" });
  assert.ok(!step.systemMessage.metadata.user_markdown.includes("conversation://"));
});

test("buildCompactContinueReason returns a plain string with the handoff embedded", () => {
  const handoff = "<!-- auto-handoff: conversationId=c cycle=2 -->\n## Exact Next Step\nRun tests.";
  const reason = buildCompactContinueReason({
    oldTokens: 205000,
    newTokens: 19000,
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: handoff,
    cycle: 2,
  });

  assert.equal(typeof reason, "string");
  assert.match(reason, /^<AUTO-HANDOFF-REHYDRATE>/);
  assert.match(reason, /205,000/);
  assert.match(reason, /19,000/);
  assert.match(reason, /Cycle: 2/);
  assert.ok(reason.includes(handoff));
  assert.match(reason, /Resume IMMEDIATELY/);
  assert.match(reason, /<\/AUTO-HANDOFF-REHYDRATE>$/);
});

test("buildCompactContinueReason falls back to the pending summary", () => {
  const reason = buildCompactContinueReason({
    oldTokens: 1000,
    newTokens: 500,
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "",
    cycle: 0,
    pendingSummary: "2 unchecked task(s): build",
  });
  assert.match(reason, /Unfinished work: 2 unchecked task\(s\): build/);
});

test("buildAutoContinueReason returns a plain Stop-hook reason", () => {
  const reason = buildAutoContinueReason({
    summary: "2 unchecked task(s): build",
    remaining: 3,
  });
  assert.equal(typeof reason, "string");
  assert.match(
    reason,
    /^AUTO-CONTINUE: Unfinished work remains \(2 unchecked task\(s\): build\)\. Continue immediately without asking unless blocked\./,
  );
  assert.match(reason, /Remaining auto-continues: 3/);
});

/* ------------------------------------------------------------------ */
/* successor.mjs                                                       */
/* ------------------------------------------------------------------ */

function response(overrides = {}) {
  return { ok: true, status: 200, body: {}, ...overrides };
}

function makeFetch({ get, create, update } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const method = String(url).split("/").pop();
    const payload = JSON.parse(init.body);
    const call = { url, init, method, payload };
    calls.push(call);

    const handler =
      method === "GetConversation"
        ? get
        : method === "CreateConversation"
          ? create
          : method === "UpdateConversation"
            ? update
            : undefined;
    const result = typeof handler === "function" ? await handler(payload, calls) : handler;
    if (result instanceof Error) throw result;
    const resolved = result ?? response();
    return {
      ok: resolved.ok !== false,
      status: resolved.status ?? (resolved.ok === false ? 500 : 200),
      text: async () =>
        typeof resolved.text === "string"
          ? resolved.text
          : JSON.stringify(resolved.body ?? {}),
    };
  };
  return { fetchFn, calls };
}

const ENV = {
  ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9000",
  ANTIGRAVITY_CSRF_TOKEN: "csrf-token",
  ANTIGRAVITY_PROJECT_ID: "env-project",
};

function happyHandlers(overrides = {}) {
  const get = () =>
    response({
      body: {
        metadata: { projectId: "proj-1" },
        annotations: { title: "Big Task [Part 1]", conversationGroupId: "group-9" },
      },
    });
  const create = () => response({ body: { conversationId: "new-conv" } });
  const update = () => response();
  return { get, create, update, ...overrides };
}

test("spawnSuccessorConversation calls Get/Create/Update with the documented protocol", async () => {
  const { fetchFn, calls } = makeFetch(happyHandlers());

  const result = await spawnSuccessorConversation({
    conversationId: "old-conv",
    model: "gemini-4-hydrogen-high",
    handoffPath: "C:\\brain\\conv\\HANDOFF.md",
    handoffContent: "## Exact Next Step\nRun tests.",
    chainDepth: 2,
    env: ENV,
    fetchFn,
    timeoutMs: 1000,
  });

  assert.deepEqual(result, {
    status: "ok",
    newConversationId: "new-conv",
    part: 4,
    chainDepth: 3,
    title: "Big Task [Part 4]",
  });
  assert.equal(calls.length, 3);

  const getCall = calls[0];
  assert.equal(getCall.url, "http://127.0.0.1:9000/product.v1.ConversationService/GetConversation");
  assert.equal(getCall.init.method, "POST");
  assert.equal(getCall.init.headers["Content-Type"], "application/json");
  assert.equal(getCall.init.headers["Connect-Protocol-Version"], "1");
  assert.equal(getCall.init.headers["x-antigravity-csrf-token"], "csrf-token");
  assert.deepEqual(getCall.payload, { conversationId: "old-conv" });

  const createCall = calls[1];
  assert.equal(createCall.url, "http://127.0.0.1:9000/product.v1.ConversationService/CreateConversation");
  assert.equal(createCall.payload.projectId, "proj-1");
  assert.equal(createCall.payload.title, "Big Task [Part 4]");
  assert.deepEqual(createCall.payload.tags, ["auto-handoff", "part-4"]);
  assert.equal(createCall.payload.model, "gemini-4-hydrogen-high");
  assert.equal(createCall.payload.prompt.length, 1);
  const prompt = createCall.payload.prompt[0].text;
  assert.match(prompt, /^<AUTO-HANDOFF-SUCCESSOR>/);
  assert.match(prompt, /old-conv/);
  assert.match(prompt, /Part 4/);
  assert.match(prompt, /chainDepth=3/);
  assert.match(prompt, /C:\\brain\\conv\\HANDOFF\.md/);
  assert.match(prompt, /## Exact Next Step/);
  assert.match(prompt, /Resume immediately from Exact Next Step without re-asking/);

  const updateCall = calls[2];
  assert.equal(updateCall.method, "UpdateConversation");
  assert.equal(updateCall.payload.conversationId, "new-conv");
  assert.equal(updateCall.payload.annotations.conversationGroupId, "group-9");
});

test("spawnSuccessorConversation omits model=auto and skips the group update when absent", async () => {
  const { fetchFn, calls } = makeFetch(
    happyHandlers({
      get: () =>
        response({
          body: { metadata: { projectId: "proj-1" }, state: { summary: "Summarized Task [Part 2]" } },
        }),
    }),
  );

  const result = await spawnSuccessorConversation({
    conversationId: "old",
    model: "auto",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn,
  });

  assert.equal(result.status, "ok");
  assert.equal(result.part, 2);
  assert.equal(result.title, "Summarized Task [Part 2]");
  assert.equal(calls.filter((call) => call.method === "CreateConversation").length, 1);
  assert.equal("model" in calls[1].payload, false);
  assert.equal(calls.filter((call) => call.method === "UpdateConversation").length, 0);
});

test("spawnSuccessorConversation retries once without model on a model error", async () => {
  let createAttempts = 0;
  const { fetchFn, calls } = makeFetch(
    happyHandlers({
      create: () => {
        createAttempts += 1;
        if (createAttempts === 1) {
          return response({
            ok: false,
            status: 400,
            body: { message: "invalid model: gemini-missing" },
          });
        }
        return response({ body: { conversationId: "new-after-retry" } });
      },
    }),
  );

  const result = await spawnSuccessorConversation({
    conversationId: "old",
    model: "gemini-missing",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn,
  });

  assert.equal(result.status, "ok");
  assert.equal(result.newConversationId, "new-after-retry");
  const creates = calls.filter((call) => call.method === "CreateConversation");
  assert.equal(creates.length, 2);
  assert.equal(creates[0].payload.model, "gemini-missing");
  assert.equal("model" in creates[1].payload, false);
});

test("spawnSuccessorConversation does not retry non-model Create errors", async () => {
  const { fetchFn, calls } = makeFetch(
    happyHandlers({
      create: () =>
        response({ ok: false, status: 500, body: { message: "backend unavailable" } }),
    }),
  );

  const result = await spawnSuccessorConversation({
    conversationId: "old",
    model: "gemini-4-hydrogen-high",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn,
  });

  assert.equal(result.status, "error");
  assert.match(result.error, /backend unavailable/);
  assert.equal(calls.filter((call) => call.method === "CreateConversation").length, 1);
});

test("spawnSuccessorConversation fails open on GetConversation errors", async () => {
  const { fetchFn } = makeFetch(
    happyHandlers({
      get: () => response({ ok: false, status: 404, body: { message: "conversation not found" } }),
    }),
  );

  const result = await spawnSuccessorConversation({
    conversationId: "missing",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn,
  });

  assert.equal(result.status, "error");
  assert.match(result.error, /GetConversation failed/);
  assert.match(result.error, /conversation not found/);
});

test("spawnSuccessorConversation never throws on network or config failures", async () => {
  const throwing = makeFetch(
    happyHandlers({
      get: () => new Error("ECONNREFUSED"),
    }),
  );
  const thrown = await spawnSuccessorConversation({
    conversationId: "old",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn: throwing.fetchFn,
  });
  assert.equal(thrown.status, "error");
  assert.match(thrown.error, /ECONNREFUSED/);

  for (const env of [{}, { ANTIGRAVITY_LS_ADDRESS: "host:1" }]) {
    const result = await spawnSuccessorConversation({
      conversationId: "old",
      handoffPath: "/tmp/HANDOFF.md",
      handoffContent: "handoff",
      env,
      fetchFn: makeFetch(happyHandlers()).fetchFn,
    });
    assert.equal(result.status, "error");
    assert.match(result.error, /ANTIGRAVITY_/);
  }

  const noFetch = await spawnSuccessorConversation({
    conversationId: "old",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn: null,
  });
  assert.equal(noFetch.status, "error");

  const noId = makeFetch(happyHandlers({ create: () => response({ body: {} }) }));
  const missingId = await spawnSuccessorConversation({
    conversationId: "old",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn: noId.fetchFn,
  });
  assert.equal(missingId.status, "error");
  assert.match(missingId.error, /no conversation id/);
});

test("spawnSuccessorConversation normalizes a scheme-prefixed LS address", async () => {
  const { fetchFn, calls } = makeFetch(happyHandlers());
  const result = await spawnSuccessorConversation({
    conversationId: "old",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: { ...ENV, ANTIGRAVITY_LS_ADDRESS: "http://localhost:7777/" },
    fetchFn,
  });

  assert.equal(result.status, "ok");
  assert.equal(calls[0].url, "http://localhost:7777/product.v1.ConversationService/GetConversation");
});

test("spawnSuccessorConversation tolerates a failing UpdateConversation", async () => {
  const failing = makeFetch(
    happyHandlers({
      update: () => response({ ok: false, status: 500, body: { message: "nope" } }),
    }),
  );
  const updateFailure = await spawnSuccessorConversation({
    conversationId: "old",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn: failing.fetchFn,
  });
  assert.equal(updateFailure.status, "ok");
  assert.equal(updateFailure.newConversationId, "new-conv");

  const throwing = makeFetch(
    happyHandlers({
      update: () => new Error("connection reset"),
    }),
  );
  const updateThrow = await spawnSuccessorConversation({
    conversationId: "old",
    handoffPath: "/tmp/HANDOFF.md",
    handoffContent: "handoff",
    env: ENV,
    fetchFn: throwing.fetchFn,
  });
  assert.equal(updateThrow.status, "ok");
});
