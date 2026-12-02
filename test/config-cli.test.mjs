import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runConfigCli } from "../scripts/config-cli.mjs";
import {
  createInitialState,
  getStatePath,
  loadState,
  saveState,
} from "../scripts/lib/state.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const CLI_PATH = path.join(PLUGIN_ROOT, "scripts", "config-cli.mjs");

const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-cli-"));
  tempDirs.push(root);
  const dataDir = path.join(root, "plugin data");
  const cwd = path.join(root, "workspace with spaces");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, dataDir, cwd, env: { PLUGIN_DATA: dataDir } };
}

function run(env, argv, opts = {}) {
  return runConfigCli(argv, {
    dataDir: env.dataDir,
    env: env.env,
    cwd: env.cwd,
    usageMonitorPaths: [],
    checkAgyFn: () => ({ available: true, version: "agy-mock 1.0.0" }),
    ...opts,
  });
}

function parseJson(result) {
  return JSON.parse(result.output);
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeConfig(env, value) {
  writeJson(path.join(env.dataDir, "config.json"), value);
}

function writeWorkspaceConfig(directory, value) {
  writeJson(path.join(directory, ".agents", "auto-handoff.json"), value);
}

function makeTranscript(env, percent, options = {}) {
  const {
    conversationId = "conv-status",
    model = "gemini-4-neon-high",
    surface = "desktop",
    fileName = "transcript.jsonl",
  } = options;
  const surfaceSegment =
    surface === "cli"
      ? "antigravity-cli"
      : surface === "ide"
        ? "antigravity-ide"
        : "antigravity";
  const logsDir = path.join(
    env.root,
    ".gemini",
    surfaceSegment,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  const transcriptPath = path.join(logsDir, fileName);
  const usedTokens = Math.round((percent / 100) * 256000);
  const entries = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "Implement Task 5",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model,
      input_tokens: usedTokens,
      cache_read_tokens: 0,
      output_tokens: 16,
      content: "working on Task 5",
    },
  ];
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    transcriptPath,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
  return { transcriptPath, usedTokens };
}

function writeBurnTranscript(env, tokenValues, options = {}) {
  const { conversationId = "conv-burn", model = "gemini-4-neon-high" } = options;
  const logsDir = path.join(
    env.root,
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  const entries = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "Implement Task V2-3",
    },
    {
      step_index: 1,
      source: "SYSTEM",
      type: "CHECKPOINT",
    },
    ...tokenValues.map((tokens, index) => ({
      step_index: index + 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model,
      input_tokens: tokens,
      cache_read_tokens: 0,
      output_tokens: 16,
      content: `burn step ${index}`,
    })),
  ];
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    transcriptPath,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
  return {
    transcriptPath,
    usedTokens: tokenValues[tokenValues.length - 1],
  };
}

function seedState(env, conversationId, patch = {}) {
  const state = createInitialState(conversationId, patch.surface || "desktop");
  Object.assign(state, patch);
  saveState(env.dataDir, state);
  return state;
}

/* ------------------------------------------------------------------ */
/* status                                                              */
/* ------------------------------------------------------------------ */

test("status prints thresholds, model limit source, phase, tokens, and HANDOFF path", () => {
  const env = makeEnv();
  const { transcriptPath } = makeTranscript(env, 85);

  const result = run(env, [
    "status",
    "--conversation",
    "conv-status",
    "--transcript",
    transcriptPath,
  ]);

  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Auto Handoff status/);
  assert.match(result.output, /Conversation:\s*conv-status/);
  assert.match(result.output, /warn 70% \| handoff 80% \| hardStop 90%/);
  assert.match(result.output, /Strategy:\s*auto -> assisted/);
  assert.match(result.output, /256,000/);
  assert.match(result.output, /source:\s*builtin/);
  assert.match(result.output, /Phase:\s*IDLE/);
  assert.match(result.output, /85%/);
  assert.match(result.output, /gemini-4-neon-high/);
  assert.match(result.output, /HANDOFF\.md/);
  assert.ok(result.output.includes(transcriptPath));
});

test("status --json exposes merged config, sources, metrics, and resolved state", () => {
  const env = makeEnv();
  const { transcriptPath, usedTokens } = makeTranscript(env, 85);

  const result = run(env, [
    "status",
    "--conversation",
    "conv-status",
    "--transcript",
    transcriptPath,
    "--json",
  ]);

  assert.equal(result.exitCode, 0);
  const parsed = parseJson(result);
  assert.equal(parsed.command, "status");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.conversationId, "conv-status");
  assert.equal(parsed.usedTokens, usedTokens);
  assert.equal(parsed.limitTokens, 256000);
  assert.equal(parsed.limitSource, "builtin");
  assert.ok(Math.abs(parsed.percent - 85) < 0.001);
  assert.equal(parsed.phase, "IDLE");
  assert.equal(parsed.cycle, 0);
  assert.equal(parsed.surface, "desktop");
  assert.equal(parsed.thresholds.warnPercent, 70);
  assert.equal(parsed.thresholds.handoffPercent, 80);
  assert.equal(parsed.thresholds.hardStopPercent, 90);
  assert.equal(parsed.strategy.configured, "auto");
  assert.equal(parsed.strategy.effective, "assisted");
  assert.match(parsed.handoffPath, /HANDOFF\.md$/);
  assert.equal(parsed.transcript.resolved, transcriptPath);
  assert.equal(parsed.stateInitialized, false);
  assert.equal(parsed.sources.global, false);
  assert.equal(parsed.paths.globalPath, path.join(env.dataDir, "config.json"));
});

test("status reads state and applies workspace config + ANTIGRAVITY_CONVERSATION_ID", () => {
  const env = makeEnv();
  env.env.ANTIGRAVITY_CONVERSATION_ID = "conv-env";
  writeConfig(env, { handoffPercent: 75, warnPercent: 60 });
  writeWorkspaceConfig(env.cwd, { hardStopPercent: 92 });

  const handoffPath = path.join(env.root, "artifacts", "HANDOFF.md");
  seedState(env, "conv-env", {
    surface: "cli",
    phase: "WARNED",
    cycle: 2,
    handoffPath,
    lastMetrics: {
      model: "claude-opus-5-5-1",
      usedTokens: 102400,
      limitTokens: 200000,
      percent: 51.2,
      stepIndex: 7,
    },
  });

  const result = run(env, ["status", "--json"]);
  assert.equal(result.exitCode, 0);
  const parsed = parseJson(result);
  assert.equal(parsed.conversationId, "conv-env");
  assert.equal(parsed.phase, "WARNED");
  assert.equal(parsed.cycle, 2);
  assert.equal(parsed.limitTokens, 200000);
  assert.equal(parsed.limitSource, "builtin");
  assert.equal(parsed.usedTokens, 102400);
  assert.ok(Math.abs(parsed.percent - 51.2) < 0.001);
  assert.equal(parsed.thresholds.warnPercent, 60);
  assert.equal(parsed.thresholds.handoffPercent, 75);
  assert.equal(parsed.thresholds.hardStopPercent, 92);
  assert.equal(parsed.sources.global, true);
  assert.equal(parsed.sources.workspace, true);
  assert.equal(parsed.strategy.effective, "auto-cli");
  assert.equal(parsed.handoffPath, handoffPath);
  assert.equal(parsed.stateInitialized, true);
  assert.equal(parsed.statePath, getStatePath(env.dataDir, "conv-env"));
});

test("status prefers live transcript metrics over state.lastMetrics", () => {
  const env = makeEnv();
  const { transcriptPath, usedTokens } = makeTranscript(env, 85);
  seedState(env, "conv-status", {
    lastMetrics: {
      model: "gemini-4-neon-high",
      usedTokens: 25600,
      limitTokens: 256000,
      percent: 10,
      stepIndex: 2,
    },
  });

  const parsed = parseJson(
    run(env, [
      "status",
      "--conversation",
      "conv-status",
      "--transcript",
      transcriptPath,
      "--json",
    ]),
  );

  assert.equal(parsed.usedTokens, usedTokens);
  assert.ok(Math.abs(parsed.percent - 85) < 0.001);
});

test("status works without a conversation id and reports workspace warnings", () => {
  const env = makeEnv();
  fs.writeFileSync(path.join(env.dataDir, "config.json"), "{ broken", "utf8");

  const result = run(env, ["status"]);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Conversation:\s*\(not specified\)/);
  assert.match(result.output, /Phase:\s*IDLE/);
  assert.match(result.output, /malformed JSON/);
  assert.match(result.output, /Warnings:/);
});

/* ------------------------------------------------------------------ */
/* get                                                                 */
/* ------------------------------------------------------------------ */

test("get prints the merged config plus active global/workspace source paths", () => {
  const env = makeEnv();
  writeConfig(env, { handoffPercent: 75 });

  const result = run(env, ["get"]);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Config sources:/);
  assert.match(result.output, /global:/);
  assert.match(result.output, /workspace:/);
  assert.match(result.output, /"handoffPercent": 75/);
  assert.ok(result.output.includes(path.join(env.dataDir, "config.json")));
  assert.ok(
    result.output.includes(path.join(env.cwd, ".agents", "auto-handoff.json")),
  );
});

test("get --json returns merged config, sources, and paths", () => {
  const env = makeEnv();
  writeConfig(env, { handoffPercent: 75 });

  const parsed = parseJson(run(env, ["get", "--json"]));
  assert.equal(parsed.command, "get");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.config.handoffPercent, 75);
  assert.equal(parsed.config.warnPercent, 70);
  assert.equal(parsed.sources.global, true);
  assert.equal(parsed.sources.workspace, false);
  assert.equal(parsed.paths.globalPath, path.join(env.dataDir, "config.json"));
  assert.equal(
    parsed.paths.workspacePath,
    path.join(env.cwd, ".agents", "auto-handoff.json"),
  );
});

test("get key prints exact scalar, boolean, and nested values", () => {
  const env = makeEnv();

  assert.equal(run(env, ["get", "handoffPercent"]).output.trim(), "80");
  assert.equal(run(env, ["get", "warnPercent"]).output.trim(), "70");
  assert.equal(
    run(env, ["get", "modelContextLimits.gpt-oss-120b-*"]).output.trim(),
    "128000",
  );
  assert.equal(
    run(env, ["get", "cliAutoCompact.resumeMode"]).output.trim(),
    "default",
  );
  assert.equal(run(env, ["get", "enabled"]).output.trim(), "true");
});

test("get resolves model patterns containing dots literally", () => {
  const env = makeEnv();

  const result = run(env, ["get", "modelContextLimits.gemini-3.8-flash-*"]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.trim(), "256000");

  const parsed = parseJson(
    run(env, ["get", "modelContextLimits.gemini-3.8-flash-*", "--json"]),
  );
  assert.equal(parsed.value, 256000);
});

test("get key honors workspace overrides and --cwd", () => {
  const env = makeEnv();
  const workspace = path.join(env.root, "override workspace");
  fs.mkdirSync(workspace, { recursive: true });
  writeConfig(env, { handoffPercent: 75 });
  writeWorkspaceConfig(workspace, { handoffPercent: 85 });

  const keyed = parseJson(
    run(env, ["get", "handoffPercent", "--cwd", workspace, "--json"]),
  );
  assert.equal(keyed.key, "handoffPercent");
  assert.equal(keyed.value, 85);

  const full = parseJson(run(env, ["get", "--cwd", workspace, "--json"]));
  assert.equal(full.config.handoffPercent, 85);
  assert.equal(full.sources.global, true);
  assert.equal(full.sources.workspace, true);
});

test("get unknown keys fail with a clear error (human and JSON)", () => {
  const env = makeEnv();

  const human = run(env, ["get", "doesNotExist"]);
  assert.equal(human.exitCode, 1);
  assert.match(human.output, /Unknown config key "doesNotExist"/);

  const json = parseJson(run(env, ["get", "doesNotExist", "--json"]));
  assert.equal(json.ok, false);
  assert.equal(json.command, "get");
  assert.equal(json.exitCode, 1);
  assert.match(json.error, /Unknown config key/);
});

test("get rejects extra positional arguments", () => {
  const env = makeEnv();

  const result = run(env, ["get", "one", "two"]);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Invalid arguments for "get"/);
});

/* ------------------------------------------------------------------ */
/* set                                                                 */
/* ------------------------------------------------------------------ */

test("set updates the global config and prints path, value, and thresholds", () => {
  const env = makeEnv();

  const result = run(env, ["set", "handoffPercent", "75"]);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Updated handoffPercent = 75/);
  assert.match(result.output, /Written:/);
  assert.match(result.output, /warn 70% \| handoff 75% \| hardStop 90%/);
  assert.match(result.output, /Auto-adjusted thresholds: none/);

  const written = JSON.parse(
    fs.readFileSync(path.join(env.dataDir, "config.json"), "utf8"),
  );
  assert.equal(written.handoffPercent, 75);
});

test("set --json reports the written path, updated value, and scope", () => {
  const env = makeEnv();

  const parsed = parseJson(
    run(env, ["set", "warnPercent", "60", "--json"]),
  );
  assert.equal(parsed.command, "set");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.key, "warnPercent");
  assert.equal(parsed.value, 60);
  assert.equal(parsed.scope, "global");
  assert.equal(parsed.writtenPath, path.join(env.dataDir, "config.json"));
  assert.equal(parsed.thresholds.warnPercent, 60);
  assert.deepEqual(parsed.adjusted, []);
});

test("set auto-adjusts conflicting thresholds and reports what changed", () => {
  const env = makeEnv();

  const lowered = parseJson(
    run(env, ["set", "handoffPercent", "65", "--json"]),
  );
  assert.equal(lowered.config.warnPercent, 55);
  assert.equal(lowered.config.handoffPercent, 65);
  assert.equal(lowered.config.hardStopPercent, 90);
  assert.equal(lowered.adjusted.length, 1);
  assert.match(lowered.adjusted[0], /warnPercent/);

  const raised = parseJson(
    run(env, ["set", "handoffPercent", "96", "--json"]),
  );
  assert.equal(raised.config.hardStopPercent, 98);
  assert.ok(raised.adjusted.some((item) => /hardStopPercent/.test(item)));
});

test("set --workspace <dir> writes <dir>/.agents/auto-handoff.json", () => {
  const env = makeEnv();
  const workspace = path.join(env.root, "workspace override with spaces");
  fs.mkdirSync(workspace, { recursive: true });

  const parsed = parseJson(
    run(env, [
      "set",
      "handoffPercent",
      "72",
      "--workspace",
      workspace,
      "--json",
    ]),
  );
  assert.equal(parsed.scope, "workspace");
  assert.equal(
    parsed.writtenPath,
    path.join(workspace, ".agents", "auto-handoff.json"),
  );
  assert.equal(parsed.value, 72);

  const written = JSON.parse(
    fs.readFileSync(
      path.join(workspace, ".agents", "auto-handoff.json"),
      "utf8",
    ),
  );
  assert.equal(written.handoffPercent, 72);
  assert.equal(fs.existsSync(path.join(env.dataDir, "config.json")), false);
});

test("bare --workspace uses --cwd (or the process cwd) as the workspace", () => {
  const env = makeEnv();

  const parsed = parseJson(
    run(env, ["set", "showStatusBanner", "false", "--workspace", "--json"]),
  );
  assert.equal(parsed.scope, "workspace");
  assert.equal(parsed.value, false);
  assert.equal(
    parsed.writtenPath,
    path.join(env.cwd, ".agents", "auto-handoff.json"),
  );
});

test("set supports nested modelContextLimits keys with K/M suffixes", () => {
  const env = makeEnv();

  const parsed = parseJson(
    run(env, ["set", "modelContextLimits.custom-model-*", "512K", "--json"]),
  );
  assert.equal(parsed.value, 524288);
  assert.equal(parsed.config.modelContextLimits["custom-model-*"], 524288);
});

test("set rejects invalid values, unknown keys, enums, and missing args", () => {
  const env = makeEnv();

  const tooHigh = run(env, ["set", "handoffPercent", "105"]);
  assert.equal(tooHigh.exitCode, 1);
  assert.match(tooHigh.output, /Invalid value for "handoffPercent"/);

  const unknownKey = run(env, ["set", "notARealKey", "1"]);
  assert.equal(unknownKey.exitCode, 1);
  assert.match(unknownKey.output, /Unknown config key/);

  const invalidEnum = run(env, ["set", "hardStopBehavior", "invalid"]);
  assert.equal(invalidEnum.exitCode, 1);
  assert.match(invalidEnum.output, /Invalid value for "hardStopBehavior"/);

  const unknownJson = parseJson(
    run(env, ["set", "notARealKey", "1", "--json"]),
  );
  assert.equal(unknownJson.ok, false);
  assert.equal(unknownJson.exitCode, 1);
  assert.match(unknownJson.error, /Unknown config key/);

  const missingValue = run(env, ["set", "handoffPercent"]);
  assert.equal(missingValue.exitCode, 1);
  assert.match(missingValue.output, /Invalid arguments for "set"/);

  const missingEverything = run(env, ["set"]);
  assert.equal(missingEverything.exitCode, 1);
  assert.match(missingEverything.output, /Invalid arguments for "set"/);
});

/* ------------------------------------------------------------------ */
/* arm                                                                 */
/* ------------------------------------------------------------------ */

test("arm sets AWAITING_COMPACT, handoffPath, and handoffWrittenAt", () => {
  const env = makeEnv();
  const handoffPath = path.join(env.root, "artifacts", "HANDOFF.md");
  const before = Date.now();

  const parsed = parseJson(
    run(env, [
      "arm",
      "conv-arm",
      "--handoff-path",
      handoffPath,
      "--json",
    ]),
  );

  assert.equal(parsed.command, "arm");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.conversationId, "conv-arm");
  assert.equal(parsed.phase, "AWAITING_COMPACT");
  assert.equal(parsed.handoffPath, handoffPath);
  assert.ok(parsed.handoffWrittenAt >= before);
  assert.equal(parsed.statePath, getStatePath(env.dataDir, "conv-arm"));

  const state = loadState(env.dataDir, "conv-arm");
  assert.equal(state.phase, "AWAITING_COMPACT");
  assert.equal(state.handoffPath, handoffPath);
  assert.ok(state.handoffWrittenAt >= before);
  assert.equal(fs.existsSync(parsed.statePath), true);
});

test("arm resolves a relative --handoff-path against cwd", () => {
  const env = makeEnv();

  run(env, [
    "arm",
    "conv-arm-relative",
    "--handoff-path",
    path.join("notes", "HANDOFF.md"),
    "--json",
  ]);

  const state = loadState(env.dataDir, "conv-arm-relative");
  assert.equal(
    state.handoffPath,
    path.resolve(env.cwd, "notes", "HANDOFF.md"),
  );
});

test("arm without --handoff-path keeps an existing path or resolves the default", () => {
  const env = makeEnv();

  const first = parseJson(
    run(env, ["arm", "conv-arm-default", "--json"]),
  );
  assert.match(first.handoffPath, /HANDOFF\.md$/);

  seedState(env, "conv-arm-existing", {
    handoffPath: path.join(env.root, "existing", "HANDOFF.md"),
  });
  const second = parseJson(
    run(env, ["arm", "conv-arm-existing", "--json"]),
  );
  assert.equal(
    second.handoffPath,
    path.join(env.root, "existing", "HANDOFF.md"),
  );
});

test("arm prints a human-readable confirmation", () => {
  const env = makeEnv();

  const result = run(env, ["arm", "conv-arm-human"]);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Armed conversation conv-arm-human/);
  assert.match(result.output, /AWAITING_COMPACT/);
  assert.match(result.output, /HANDOFF\.md/);
});

test("arm requires a conversation id", () => {
  const env = makeEnv();

  const human = run(env, ["arm"]);
  assert.equal(human.exitCode, 1);
  assert.match(human.output, /Invalid arguments for "arm"/);

  const json = parseJson(run(env, ["arm", "--json"]));
  assert.equal(json.ok, false);
  assert.match(json.error, /Invalid arguments for "arm"/);
});

/* ------------------------------------------------------------------ */
/* reset                                                               */
/* ------------------------------------------------------------------ */

test("reset removes the global config and reports the reset path", () => {
  const env = makeEnv();
  writeConfig(env, { handoffPercent: 75 });

  const result = run(env, ["reset"]);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Reset global config:/);
  assert.ok(
    result.output.includes(path.join(env.dataDir, "config.json")),
  );
  assert.equal(fs.existsSync(path.join(env.dataDir, "config.json")), false);
});

test("reset --json restores effective defaults", () => {
  const env = makeEnv();
  writeConfig(env, { handoffPercent: 75 });

  const parsed = parseJson(run(env, ["reset", "--json"]));
  assert.equal(parsed.command, "reset");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.scope, "global");
  assert.equal(parsed.writtenPath, path.join(env.dataDir, "config.json"));
  assert.equal(parsed.config.handoffPercent, 80);
  assert.equal(parsed.sources.global, false);
});

test("reset --workspace <dir> removes only the workspace override", () => {
  const env = makeEnv();
  const workspace = path.join(env.root, "workspace reset");
  fs.mkdirSync(workspace, { recursive: true });
  writeConfig(env, { handoffPercent: 75 });
  writeWorkspaceConfig(workspace, { handoffPercent: 85 });

  const parsed = parseJson(
    run(env, ["reset", "--workspace", workspace, "--json"]),
  );
  assert.equal(parsed.scope, "workspace");
  assert.equal(
    parsed.writtenPath,
    path.join(workspace, ".agents", "auto-handoff.json"),
  );
  assert.equal(fs.existsSync(parsed.writtenPath), false);
  assert.equal(fs.existsSync(path.join(env.dataDir, "config.json")), true);
});

test("bare --workspace reset targets <cwd>/.agents/auto-handoff.json", () => {
  const env = makeEnv();
  writeWorkspaceConfig(env.cwd, { handoffPercent: 85 });

  const parsed = parseJson(run(env, ["reset", "--workspace", "--json"]));
  assert.equal(
    parsed.writtenPath,
    path.join(env.cwd, ".agents", "auto-handoff.json"),
  );
  assert.equal(fs.existsSync(parsed.writtenPath), false);
});

test("reset is a harmless no-op when the config does not exist", () => {
  const env = makeEnv();

  const result = run(env, ["reset"]);
  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(path.join(env.dataDir, "config.json")), false);
});

/* ------------------------------------------------------------------ */
/* doctor                                                              */
/* ------------------------------------------------------------------ */

test("doctor reports healthy checks as JSON and cleans up its probe file", () => {
  const env = makeEnv();

  const result = run(env, ["doctor", "--json"]);
  assert.equal(result.exitCode, 0);

  const parsed = parseJson(result);
  assert.equal(parsed.command, "doctor");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.critical, []);

  assert.equal(parsed.checks.node.ok, true);
  assert.equal(parsed.checks.node.required, ">=18");
  assert.equal(parsed.checks.dataDir.ok, true);
  assert.equal(parsed.checks.dataDir.path, env.dataDir);
  assert.equal(parsed.checks.config.ok, true);
  assert.equal(parsed.checks.config.valid, true);
  assert.equal(parsed.checks.agy.available, true);
  assert.equal(parsed.checks.agy.version, "agy-mock 1.0.0");

  assert.equal(parsed.checks.pluginFiles.ok, true);
  assert.ok(
    parsed.checks.pluginFiles.checked.some((file) =>
      file.endsWith(path.join("scripts", "config-cli.mjs")),
    ),
  );
  assert.equal(parsed.checks.pluginFiles.missing.length, 0);

  const leftovers = fs
    .readdirSync(env.dataDir)
    .filter((name) => name.includes("doctor-probe"));
  assert.deepEqual(leftovers, []);
});

test("doctor prints Node, data dir, agy, and config status in human output", () => {
  const env = makeEnv();

  const result = run(env, ["doctor"], {
    checkAgyFn: () => false,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Node\.js v/);
  assert.match(result.output, /PLUGIN_DATA writable/);
  assert.match(result.output, /agy CLI: unavailable/);
  assert.match(result.output, /Config: valid/);
  assert.match(result.output, /Doctor: healthy/);
  assert.match(result.output, /warning/);
});

test("doctor fails critically when Node is below 18", () => {
  const env = makeEnv();

  const result = run(env, ["doctor", "--json"], {
    nodeVersion: "16.20.0",
  });
  assert.equal(result.exitCode, 1);

  const parsed = parseJson(result);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.checks.node.ok, false);
  assert.ok(parsed.critical.some((message) => /Node/i.test(message)));
});

test("doctor fails critically when PLUGIN_DATA is not writable", () => {
  const env = makeEnv();
  const notADirectory = path.join(env.root, "not-a-directory");
  fs.writeFileSync(notADirectory, "file", "utf8");

  const result = runConfigCli(["doctor", "--json"], {
    dataDir: notADirectory,
    env: { PLUGIN_DATA: notADirectory },
    cwd: env.cwd,
    usageMonitorPaths: [],
    checkAgyFn: () => true,
  });
  assert.equal(result.exitCode, 1);

  const parsed = parseJson(result);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.checks.dataDir.ok, false);
  assert.ok(parsed.critical.some((message) => /PLUGIN_DATA|writable/i.test(message)));
});

test("doctor fails critically on an invalid merged config", () => {
  const env = makeEnv();
  writeConfig(env, { handoffPercent: 99 });

  const result = run(env, ["doctor", "--json"]);
  assert.equal(result.exitCode, 1);

  const parsed = parseJson(result);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.checks.config.ok, false);
  assert.equal(parsed.checks.config.valid, false);
  assert.ok(parsed.checks.config.errors.length > 0);
  assert.ok(parsed.critical.some((message) => /config/i.test(message)));
});

test("doctor fails critically on malformed config JSON", () => {
  const env = makeEnv();
  fs.writeFileSync(path.join(env.dataDir, "config.json"), "{ broken", "utf8");

  const result = run(env, ["doctor", "--json"]);
  assert.equal(result.exitCode, 1);

  const parsed = parseJson(result);
  assert.equal(parsed.checks.config.ok, false);
  assert.ok(parsed.checks.config.warnings.length > 0);
});

test("doctor treats a throwing agy check as a non-critical warning", () => {
  const env = makeEnv();

  const result = run(env, ["doctor", "--json"], {
    checkAgyFn: () => {
      throw new Error("agy probe exploded");
    },
  });
  assert.equal(result.exitCode, 0);

  const parsed = parseJson(result);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.checks.agy.available, false);
  assert.match(parsed.checks.agy.error, /agy probe exploded/);
  assert.ok(parsed.warnings.some((message) => /agy/i.test(message)));
});

/* ------------------------------------------------------------------ */
/* Global CLI behavior                                                 */
/* ------------------------------------------------------------------ */

test("--help and no command produce usage output", () => {
  const env = makeEnv();

  const help = run(env, ["--help"]);
  assert.equal(help.exitCode, 0);
  assert.match(help.output, /Usage:/);
  assert.match(help.output, /status/);
  assert.match(help.output, /doctor/);

  const helpJson = parseJson(run(env, ["--help", "--json"]));
  assert.equal(helpJson.command, "help");
  assert.match(helpJson.usage, /Usage:/);

  const none = run(env, []);
  assert.equal(none.exitCode, 1);
  assert.match(none.output, /No command/);
  assert.match(none.output, /Usage:/);
});

test("unknown commands and options fail with clear errors", () => {
  const env = makeEnv();

  const command = run(env, ["bogus"]);
  assert.equal(command.exitCode, 1);
  assert.match(command.output, /Unknown command "bogus"/);

  const commandJson = parseJson(run(env, ["bogus", "--json"]));
  assert.equal(commandJson.ok, false);
  assert.match(commandJson.error, /Unknown command/);

  const option = run(env, ["get", "--bogus"]);
  assert.equal(option.exitCode, 1);
  assert.match(option.output, /Unknown option "--bogus"/);

  const optionJson = parseJson(run(env, ["status", "--bogus", "--json"]));
  assert.equal(optionJson.ok, false);
  assert.match(optionJson.error, /Unknown option/);
});

test("options support --flag=value syntax", () => {
  const env = makeEnv();
  const { transcriptPath } = makeTranscript(env, 85);

  const parsed = parseJson(
    run(env, [
      "status",
      `--conversation=conv-status`,
      `--transcript=${transcriptPath}`,
      "--json",
    ]),
  );
  assert.equal(parsed.conversationId, "conv-status");
  assert.equal(parsed.transcript.resolved, transcriptPath);
});

test("status and arm discover live Desktop/CLI hook state when PLUGIN_DATA is unset", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-live-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "workspace");
  const conversationId = "conv-live";
  const desktopDataDir = path.join(
    home,
    ".gemini",
    "antigravity",
    "plugin_data",
    "auto-handoff",
  );
  const cliDataDir = path.join(
    home,
    ".gemini",
    "antigravity-cli",
    "plugin_data",
    "auto-handoff",
  );
  const desktopHandoff = path.join(root, "desktop", "HANDOFF.md");
  const cliHandoff = path.join(root, "cli", "HANDOFF.md");
  fs.mkdirSync(cwd, { recursive: true });

  saveState(desktopDataDir, {
    ...createInitialState(conversationId, "desktop"),
    phase: "WARNED",
    cycle: 2,
    handoffPath: desktopHandoff,
  });
  saveState(cliDataDir, {
    ...createInitialState(conversationId, "cli"),
    phase: "AWAITING_COMPACT",
    cycle: 5,
    handoffPath: cliHandoff,
  });

  // Make the CLI state unambiguously newer than the Desktop state.
  const now = Date.now() / 1000;
  fs.utimesSync(
    getStatePath(desktopDataDir, conversationId),
    now - 100,
    now - 100,
  );
  fs.utimesSync(getStatePath(cliDataDir, conversationId), now - 10, now - 10);

  const transcriptPath = path.join(
    home,
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, "", "utf8");

  const childEnv = { ...process.env, USERPROFILE: home, HOME: home };
  delete childEnv.PLUGIN_DATA;
  const runChild = (argv) =>
    spawnSync(process.execPath, [CLI_PATH, ...argv], {
      encoding: "utf8",
      timeout: 10000,
      env: childEnv,
      cwd,
    });

  // No --transcript: newest live state wins (the CLI surface here).
  const newest = runChild(["status", "--conversation", conversationId, "--json"]);
  assert.equal(newest.status, 0, newest.stderr);
  const newestState = JSON.parse(newest.stdout);
  assert.equal(newestState.dataDir, cliDataDir);
  assert.equal(newestState.statePath, getStatePath(cliDataDir, conversationId));
  assert.equal(newestState.phase, "AWAITING_COMPACT");
  assert.equal(newestState.cycle, 5);
  assert.equal(newestState.handoffPath, cliHandoff);

  // --transcript prefers its matching surface, even when it is older.
  const preferred = runChild([
    "status",
    "--conversation",
    conversationId,
    "--transcript",
    transcriptPath,
    "--json",
  ]);
  assert.equal(preferred.status, 0, preferred.stderr);
  const preferredState = JSON.parse(preferred.stdout);
  assert.equal(preferredState.dataDir, desktopDataDir);
  assert.equal(
    preferredState.statePath,
    getStatePath(desktopDataDir, conversationId),
  );
  assert.equal(preferredState.phase, "WARNED");
  assert.equal(preferredState.cycle, 2);
  assert.equal(preferredState.handoffPath, desktopHandoff);

  // arm updates the discovered live state instead of the terminal fallback.
  const armed = runChild(["arm", conversationId, "--json"]);
  assert.equal(armed.status, 0, armed.stderr);
  const armedState = JSON.parse(armed.stdout);
  assert.equal(armedState.statePath, getStatePath(cliDataDir, conversationId));
  assert.ok(loadState(cliDataDir, conversationId).handoffWrittenAt > 0);
  assert.equal(loadState(desktopDataDir, conversationId).phase, "WARNED");
});

/* ------------------------------------------------------------------ */
/* v2 — burn rate and estimated turns to handoff                       */
/* ------------------------------------------------------------------ */

test("status v2: computes burnRatePerTurn and estTurnsToHandoff from live transcript metrics", () => {
  const env = makeEnv();
  const { transcriptPath, usedTokens } = writeBurnTranscript(env, [
    100000,
    120000,
    150000,
  ]);

  const parsed = parseJson(
    run(env, [
      "status",
      "--conversation",
      "conv-burn",
      "--transcript",
      transcriptPath,
      "--json",
    ]),
  );

  assert.equal(parsed.usedTokens, usedTokens);
  assert.equal(parsed.burnRatePerTurn, 25000);
  // handoff at 80% of 256k = 204,800 tokens.
  assert.equal(parsed.estTurnsToHandoff, 3);

  const human = run(env, [
    "status",
    "--conversation",
    "conv-burn",
    "--transcript",
    transcriptPath,
  ]);
  assert.match(human.output, /Burn rate: \+25,000 \/ turn/);
  assert.match(human.output, /Est\. turns left: ~3 turns/);
});

test("status v2: clamps estTurnsToHandoff at zero after crossing the handoff threshold", () => {
  const env = makeEnv();
  const { transcriptPath } = writeBurnTranscript(env, [200000, 210000]);

  const parsed = parseJson(
    run(env, [
      "status",
      "--transcript",
      transcriptPath,
      "--json",
    ]),
  );

  assert.equal(parsed.burnRatePerTurn, 10000);
  assert.equal(parsed.estTurnsToHandoff, 0);
  assert.equal(parsed.usedTokens, 210000);
});

test("status v2: reports zero burn and a null estimate without a live transcript", () => {
  const env = makeEnv();

  const parsed = parseJson(run(env, ["status", "--json"]));
  assert.equal(parsed.burnRatePerTurn, 0);
  assert.equal(parsed.estTurnsToHandoff, null);

  const human = run(env, ["status"]);
  assert.match(human.output, /Burn rate: \+0 \/ turn/);
  assert.match(human.output, /Est\. turns left: —/);
});

/* ------------------------------------------------------------------ */
/* v2 — get/set for rollingHandoff, bloatAlertTokens, autoContinue.*   */
/* ------------------------------------------------------------------ */

test("v2 config: get and set rollingHandoff, bloatAlertTokens, and autoContinue.*", () => {
  const env = makeEnv();

  assert.equal(run(env, ["get", "rollingHandoff"]).output.trim(), "true");
  assert.equal(run(env, ["get", "bloatAlertTokens"]).output.trim(), "30000");
  assert.equal(
    run(env, ["get", "autoContinue.instantResumeAfterCompact"]).output.trim(),
    "true",
  );
  assert.equal(
    run(env, ["get", "autoContinue.afkSuccessor"]).output.trim(),
    "false",
  );
  assert.equal(
    run(env, ["get", "autoContinue.maxSuccessorChain"]).output.trim(),
    "3",
  );
  assert.equal(run(env, ["get", "autoContinue.untilDone"]).output.trim(), "false");
  assert.equal(
    run(env, ["get", "autoContinue.maxAutoContinues"]).output.trim(),
    "5",
  );

  const writes = [
    ["rollingHandoff", "false", false],
    ["bloatAlertTokens", "45000", 45000],
    ["autoContinue.instantResumeAfterCompact", "false", false],
    ["autoContinue.afkSuccessor", "true", true],
    ["autoContinue.maxSuccessorChain", "5", 5],
    ["autoContinue.untilDone", "true", true],
    ["autoContinue.maxAutoContinues", "8", 8],
  ];
  for (const [key, value, expected] of writes) {
    const result = parseJson(run(env, ["set", key, value, "--json"]));
    assert.equal(result.ok, true, `set ${key}: ${result.error || ""}`);
    assert.equal(result.value, expected);
  }

  const merged = parseJson(run(env, ["get", "--json"]));
  assert.equal(merged.config.rollingHandoff, false);
  assert.equal(merged.config.bloatAlertTokens, 45000);
  assert.equal(merged.config.autoContinue.instantResumeAfterCompact, false);
  assert.equal(merged.config.autoContinue.afkSuccessor, true);
  assert.equal(merged.config.autoContinue.maxSuccessorChain, 5);
  assert.equal(merged.config.autoContinue.untilDone, true);
  assert.equal(merged.config.autoContinue.maxAutoContinues, 8);

  const written = JSON.parse(
    fs.readFileSync(path.join(env.dataDir, "config.json"), "utf8"),
  );
  assert.equal(written.rollingHandoff, false);
  assert.equal(written.bloatAlertTokens, 45000);
  assert.equal(written.autoContinue.afkSuccessor, true);
});

test("v2 config: rejects out-of-range autoContinue integers and unknown fields", () => {
  const env = makeEnv();

  const tooHigh = run(env, ["set", "autoContinue.maxSuccessorChain", "11"]);
  assert.equal(tooHigh.exitCode, 1);
  assert.match(tooHigh.output, /expected an integer <= 10/);

  const tooLow = run(env, ["set", "autoContinue.maxAutoContinues", "0"]);
  assert.equal(tooLow.exitCode, 1);
  assert.match(tooLow.output, /expected an integer >= 1/);

  const unknown = run(env, ["set", "autoContinue.notAField", "true"]);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.output, /Unknown autoContinue field/);

  const badBloat = run(env, ["set", "bloatAlertTokens", "-1"]);
  assert.equal(badBloat.exitCode, 1);
  assert.match(badBloat.output, /bloatAlertTokens/);
});

test("direct CLI entrypoint prints output and sets the exit code", () => {
  const env = makeEnv();
  const childEnv = { ...process.env, PLUGIN_DATA: env.dataDir };

  const good = spawnSync(process.execPath, [CLI_PATH, "get", "handoffPercent"], {
    encoding: "utf8",
    timeout: 10000,
    env: childEnv,
    cwd: env.cwd,
  });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout.trim(), "80");

  const bad = spawnSync(process.execPath, [CLI_PATH, "get", "nope"], {
    encoding: "utf8",
    timeout: 10000,
    env: childEnv,
    cwd: env.cwd,
  });
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stdout, /Unknown config key/);

  const json = spawnSync(process.execPath, [CLI_PATH, "get", "--json"], {
    encoding: "utf8",
    timeout: 10000,
    env: childEnv,
    cwd: env.cwd,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).config.handoffPercent, 80);
});
