import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createSettingsBackend } from "../sidecars/settings_panel/main.mjs";
import { DEFAULT_CONFIG, loadConfig } from "../scripts/lib/config.mjs";
import {
  createInitialState,
  getStatePath,
  loadState,
} from "../scripts/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_DIR = path.join(__dirname, "..", "sidecars", "settings_panel");
const tempDirs = [];

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-settings-"));
  tempDirs.push(root);

  const homeDir = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "workspace");
  for (const directory of [homeDir, dataDir, cwd]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  return {
    root,
    homeDir,
    dataDir,
    cwd,
    configPath: path.join(dataDir, "config.json"),
  };
}

function backendFor(fixture, extra = {}) {
  return createSettingsBackend({
    dataDir: fixture.dataDir,
    homeDir: fixture.homeDir,
    cwd: fixture.cwd,
    usageMonitorPaths: [],
    ...extra,
  });
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

async function postJson(backend, pathname, body = {}) {
  const response = await backend.handleApi(pathname, "POST", body);
  return {
    response,
    payload: JSON.parse(response.body),
  };
}

function surfaceRoot(fixture, surface) {
  return surface === "cli"
    ? path.join(fixture.homeDir, ".gemini", "antigravity-cli")
    : path.join(fixture.homeDir, ".gemini", "antigravity");
}

function writeTranscript(
  fixture,
  {
    conversationId,
    surface = "desktop",
    model = "test-model-1",
    inputTokens = 1000,
    cacheReadTokens = 9000,
    outputTokens = 250,
    stepIndex = 3,
    fileName = "transcript.jsonl",
  },
) {
  const root = surfaceRoot(fixture, surface);
  const brainDir = path.join(root, "brain", conversationId);
  const logsDir = path.join(brainDir, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  const lines = [
    {
      step_index: 0,
      type: "USER_INPUT",
      content: "Continue the task.",
    },
    {
      step_index: stepIndex,
      type: "PLANNER_RESPONSE",
      model,
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: outputTokens,
      content: "Working on the task.",
    },
  ];

  fs.writeFileSync(
    path.join(logsDir, fileName),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    "utf8",
  );

  return { brainDir, logsDir };
}

function writeTranscriptEntries(fixture, conversationId, entries, surface = "desktop") {
  const root = surfaceRoot(fixture, surface);
  const brainDir = path.join(root, "brain", conversationId);
  const logsDir = path.join(brainDir, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );

  return { brainDir, logsDir };
}

function writeSurfaceState(fixture, conversationId, state, surface = "desktop") {
  const dataDir = path.join(
    surfaceRoot(fixture, surface),
    "plugin_data",
    "auto-handoff",
  );
  const statePath = getStatePath(dataDir, conversationId);
  writeJson(statePath, state);
  return { dataDir, statePath };
}

function validConfig(overrides = {}) {
  return {
    ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    ...overrides,
  };
}

after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Manifest and static assets                                          */
/* ------------------------------------------------------------------ */

test("sidecar.json is valid and declares the aux-pane settings view", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(SETTINGS_DIR, "sidecar.json"), "utf8"),
  );

  assert.equal(manifest.command, "node");
  assert.deepEqual(manifest.args, ["main.mjs"]);
  assert.equal(manifest.restart_policy, "always");
  assert.equal(manifest.display_name, "Auto Handoff Settings");
  assert.equal(manifest.has_web_ui, true);
  assert.deepEqual(manifest.agent_permissions, {
    allows_user_interactions: false,
  });
  assert.equal(manifest.ui_config.display_name, "Auto Handoff Settings");
  assert.equal(manifest.ui_config.views.length, 1);
  assert.equal(manifest.ui_config.views[0].path, "/");
  assert.equal(
    manifest.ui_config.views[0].entrypoint,
    "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
  );
  assert.equal(manifest.ui_config.views[0].title, "Auto Handoff Settings");
});

test("static routes serve every asset with no-store and 404 otherwise", async () => {
  const fixture = makeFixture();
  const backend = backendFor(fixture);

  const routes = [
    ["/", /^text\/html/],
    ["/index.html", /^text\/html/],
    ["/styles.css", /^text\/css/],
    ["/app.js", /^application\/javascript/],
  ];

  for (const [route, contentType] of routes) {
    const response = await backend.readStatic(route);
    assert.equal(response.status, 200, route);
    assert.match(response.contentType, contentType, route);
    assert.match(response.headers["Cache-Control"], /no-store/, route);
    assert.ok(response.body.length > 0, route);
  }

  const html = await backend.readStatic("/");
  assert.ok(html.body.includes('<script src="/preload.js"></script>'));

  const missing = await backend.readStatic("/does-not-exist.js");
  assert.equal(missing.status, 404);
  assert.match(missing.headers["Cache-Control"], /no-store/);
});

/* ------------------------------------------------------------------ */
/* /api/state                                                          */
/* ------------------------------------------------------------------ */

test("/api/state returns canonical config plus live transcript and state", async () => {
  const fixture = makeFixture();
  const conversationId = "conv-live";

  writeJson(fixture.configPath, {
    warnPercent: 60,
    handoffPercent: 70,
    hardStopPercent: 85,
    defaultContextLimit: 200000,
    readUsageMonitorLimits: false,
    modelContextLimits: { "test-model-*": 100000 },
  });

  writeTranscript(fixture, {
    conversationId,
    model: "test-model-1",
    inputTokens: 1000,
    cacheReadTokens: 9000,
    outputTokens: 200,
  });

  const handoffPath = path.join(fixture.root, "HANDOFF.md");
  fs.writeFileSync(handoffPath, "# Handoff\n", "utf8");

  const state = createInitialState(conversationId, "desktop");
  Object.assign(state, {
    phase: "WARNED",
    cycle: 2,
    handoffPath,
    consecutiveAutoCompacts: 1,
    lastWorkerResult: { status: "ok", cycle: 2, notified: true },
    lastSuccessorResult: {
      status: "ok",
      newConversationId: "conv-next",
      part: 2,
      cycle: 2,
      at: 1710000000000,
      notified: false,
    },
  });
  writeSurfaceState(fixture, conversationId, state);

  const backend = backendFor(fixture);
  const { response, payload } = await postJson(backend, "/api/state", {
    conversationId,
  });

  assert.equal(response.status, 200);
  assert.equal(payload.config.warnPercent, 60);
  assert.equal(payload.config.handoffPercent, 70);
  assert.equal(payload.configPath, fixture.configPath);
  assert.deepEqual(payload.defaults, DEFAULT_CONFIG);
  assert.deepEqual(payload.sources, { global: true, workspace: false });
  assert.deepEqual(payload.warnings, []);

  assert.equal(payload.session.conversationId, conversationId);
  assert.equal(payload.session.surface, "desktop");
  assert.equal(payload.session.phase, "WARNED");
  assert.equal(payload.session.cycle, 2);
  assert.equal(payload.session.model, "test-model-1");
  assert.equal(payload.session.usedTokens, 10000);
  assert.equal(payload.session.limitTokens, 100000);
  assert.equal(payload.session.limitSource, "global");
  assert.equal(payload.session.percent, 10);
  assert.equal(payload.session.handoffPath, handoffPath);
  assert.equal(payload.session.handoffExists, true);
  assert.deepEqual(payload.session.lastWorkerResult, {
    status: "ok",
    cycle: 2,
    notified: true,
  });
  assert.deepEqual(payload.session.lastSuccessorResult, {
    status: "ok",
    newConversationId: "conv-next",
    part: 2,
    cycle: 2,
    at: 1710000000000,
    notified: false,
  });
  assert.equal(payload.session.burnRatePerTurn, 0);
  assert.equal(payload.session.estTurnsToHandoff, null);
});

test("/api/state discovers antigravity-cli transcripts and state", async () => {
  const fixture = makeFixture();
  const conversationId = "conv-cli";

  writeJson(fixture.configPath, {
    readUsageMonitorLimits: false,
    modelContextLimits: { "cli-model-*": 50000 },
  });
  writeTranscript(fixture, {
    conversationId,
    surface: "cli",
    model: "cli-model-1",
    inputTokens: 2000,
    cacheReadTokens: 3000,
    outputTokens: 100,
    fileName: "transcript_full.jsonl",
  });

  const state = createInitialState(conversationId, "cli");
  Object.assign(state, { phase: "HANDOFF_REQUESTED", cycle: 1 });
  writeSurfaceState(fixture, conversationId, state, "cli");

  const { payload } = await postJson(backendFor(fixture), "/api/state", {
    conversationId,
  });

  assert.equal(payload.session.surface, "cli");
  assert.equal(payload.session.phase, "HANDOFF_REQUESTED");
  assert.equal(payload.session.cycle, 1);
  assert.equal(payload.session.model, "cli-model-1");
  assert.equal(payload.session.usedTokens, 5000);
  assert.equal(payload.session.limitTokens, 50000);
  assert.equal(payload.session.limitSource, "global");
  assert.equal(payload.warnings.length, 0);
});

test("/api/state reports burn rate and estimated turns to handoff", async () => {
  const fixture = makeFixture();
  const conversationId = "conv-burn-rate";

  writeJson(fixture.configPath, {
    handoffPercent: 80,
    readUsageMonitorLimits: false,
    modelContextLimits: { "burn-model-*": 100000 },
  });

  writeTranscriptEntries(fixture, conversationId, [
    { step_index: 0, type: "USER_INPUT", content: "Continue the task." },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      model: "burn-model-1",
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: "First turn.",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      model: "burn-model-1",
      input_tokens: 5000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: "Second turn.",
    },
    { step_index: 3, type: "CHECKPOINT", content: "Compacted." },
    ...[[4, 6000], [5, 12000], [6, 15000]].map(([step, tokens]) => ({
      step_index: step,
      type: "PLANNER_RESPONSE",
      model: "burn-model-1",
      input_tokens: tokens,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: `Post-compact turn ${step}.`,
    })),
  ]);

  const { response, payload } = await postJson(backendFor(fixture), "/api/state", {
    conversationId,
  });

  assert.equal(response.status, 200);
  assert.equal(payload.session.model, "burn-model-1");
  assert.equal(payload.session.usedTokens, 15000);
  assert.equal(payload.session.limitTokens, 100000);
  assert.equal(payload.session.burnRatePerTurn, 4500);
  assert.equal(payload.session.estTurnsToHandoff, 15);
});

test("/api/state falls back to an idle session and warns without a transcript", async () => {
  const fixture = makeFixture();
  const backend = backendFor(fixture);
  const conversationId = "conv-missing";

  const { response, payload } = await postJson(backend, "/api/state", {
    conversationId,
  });

  assert.equal(response.status, 200);
  assert.equal(payload.config.warnPercent, DEFAULT_CONFIG.warnPercent);
  assert.deepEqual(payload.sources, { global: false, workspace: false });
  assert.equal(payload.session.conversationId, conversationId);
  assert.equal(payload.session.surface, "unknown");
  assert.equal(payload.session.phase, "IDLE");
  assert.equal(payload.session.cycle, 0);
  assert.equal(payload.session.model, "");
  assert.equal(payload.session.usedTokens, 0);
  assert.equal(payload.session.limitTokens, DEFAULT_CONFIG.defaultContextLimit);
  assert.equal(payload.session.limitSource, "default");
  assert.equal(payload.session.handoffExists, false);
  assert.equal(payload.session.burnRatePerTurn, 0);
  assert.equal(payload.session.estTurnsToHandoff, null);
  assert.equal(payload.session.lastSuccessorResult, null);
  assert.ok(payload.warnings.some((warning) => /transcript/i.test(warning)));

  const noConversation = await postJson(backend, "/api/state", {});
  assert.equal(noConversation.payload.session.conversationId, "");
  assert.ok(
    noConversation.payload.warnings.some((warning) =>
      /No active conversation/i.test(warning),
    ),
  );
});

/* ------------------------------------------------------------------ */
/* /api/save                                                           */
/* ------------------------------------------------------------------ */

test("/api/save writes a full config atomically and reloads cleanly", async () => {
  const fixture = makeFixture();
  const backend = backendFor(fixture);

  const config = validConfig({
    warnPercent: 55,
    handoffPercent: 65,
    hardStopPercent: 85,
    hardStopBehavior: "block",
    compactStrategy: "assisted",
    autoResumeAfterCompact: false,
    handoffFile: "notes/HANDOFF.md",
    cooldownSteps: 2,
    defaultContextLimit: 128000,
    modelContextLimits: { "custom-model-*": 131072 },
    readUsageMonitorLimits: false,
    showStatusBanner: false,
    cliAutoCompact: {
      ...DEFAULT_CONFIG.cliAutoCompact,
      enabled: false,
      delayMs: 250,
      compactTimeoutSec: 60,
      resumeTimeoutSec: 90,
      maxConsecutiveAutoCompacts: 2,
      resumeMode: "accept-edits",
      allowInteractiveTui: true,
      resumePrompt: "Resume from HANDOFF.md.",
    },
  });

  const { response, payload } = await postJson(backend, "/api/save", {
    config,
  });

  assert.equal(response.status, 200);
  assert.equal(payload.config.warnPercent, 55);
  assert.equal(payload.config.handoffPercent, 65);
  assert.equal(payload.config.hardStopPercent, 85);
  assert.equal(payload.config.hardStopBehavior, "block");
  assert.equal(payload.config.compactStrategy, "assisted");
  assert.equal(payload.config.autoResumeAfterCompact, false);
  assert.equal(payload.config.handoffFile, "notes/HANDOFF.md");
  assert.equal(payload.config.cooldownSteps, 2);
  assert.equal(payload.config.defaultContextLimit, 128000);
  assert.equal(payload.config.modelContextLimits["custom-model-*"], 131072);
  assert.equal(payload.config.cliAutoCompact.delayMs, 250);
  assert.equal(payload.config.cliAutoCompact.resumeMode, "accept-edits");
  assert.equal(payload.config.cliAutoCompact.resumePrompt, "Resume from HANDOFF.md.");

  assert.ok(fs.existsSync(fixture.configPath));
  const onDisk = readJson(fixture.configPath);
  assert.equal(onDisk.warnPercent, 55);
  assert.equal(onDisk.handoffFile, "notes/HANDOFF.md");
  assert.equal(onDisk.modelContextLimits["custom-model-*"], 131072);
  assert.deepEqual(
    fs.readdirSync(fixture.dataDir).filter((name) => name.includes(".tmp.")),
    [],
  );

  const reloaded = loadConfig({
    dataDir: fixture.dataDir,
    usageMonitorPaths: [],
  });
  assert.equal(reloaded.config.warnPercent, 55);
  assert.equal(reloaded.config.hardStopBehavior, "block");
  assert.deepEqual(reloaded.sources, { global: true, workspace: false });

  const after = await postJson(backend, "/api/state", {});
  assert.equal(after.payload.config.handoffPercent, 65);
  assert.equal(after.payload.config.showStatusBanner, false);
});

test("/api/save persists autoContinue, rollingHandoff, and bloatAlertTokens", async () => {
  const fixture = makeFixture();
  const autoContinue = {
    instantResumeAfterCompact: false,
    afkSuccessor: true,
    maxSuccessorChain: 7,
    untilDone: true,
    maxAutoContinues: 12,
  };
  const { response, payload } = await postJson(
    backendFor(fixture),
    "/api/save",
    {
      config: validConfig({
        rollingHandoff: false,
        bloatAlertTokens: 45000,
        autoContinue,
      }),
    },
  );

  assert.equal(response.status, 200);
  assert.equal(payload.config.rollingHandoff, false);
  assert.equal(payload.config.bloatAlertTokens, 45000);
  assert.deepEqual(payload.config.autoContinue, autoContinue);

  const onDisk = readJson(fixture.configPath);
  assert.equal(onDisk.rollingHandoff, false);
  assert.equal(onDisk.bloatAlertTokens, 45000);
  assert.deepEqual(onDisk.autoContinue, autoContinue);

  const reloaded = loadConfig({
    dataDir: fixture.dataDir,
    usageMonitorPaths: [],
  });
  assert.equal(reloaded.config.rollingHandoff, false);
  assert.equal(reloaded.config.bloatAlertTokens, 45000);
  assert.deepEqual(reloaded.config.autoContinue, autoContinue);
});

test("/api/save merges partial config over defaults and existing values", async () => {
  const fixture = makeFixture();
  writeJson(fixture.configPath, {
    handoffPercent: 75,
    showStatusBanner: false,
  });

  const { response, payload } = await postJson(backendFor(fixture), "/api/save", {
    config: { warnPercent: 50, cooldownSteps: 1 },
  });

  assert.equal(response.status, 200);
  assert.equal(payload.config.warnPercent, 50);
  assert.equal(payload.config.handoffPercent, 75);
  assert.equal(payload.config.hardStopPercent, DEFAULT_CONFIG.hardStopPercent);
  assert.equal(payload.config.cooldownSteps, 1);
  assert.equal(payload.config.showStatusBanner, false);
  assert.equal(
    payload.config.cliAutoCompact.enabled,
    DEFAULT_CONFIG.cliAutoCompact.enabled,
  );
});

test("/api/save rejects invalid configs without corrupting the disk", async () => {
  const fixture = makeFixture();
  writeJson(
    fixture.configPath,
    validConfig({ warnPercent: 60, handoffPercent: 70, hardStopPercent: 85 }),
  );
  const backend = backendFor(fixture);
  const diskBefore = fs.readFileSync(fixture.configPath, "utf8");
  const base = validConfig();

  const invalidCases = [
    {
      name: "out-of-order thresholds",
      config: { ...base, warnPercent: 85, handoffPercent: 80, hardStopPercent: 90 },
      pattern: /warnPercent|handoffPercent/i,
    },
    {
      name: "warn below range",
      config: { ...base, warnPercent: 5 },
      pattern: /warnPercent/i,
    },
    {
      name: "hard stop above range",
      config: { ...base, hardStopPercent: 99 },
      pattern: /hardStopPercent/i,
    },
    {
      name: "invalid hardStopBehavior",
      config: { ...base, hardStopBehavior: "explode" },
      pattern: /hardStopBehavior/i,
    },
    {
      name: "invalid compactStrategy",
      config: { ...base, compactStrategy: "sometimes" },
      pattern: /compactStrategy/i,
    },
    {
      name: "invalid CLI resumeMode",
      config: {
        ...base,
        cliAutoCompact: { ...base.cliAutoCompact, resumeMode: "yolo" },
      },
      pattern: /resumeMode/i,
    },
    {
      name: "negative CLI delay",
      config: {
        ...base,
        cliAutoCompact: { ...base.cliAutoCompact, delayMs: -1 },
      },
      pattern: /delayMs/i,
    },
    {
      name: "empty handoffFile",
      config: { ...base, handoffFile: "   " },
      pattern: /handoffFile/i,
    },
    {
      name: "empty resumePrompt",
      config: {
        ...base,
        cliAutoCompact: { ...base.cliAutoCompact, resumePrompt: "" },
      },
      pattern: /resumePrompt/i,
    },
    {
      name: "zero defaultContextLimit",
      config: { ...base, defaultContextLimit: 0 },
      pattern: /defaultContextLimit/i,
    },
    {
      name: "negative cooldownSteps",
      config: { ...base, cooldownSteps: -1 },
      pattern: /cooldownSteps/i,
    },
    {
      name: "negative bloatAlertTokens",
      config: { ...base, bloatAlertTokens: -1 },
      pattern: /bloatAlertTokens/i,
    },
    {
      name: "non-integer bloatAlertTokens",
      config: { ...base, bloatAlertTokens: 1500.5 },
      pattern: /bloatAlertTokens/i,
    },
    {
      name: "non-boolean rollingHandoff",
      config: { ...base, rollingHandoff: "yes" },
      pattern: /rollingHandoff/i,
    },
    {
      name: "invalid autoContinue boolean",
      config: {
        ...base,
        autoContinue: { ...base.autoContinue, afkSuccessor: "yes" },
      },
      pattern: /autoContinue\.afkSuccessor/i,
    },
    {
      name: "maxSuccessorChain below range",
      config: {
        ...base,
        autoContinue: { ...base.autoContinue, maxSuccessorChain: 0 },
      },
      pattern: /maxSuccessorChain/i,
    },
    {
      name: "maxSuccessorChain above range",
      config: {
        ...base,
        autoContinue: { ...base.autoContinue, maxSuccessorChain: 11 },
      },
      pattern: /maxSuccessorChain/i,
    },
    {
      name: "maxAutoContinues below range",
      config: {
        ...base,
        autoContinue: { ...base.autoContinue, maxAutoContinues: 0 },
      },
      pattern: /maxAutoContinues/i,
    },
    {
      name: "maxAutoContinues above range",
      config: {
        ...base,
        autoContinue: { ...base.autoContinue, maxAutoContinues: 21 },
      },
      pattern: /maxAutoContinues/i,
    },
    {
      name: "unknown autoContinue key",
      config: {
        ...base,
        autoContinue: { ...base.autoContinue, surprise: true },
      },
      pattern: /Unknown autoContinue key/i,
    },
    {
      name: "invalid model context limit",
      config: { ...base, modelContextLimits: { "bad-model-*": 0 } },
      pattern: /modelContextLimits/i,
    },
    {
      name: "non-boolean enabled",
      config: { ...base, enabled: "yes" },
      pattern: /enabled/i,
    },
    {
      name: "unknown top-level key",
      config: { ...base, surprise: true },
      pattern: /Unknown config key/i,
    },
  ];

  for (const { name, config, pattern } of invalidCases) {
    const { response, payload } = await postJson(backend, "/api/save", {
      config,
    });
    assert.equal(response.status, 400, name);
    assert.equal(typeof payload.error, "string", name);
    assert.ok(Array.isArray(payload.errors), name);
    assert.ok(payload.errors.length > 0, name);
    assert.match(payload.errors.join(" | "), pattern, name);
    assert.equal(
      fs.readFileSync(fixture.configPath, "utf8"),
      diskBefore,
      `${name} must not corrupt the config file`,
    );
  }

  const missing = await postJson(backend, "/api/save", {});
  assert.equal(missing.response.status, 400);
  assert.match(missing.payload.errors.join(" | "), /config/i);

  const notAnObject = await postJson(backend, "/api/save", {
    config: "not a config",
  });
  assert.equal(notAnObject.response.status, 400);
});

/* ------------------------------------------------------------------ */
/* /api/reset                                                          */
/* ------------------------------------------------------------------ */

test("/api/reset removes the shared config and restores defaults", async () => {
  const fixture = makeFixture();
  writeJson(fixture.configPath, {
    warnPercent: 60,
    handoffPercent: 70,
    hardStopPercent: 85,
    showStatusBanner: false,
  });

  const backend = backendFor(fixture);
  const before = await postJson(backend, "/api/state", {});
  assert.equal(before.payload.config.warnPercent, 60);

  const { response, payload } = await postJson(backend, "/api/reset", {});

  assert.equal(response.status, 200);
  assert.deepEqual(payload.config, DEFAULT_CONFIG);
  assert.deepEqual(payload.sources, { global: false, workspace: false });
  assert.equal(fs.existsSync(fixture.configPath), false);
  assert.equal(payload.session.phase, "IDLE");
});

/* ------------------------------------------------------------------ */
/* /api/arm                                                            */
/* ------------------------------------------------------------------ */

test("/api/arm validates conversationId and arms a new live state file", async () => {
  const fixture = makeFixture();
  const backend = backendFor(fixture);

  const missing = await postJson(backend, "/api/arm", {});
  assert.equal(missing.response.status, 400);
  assert.match(missing.payload.error, /conversationId/i);
  assert.match(missing.payload.errors.join(" | "), /conversationId/i);

  const conversationId = "conv-arm";
  const handoffPath = path.join(fixture.root, "MY-HANDOFF.md");
  const before = Date.now();
  const { response, payload } = await postJson(backend, "/api/arm", {
    conversationId,
    handoffPath,
  });
  const after = Date.now();

  assert.equal(response.status, 200);
  assert.equal(payload.session.conversationId, conversationId);
  assert.equal(payload.session.phase, "AWAITING_COMPACT");
  assert.equal(payload.session.handoffPath, handoffPath);

  const statePath = getStatePath(fixture.dataDir, conversationId);
  assert.ok(fs.existsSync(statePath));

  const saved = loadState(fixture.dataDir, conversationId);
  assert.equal(saved.phase, "AWAITING_COMPACT");
  assert.equal(saved.handoffPath, handoffPath);
  assert.ok(saved.handoffWrittenAt >= before);
  assert.ok(saved.handoffWrittenAt <= after);
});

test("/api/arm updates a discovered surface state without losing fields", async () => {
  const fixture = makeFixture();
  const conversationId = "conv-arm-surface";

  const state = createInitialState(conversationId, "desktop");
  Object.assign(state, {
    cycle: 4,
    lastWorkerResult: { status: "ok", cycle: 4, notified: true },
  });
  const surface = writeSurfaceState(fixture, conversationId, state);

  const { response, payload } = await postJson(backendFor(fixture), "/api/arm", {
    conversationId,
  });

  assert.equal(response.status, 200);
  assert.equal(payload.session.phase, "AWAITING_COMPACT");
  assert.equal(payload.session.cycle, 4);

  const saved = loadState(surface.dataDir, conversationId);
  assert.equal(saved.phase, "AWAITING_COMPACT");
  assert.equal(saved.cycle, 4);
  assert.deepEqual(saved.lastWorkerResult, {
    status: "ok",
    cycle: 4,
    notified: true,
  });
  assert.equal(
    fs.existsSync(getStatePath(fixture.dataDir, conversationId)),
    false,
  );
});

/* ------------------------------------------------------------------ */
/* UI hygiene                                                          */
/* ------------------------------------------------------------------ */

test("UI uses preload, sidecar fetch, safe DOM and only --ah-* CSS tokens", () => {
  const html = fs.readFileSync(path.join(SETTINGS_DIR, "index.html"), "utf8");
  const app = fs.readFileSync(path.join(SETTINGS_DIR, "app.js"), "utf8");
  const css = fs
    .readFileSync(path.join(SETTINGS_DIR, "styles.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");

  assert.ok(html.includes('<script src="/preload.js"></script>'));
  assert.ok(html.includes('href="/styles.css"'));
  assert.ok(html.includes('src="/app.js"'));
  for (const id of [
    "masterEnabled",
    "refreshBtn",
    "warnRange",
    "warnNumber",
    "handoffRange",
    "handoffNumber",
    "hardStopRange",
    "hardStopNumber",
    "burnRate",
    "estTurnsLeft",
    "instantResumeAfterCompact",
    "rollingHandoff",
    "afkSuccessor",
    "untilDone",
    "maxSuccessorChain",
    "maxAutoContinues",
    "bloatAlertTokens",
    "modelLimitsList",
    "cliResumePrompt",
    "armBtn",
    "dirtyIndicator",
    "resetBtn",
    "saveBtn",
    "statusToast",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing control ${id}`);
  }

  for (const id of [
    "burnRate",
    "estTurnsLeft",
    "instantResumeAfterCompact",
    "rollingHandoff",
    "afkSuccessor",
    "untilDone",
    "maxSuccessorChain",
    "maxAutoContinues",
    "bloatAlertTokens",
  ]) {
    assert.ok(app.includes(id), `missing app wiring for ${id}`);
  }

  assert.ok(app.includes("window.sidecar?.fetch"));
  assert.ok(app.includes("window.fetch"));
  assert.ok(app.includes("document.createElement"));
  assert.ok(!/innerHTML\s*=/.test(app));
  assert.ok(!/insertAdjacentHTML/.test(app));

  assert.ok(!/radial-gradient/.test(css), "zero radial-gradient allowed");
  assert.ok(!/linear-gradient/.test(css), "zero linear-gradient allowed");
  assert.ok(
    !/text-transform\s*:\s*uppercase/i.test(css),
    "zero uppercase transforms allowed",
  );
  assert.ok(!/backdrop-filter/.test(css), "zero backdrop-filter allowed");

  const customProperties = [
    ...css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g),
  ].map((match) => match[1]);
  assert.ok(customProperties.length > 0);

  for (const property of customProperties) {
    assert.match(property, /^--ah-/, `${property} must be namespaced`);
  }
  for (const forbidden of [
    "--background",
    "--foreground",
    "--muted",
    "--radius",
  ]) {
    assert.ok(
      !customProperties.includes(forbidden),
      `${forbidden} must not be defined`,
    );
  }
});
