import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_CONFIG,
  getPluginDataDir,
  getConfigPaths,
  loadConfig,
  validateConfig,
  setConfigValue,
  resetConfig,
  resolveModelContextLimit,
  matchModelPattern,
  readUsageMonitorLimits,
} from "../scripts/lib/config.mjs";

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-handoff-config-"));
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return {
    root,
    dataDir,
    cwd,
    globalPath: path.join(dataDir, "config.json"),
    workspacePath: path.join(cwd, ".agents", "auto-handoff.json"),
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function listTemps(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((name) => name.includes(".tmp."));
}

describe("DEFAULT_CONFIG", () => {
  test("matches the specification defaults", () => {
    assert.equal(DEFAULT_CONFIG.enabled, true);
    assert.equal(DEFAULT_CONFIG.warnPercent, 70);
    assert.equal(DEFAULT_CONFIG.handoffPercent, 80);
    assert.equal(DEFAULT_CONFIG.hardStopPercent, 90);
    assert.equal(DEFAULT_CONFIG.hardStopBehavior, "warn");
    assert.equal(DEFAULT_CONFIG.compactStrategy, "auto");
    assert.equal(DEFAULT_CONFIG.autoResumeAfterCompact, true);
    assert.equal(DEFAULT_CONFIG.handoffFile, "auto");
    assert.equal(DEFAULT_CONFIG.cooldownSteps, 4);
    assert.equal(DEFAULT_CONFIG.defaultContextLimit, 256000);
    assert.equal(DEFAULT_CONFIG.readUsageMonitorLimits, true);
    assert.equal(DEFAULT_CONFIG.showStatusBanner, true);
    assert.equal(DEFAULT_CONFIG.rollingHandoff, true);
    assert.equal(DEFAULT_CONFIG.bloatAlertTokens, 30000);
    assert.equal(DEFAULT_CONFIG.autoContinue.instantResumeAfterCompact, true);
    assert.equal(DEFAULT_CONFIG.autoContinue.afkSuccessor, false);
    assert.equal(DEFAULT_CONFIG.autoContinue.maxSuccessorChain, 3);
    assert.equal(DEFAULT_CONFIG.autoContinue.untilDone, false);
    assert.equal(DEFAULT_CONFIG.autoContinue.maxAutoContinues, 5);
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.enabled, true);
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.delayMs, 1500);
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.compactTimeoutSec, 120);
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.resumeTimeoutSec, 300);
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.maxConsecutiveAutoCompacts, 3);
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.resumeMode, "default");
    assert.equal(DEFAULT_CONFIG.cliAutoCompact.allowInteractiveTui, false);
    assert.match(DEFAULT_CONFIG.cliAutoCompact.resumePrompt, /HANDOFF\.md/);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gpt-oss-120b-*"], 128000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gemini-4-neon-*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gemini-4-carbon-*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gemini-4-argon-*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gemini-4-hydrogen-*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gemini-3.8-flash-*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["gemini-pro-orchestrator*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["claude-opus-5-5-*"], 512000);
    assert.equal(DEFAULT_CONFIG.modelContextLimits["claude-sonnet-5-5-*"], 512000);
  });

  test("is deeply frozen", () => {
    assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
    assert.equal(Object.isFrozen(DEFAULT_CONFIG.modelContextLimits), true);
    assert.equal(Object.isFrozen(DEFAULT_CONFIG.cliAutoCompact), true);
    assert.equal(Object.isFrozen(DEFAULT_CONFIG.autoContinue), true);
    assert.throws(() => {
      DEFAULT_CONFIG.warnPercent = 1;
    }, TypeError);
    assert.throws(() => {
      DEFAULT_CONFIG.cliAutoCompact.delayMs = 0;
    }, TypeError);
    assert.throws(() => {
      DEFAULT_CONFIG.autoContinue.maxAutoContinues = 1;
    }, TypeError);
  });
});

describe("getPluginDataDir / getConfigPaths", () => {
  test("uses PLUGIN_DATA when present", () => {
    assert.equal(
      getPluginDataDir({ PLUGIN_DATA: path.join("C:", "custom-data") }),
      path.join("C:", "custom-data"),
    );
  });

  test("falls back to ~/.gemini/config/plugin-data/auto-handoff", () => {
    const expected = path.join(
      os.homedir(),
      ".gemini",
      "config",
      "plugin-data",
      "auto-handoff",
    );
    assert.equal(getPluginDataDir({}), expected);

    const previous = process.env.PLUGIN_DATA;
    delete process.env.PLUGIN_DATA;
    try {
      assert.equal(getPluginDataDir(), expected);
    } finally {
      if (previous === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = previous;
    }
  });

  test("builds global and workspace paths", () => {
    const { dataDir, cwd, workspacePath } = makeTempWorkspace();
    try {
      const paths = getConfigPaths({ dataDir, cwd });
      assert.equal(paths.globalPath, path.join(dataDir, "config.json"));
      assert.equal(paths.workspacePath, workspacePath);
      assert.equal(getConfigPaths({ dataDir }).workspacePath, null);
    } finally {
      fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
    }
  });
});

describe("loadConfig", () => {
  test("returns defaults when neither config file exists", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = loadConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd });
      assert.deepEqual(result.config, DEFAULT_CONFIG);
      assert.deepEqual(result.sources, { global: false, workspace: false });
      assert.deepEqual(result.warnings, []);
    } finally {
      tmp.cleanup();
    }
  });

  test("applies precedence defaults < global < workspace with deep merging", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.globalPath, {
        warnPercent: 60,
        handoffPercent: 72,
        showStatusBanner: false,
        modelContextLimits: {
          "custom-model-*": 123000,
        },
        cliAutoCompact: {
          delayMs: 2000,
          resumePrompt: "Global resume prompt",
        },
      });
      writeJson(tmp.workspacePath, {
        handoffPercent: 78,
        modelContextLimits: {
          "custom-model-*": 456000,
          "exact-model": 999000,
        },
        cliAutoCompact: {
          resumeMode: "accept-edits",
        },
      });

      const { config, sources, warnings } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
      });

      assert.deepEqual(sources, { global: true, workspace: true });
      assert.deepEqual(warnings, []);
      // Scalars: workspace wins over global, global wins over defaults.
      assert.equal(config.handoffPercent, 78);
      assert.equal(config.warnPercent, 60);
      assert.equal(config.showStatusBanner, false);
      assert.equal(config.hardStopPercent, DEFAULT_CONFIG.hardStopPercent);
      // Nested objects are deep-merged, not replaced.
      assert.equal(config.modelContextLimits["custom-model-*"], 456000);
      assert.equal(config.modelContextLimits["exact-model"], 999000);
      assert.equal(
        config.modelContextLimits["gemini-4-neon-*"],
        DEFAULT_CONFIG.modelContextLimits["gemini-4-neon-*"],
      );
      assert.equal(config.cliAutoCompact.delayMs, 2000);
      assert.equal(config.cliAutoCompact.resumePrompt, "Global resume prompt");
      assert.equal(config.cliAutoCompact.resumeMode, "accept-edits");
      assert.equal(
        config.cliAutoCompact.compactTimeoutSec,
        DEFAULT_CONFIG.cliAutoCompact.compactTimeoutSec,
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("inherits the canonical shared global config under a surface PLUGIN_DATA", () => {
    const tmp = makeTempWorkspace();
    const home = path.join(tmp.root, "home");
    const fallbackDir = path.join(
      home,
      ".gemini",
      "config",
      "plugin-data",
      "auto-handoff",
    );
    const surfaceDir = path.join(
      home,
      ".gemini",
      "antigravity",
      "plugin_data",
      "auto-handoff",
    );
    const sharedGlobalPath = path.join(fallbackDir, "config.json");
    const surfaceGlobalPath = path.join(surfaceDir, "config.json");

    try {
      writeJson(sharedGlobalPath, {
        warnPercent: 55,
        handoffPercent: 66,
        showStatusBanner: false,
        modelContextLimits: {
          "shared-model-*": 111000,
          "overridden-model-*": 100000,
        },
        cliAutoCompact: { delayMs: 2500 },
      });
      writeJson(surfaceGlobalPath, {
        handoffPercent: 72,
        hardStopPercent: 95,
        modelContextLimits: {
          "surface-model-*": 222000,
          "overridden-model-*": 333000,
        },
      });
      writeJson(tmp.workspacePath, { warnPercent: 60 });

      const { config, sources, warnings } = loadConfig({
        cwd: tmp.cwd,
        env: { PLUGIN_DATA: surfaceDir },
        sharedGlobalPath,
        usageMonitorPaths: [],
      });

      assert.deepEqual(sources, { global: true, workspace: true });
      assert.deepEqual(warnings, []);
      // Canonical shared config is inherited when the surface file is silent.
      assert.equal(config.showStatusBanner, false);
      assert.equal(config.cliAutoCompact.delayMs, 2500);
      // Surface overrides the shared global, workspace overrides both.
      assert.equal(config.handoffPercent, 72);
      assert.equal(config.hardStopPercent, 95);
      assert.equal(config.warnPercent, 60);
      assert.equal(config.modelContextLimits["shared-model-*"], 111000);
      assert.equal(config.modelContextLimits["surface-model-*"], 222000);
      assert.equal(config.modelContextLimits["overridden-model-*"], 333000);
      // Layer precedence snapshot keeps shared global then surface global.
      assert.deepEqual(config.globalModelContextLimits, {
        "shared-model-*": 111000,
        "overridden-model-*": 333000,
        "surface-model-*": 222000,
      });
      assert.deepEqual(
        resolveModelContextLimit("overridden-model-latest", config),
        { limit: 333000, source: "global" },
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("an explicit dataDir ignores PLUGIN_DATA and shared global config", () => {
    const tmp = makeTempWorkspace();
    const surfaceDir = path.join(tmp.root, "surface");
    const sharedGlobalPath = path.join(tmp.root, "shared", "config.json");

    try {
      writeJson(sharedGlobalPath, { handoffPercent: 70 });
      writeJson(path.join(surfaceDir, "config.json"), { warnPercent: 40 });
      writeJson(tmp.globalPath, { hardStopPercent: 93 });

      const { config, sources } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        env: { PLUGIN_DATA: surfaceDir },
        sharedGlobalPath,
        usageMonitorPaths: [],
      });

      assert.deepEqual(sources, { global: true, workspace: false });
      assert.equal(config.hardStopPercent, 93);
      assert.equal(config.handoffPercent, DEFAULT_CONFIG.handoffPercent);
      assert.equal(config.warnPercent, DEFAULT_CONFIG.warnPercent);
      assert.equal(config.globalModelContextLimits, undefined);
    } finally {
      tmp.cleanup();
    }
  });

  test("deep-merges v2 auto-continue objects across global and workspace layers", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.globalPath, {
        rollingHandoff: false,
        bloatAlertTokens: 12000,
        autoContinue: {
          untilDone: true,
          maxAutoContinues: 8,
        },
      });
      writeJson(tmp.workspacePath, {
        autoContinue: {
          afkSuccessor: true,
          maxSuccessorChain: 7,
        },
      });

      const { config, warnings } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
      });

      assert.deepEqual(warnings, []);
      assert.equal(config.rollingHandoff, false);
      assert.equal(config.bloatAlertTokens, 12000);
      assert.equal(config.autoContinue.untilDone, true);
      assert.equal(config.autoContinue.maxAutoContinues, 8);
      assert.equal(config.autoContinue.afkSuccessor, true);
      assert.equal(config.autoContinue.maxSuccessorChain, 7);
      // Fields absent from every layer keep their defaults.
      assert.equal(
        config.autoContinue.instantResumeAfterCompact,
        DEFAULT_CONFIG.autoContinue.instantResumeAfterCompact,
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("v1 config files remain fully backward compatible", () => {
    const tmp = makeTempWorkspace();
    try {
      // A v1 config.json has no rollingHandoff, bloatAlertTokens, or autoContinue.
      writeJson(tmp.globalPath, {
        enabled: true,
        warnPercent: 60,
        handoffPercent: 75,
        hardStopPercent: 90,
        compactStrategy: "assisted",
        showStatusBanner: false,
        cliAutoCompact: { delayMs: 2000 },
      });

      const { config, warnings } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
      });

      assert.deepEqual(warnings, []);
      assert.equal(config.warnPercent, 60);
      assert.equal(config.showStatusBanner, false);
      assert.equal(config.rollingHandoff, true);
      assert.equal(config.bloatAlertTokens, 30000);
      assert.deepEqual(config.autoContinue, DEFAULT_CONFIG.autoContinue);
    } finally {
      tmp.cleanup();
    }
  });

  test("setConfigValue upgrades a v1 config with a single autoContinue field", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.globalPath, { warnPercent: 60, handoffPercent: 75 });

      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "autoContinue.untilDone",
        rawValue: "true",
      });

      assert.equal(result.config.warnPercent, 60);
      assert.equal(result.config.autoContinue.untilDone, true);
      assert.equal(
        result.config.autoContinue.instantResumeAfterCompact,
        DEFAULT_CONFIG.autoContinue.instantResumeAfterCompact,
      );
      assert.equal(
        result.config.autoContinue.maxAutoContinues,
        DEFAULT_CONFIG.autoContinue.maxAutoContinues,
      );

      const persisted = readJson(tmp.globalPath);
      assert.equal(persisted.warnPercent, 60);
      assert.deepEqual(persisted.autoContinue, { untilDone: true });
    } finally {
      tmp.cleanup();
    }
  });

  test("Review Focus #2: malformed global and workspace JSON never throws", () => {
    const tmp = makeTempWorkspace();
    try {
      fs.writeFileSync(tmp.globalPath, '{ "warnPercent": 60, ', "utf8");
      fs.mkdirSync(path.dirname(tmp.workspacePath), { recursive: true });
      fs.writeFileSync(tmp.workspacePath, "not json at all", "utf8");

      let result;
      assert.doesNotThrow(() => {
        result = loadConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd });
      });

      assert.deepEqual(result.config, DEFAULT_CONFIG);
      assert.deepEqual(result.sources, { global: false, workspace: false });
      assert.equal(result.warnings.length, 2);
      assert.ok(result.warnings.every((warning) => typeof warning === "string"));
      assert.ok(result.warnings[0].includes(tmp.globalPath));
      assert.ok(result.warnings[1].includes(tmp.workspacePath));
      assert.ok(
        result.warnings.some((warning) => /json/i.test(warning)),
        "warnings should describe the JSON problem",
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("Review Focus #2: a corrupt workspace falls back to a valid global layer", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.globalPath, { handoffPercent: 75 });
      fs.mkdirSync(path.dirname(tmp.workspacePath), { recursive: true });
      fs.writeFileSync(tmp.workspacePath, "{ broken", "utf8");

      const { config, sources, warnings } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
      });

      assert.equal(config.handoffPercent, 75);
      assert.deepEqual(sources, { global: true, workspace: false });
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes(tmp.workspacePath));
    } finally {
      tmp.cleanup();
    }
  });

  test("a non-object config document is ignored with a warning", () => {
    const tmp = makeTempWorkspace();
    try {
      fs.writeFileSync(tmp.globalPath, "[1, 2, 3]", "utf8");
      const { config, sources, warnings } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
      });
      assert.deepEqual(config, DEFAULT_CONFIG);
      assert.equal(sources.global, false);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes(tmp.globalPath));
    } finally {
      tmp.cleanup();
    }
  });

  test("tolerates a UTF-8 BOM on config files", () => {
    const tmp = makeTempWorkspace();
    try {
      fs.writeFileSync(
        tmp.globalPath,
        `\uFEFF${JSON.stringify({ handoffPercent: 75 })}`,
        "utf8",
      );
      const { config, sources, warnings } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
      });
      assert.equal(config.handoffPercent, 75);
      assert.equal(sources.global, true);
      assert.deepEqual(warnings, []);
    } finally {
      tmp.cleanup();
    }
  });

  test("accepts usageMonitorPaths without throwing", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        usageMonitorPaths: [path.join(tmp.root, "missing.json")],
      });
      assert.deepEqual(result.config, DEFAULT_CONFIG);
    } finally {
      tmp.cleanup();
    }
  });

  test("custom usageMonitorPaths are reusable by resolveModelContextLimit", () => {
    const tmp = makeTempWorkspace();
    try {
      const settingsPath = path.join(tmp.root, "settings.json");
      writeJson(settingsPath, {
        modelContextWindows: { "model:gemini-4-neon": "512K" },
      });

      const { config } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        usageMonitorPaths: settingsPath,
      });

      assert.deepEqual(config, DEFAULT_CONFIG);
      assert.deepEqual(
        resolveModelContextLimit("gemini-4-neon-latest", config),
        { limit: 524288, source: "usage-monitor" },
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("loaded layer overrides enforce precedence without caller re-reads", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.globalPath, {
        modelContextLimits: {
          "gemini-4-neon-*": 350000,
          "gemini-4-carbon-*": 360000,
        },
      });
      writeJson(tmp.workspacePath, {
        modelContextLimits: {
          "gemini-4-neon-*": 400000,
        },
      });
      const settingsPath = path.join(tmp.root, "settings.json");
      writeJson(settingsPath, {
        modelContextWindows: {
          "model:gemini-4-neon": "512K",
          "model:gemini-4-argon": "300K",
        },
      });

      const { config } = loadConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        usageMonitorPaths: settingsPath,
      });

      assert.deepEqual(
        resolveModelContextLimit("gemini-4-neon-latest", config),
        { limit: 400000, source: "workspace" },
      );
      assert.deepEqual(
        resolveModelContextLimit("gemini-4-carbon-latest", config),
        { limit: 360000, source: "global" },
      );
      assert.deepEqual(
        resolveModelContextLimit("gemini-4-argon-latest", config),
        { limit: 307200, source: "usage-monitor" },
      );
      assert.deepEqual(
        resolveModelContextLimit("unmatched-model", config),
        { limit: 256000, source: "default" },
      );
    } finally {
      tmp.cleanup();
    }
  });
});

describe("validateConfig", () => {
  test("accepts the defaults", () => {
    const result = validateConfig(DEFAULT_CONFIG);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  test("rejects non-object input", () => {
    const result = validateConfig(null);
    assert.equal(result.valid, false);
    assert.ok(result.errors.length > 0);
  });

  test("rejects invalid thresholds, enums, booleans and numeric fields", () => {
    const result = validateConfig({
      ...DEFAULT_CONFIG,
      warnPercent: 85,
      handoffPercent: 80,
      hardStopPercent: 90,
      hardStopBehavior: "explode",
      compactStrategy: "sometimes",
      enabled: "yes",
      cooldownSteps: -1,
      defaultContextLimit: 0,
      modelContextLimits: { "bad-*": "huge" },
      cliAutoCompact: {
        ...DEFAULT_CONFIG.cliAutoCompact,
        resumeMode: "yolo",
        delayMs: -5,
      },
    });
    assert.equal(result.valid, false);
    const text = result.errors.join(" | ");
    assert.match(text, /warnPercent/);
    assert.match(text, /hardStopBehavior/);
    assert.match(text, /compactStrategy/);
    assert.match(text, /enabled/);
    assert.match(text, /cooldownSteps/);
    assert.match(text, /defaultContextLimit/);
    assert.match(text, /modelContextLimits/);
    assert.match(text, /resumeMode/);
    assert.match(text, /delayMs/);
  });

  test("validates rollingHandoff and bloatAlertTokens strictly", () => {
    const invalidBoolean = validateConfig({
      ...DEFAULT_CONFIG,
      rollingHandoff: "yes",
    });
    assert.equal(invalidBoolean.valid, false);
    assert.match(invalidBoolean.errors.join(" | "), /rollingHandoff.*boolean/);

    const fractional = validateConfig({
      ...DEFAULT_CONFIG,
      bloatAlertTokens: 1.5,
    });
    assert.equal(fractional.valid, false);
    assert.match(fractional.errors.join(" | "), /bloatAlertTokens.*integer/);

    const negative = validateConfig({
      ...DEFAULT_CONFIG,
      bloatAlertTokens: -1,
    });
    assert.equal(negative.valid, false);
    assert.match(negative.errors.join(" | "), /bloatAlertTokens.*0 or greater/);

    const disabled = validateConfig({
      ...DEFAULT_CONFIG,
      bloatAlertTokens: 0,
    });
    assert.deepEqual(disabled, { valid: true, errors: [] });
  });

  test("validates autoContinue fields strictly", () => {
    const cases = [
      [{ ...DEFAULT_CONFIG, autoContinue: [] }, /autoContinue must be an object/],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: {
            ...DEFAULT_CONFIG.autoContinue,
            instantResumeAfterCompact: "true",
          },
        },
        /autoContinue\.instantResumeAfterCompact.*boolean/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, afkSuccessor: 1 },
        },
        /autoContinue\.afkSuccessor.*boolean/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, untilDone: null },
        },
        /autoContinue\.untilDone.*boolean/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, maxSuccessorChain: 0 },
        },
        /autoContinue\.maxSuccessorChain must be between 1 and 10/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, maxSuccessorChain: 11 },
        },
        /autoContinue\.maxSuccessorChain must be between 1 and 10/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, maxSuccessorChain: 2.5 },
        },
        /autoContinue\.maxSuccessorChain.*integer/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, maxAutoContinues: 0 },
        },
        /autoContinue\.maxAutoContinues must be between 1 and 20/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, maxAutoContinues: 21 },
        },
        /autoContinue\.maxAutoContinues must be between 1 and 20/,
      ],
      [
        {
          ...DEFAULT_CONFIG,
          autoContinue: { ...DEFAULT_CONFIG.autoContinue, maxAutoContinues: "5" },
        },
        /autoContinue\.maxAutoContinues.*integer/,
      ],
    ];

    for (const [config, expected] of cases) {
      const result = validateConfig(config);
      assert.equal(result.valid, false);
      assert.match(result.errors.join(" | "), expected);
    }
  });
});

describe("setConfigValue", () => {
  test("setting handoffPercent 75 keeps a valid triplet and writes atomically", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "handoffPercent",
        rawValue: "75",
      });

      assert.equal(result.writtenPath, tmp.globalPath);
      assert.deepEqual(result.adjusted, []);
      assert.equal(result.config.warnPercent, 70);
      assert.equal(result.config.handoffPercent, 75);
      assert.equal(result.config.hardStopPercent, 90);
      assert.ok(result.config.warnPercent < result.config.handoffPercent);
      assert.ok(result.config.handoffPercent < result.config.hardStopPercent);

      const persisted = readJson(tmp.globalPath);
      assert.equal(persisted.handoffPercent, 75);
      assert.deepEqual(listTemps(tmp.dataDir), []);

      const reloaded = loadConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd });
      assert.equal(reloaded.config.handoffPercent, 75);
      assert.equal(reloaded.sources.global, true);
    } finally {
      tmp.cleanup();
    }
  });

  test("setting handoffPercent 65 adjusts warnPercent down to 55 and reports it", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "handoffPercent",
        rawValue: 65,
      });

      assert.equal(result.config.warnPercent, 55);
      assert.equal(result.config.handoffPercent, 65);
      assert.equal(result.config.hardStopPercent, 90);
      assert.equal(result.adjusted.length, 1);
      assert.match(result.adjusted[0], /warnPercent/);
      assert.match(result.adjusted[0], /70/);
      assert.match(result.adjusted[0], /55/);

      const persisted = readJson(tmp.globalPath);
      assert.equal(persisted.warnPercent, 55);
      assert.equal(persisted.handoffPercent, 65);
    } finally {
      tmp.cleanup();
    }
  });

  test("setting handoffPercent 95 adjusts hardStopPercent up to 98", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "handoffPercent",
        rawValue: "95",
      });
      assert.equal(result.config.hardStopPercent, 98);
      assert.equal(result.adjusted.length, 1);
      assert.match(result.adjusted[0], /hardStopPercent/);
    } finally {
      tmp.cleanup();
    }
  });

  test("supports nested dot-paths and preserves sibling defaults", () => {
    const tmp = makeTempWorkspace();
    try {
      const delay = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "cliAutoCompact.delayMs",
        rawValue: "2500",
      });
      assert.equal(delay.config.cliAutoCompact.delayMs, 2500);
      assert.equal(
        delay.config.cliAutoCompact.compactTimeoutSec,
        DEFAULT_CONFIG.cliAutoCompact.compactTimeoutSec,
      );

      const pattern = "gemini-3.8-flash-*";
      const modelLimit = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: `modelContextLimits.${pattern}`,
        rawValue: "512000",
      });
      assert.equal(modelLimit.config.modelContextLimits[pattern], 512000);
      assert.equal(
        modelLimit.config.modelContextLimits["gemini-4-neon-*"],
        DEFAULT_CONFIG.modelContextLimits["gemini-4-neon-*"],
      );

      const persisted = readJson(tmp.globalPath);
      assert.equal(persisted.cliAutoCompact.delayMs, 2500);
      assert.equal(persisted.modelContextLimits[pattern], 512000);
    } finally {
      tmp.cleanup();
    }
  });

  test("sets v2 top-level keys and autoContinue dot-paths", () => {
    const tmp = makeTempWorkspace();
    try {
      const base = { dataDir: tmp.dataDir, cwd: tmp.cwd };

      const rolling = setConfigValue({
        ...base,
        key: "rollingHandoff",
        rawValue: "false",
      });
      assert.equal(rolling.config.rollingHandoff, false);

      const bloat = setConfigValue({
        ...base,
        key: "bloatAlertTokens",
        rawValue: "0",
      });
      assert.equal(bloat.config.bloatAlertTokens, 0);

      const instant = setConfigValue({
        ...base,
        key: "autoContinue.instantResumeAfterCompact",
        rawValue: "false",
      });
      assert.equal(instant.config.autoContinue.instantResumeAfterCompact, false);
      assert.equal(
        instant.config.autoContinue.maxSuccessorChain,
        DEFAULT_CONFIG.autoContinue.maxSuccessorChain,
      );

      const afk = setConfigValue({
        ...base,
        key: "autoContinue.afkSuccessor",
        rawValue: "true",
      });
      assert.equal(afk.config.autoContinue.afkSuccessor, true);

      const chain = setConfigValue({
        ...base,
        key: "autoContinue.maxSuccessorChain",
        rawValue: "10",
      });
      assert.equal(chain.config.autoContinue.maxSuccessorChain, 10);

      const continues = setConfigValue({
        ...base,
        key: "autoContinue.maxAutoContinues",
        rawValue: "20",
      });
      assert.equal(continues.config.autoContinue.maxAutoContinues, 20);
      assert.equal(
        continues.config.autoContinue.untilDone,
        DEFAULT_CONFIG.autoContinue.untilDone,
      );

      const persisted = readJson(tmp.globalPath);
      assert.equal(persisted.rollingHandoff, false);
      assert.equal(persisted.bloatAlertTokens, 0);
      assert.equal(persisted.autoContinue.instantResumeAfterCompact, false);
      assert.equal(persisted.autoContinue.afkSuccessor, true);
      assert.equal(persisted.autoContinue.maxSuccessorChain, 10);
      assert.equal(persisted.autoContinue.maxAutoContinues, 20);
    } finally {
      tmp.cleanup();
    }
  });

  test("rejects invalid v2 values and unknown autoContinue fields without writing", () => {
    const tmp = makeTempWorkspace();
    try {
      const base = { dataDir: tmp.dataDir, cwd: tmp.cwd };
      const invalid = [
        [{ key: "rollingHandoff", rawValue: "maybe" }, /rollingHandoff.*boolean/i],
        [{ key: "bloatAlertTokens", rawValue: "-1" }, /bloatAlertTokens/],
        [{ key: "bloatAlertTokens", rawValue: "1.5" }, /bloatAlertTokens.*integer/i],
        [
          { key: "autoContinue.instantResumeAfterCompact", rawValue: "sure" },
          /autoContinue\.instantResumeAfterCompact.*boolean/i,
        ],
        [
          { key: "autoContinue.maxSuccessorChain", rawValue: "0" },
          /autoContinue\.maxSuccessorChain/,
        ],
        [
          { key: "autoContinue.maxSuccessorChain", rawValue: "11" },
          /autoContinue\.maxSuccessorChain/,
        ],
        [
          { key: "autoContinue.maxAutoContinues", rawValue: "21" },
          /autoContinue\.maxAutoContinues/,
        ],
        [
          { key: "autoContinue.maxAutoContinues", rawValue: "2.5" },
          /autoContinue\.maxAutoContinues.*integer/i,
        ],
        [
          { key: "autoContinue.notARealField", rawValue: "1" },
          /autoContinue.*notARealField/,
        ],
        [{ key: "autoContinue", rawValue: "{}" }, /nested path/i],
      ];

      for (const [args, expected] of invalid) {
        assert.throws(() => setConfigValue({ ...base, ...args }), expected);
      }
      assert.equal(fs.existsSync(tmp.globalPath), false);
    } finally {
      tmp.cleanup();
    }
  });

  test("coerces booleans and validates their input", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "showStatusBanner",
        rawValue: "false",
      });
      assert.equal(result.config.showStatusBanner, false);
      assert.equal(readJson(tmp.globalPath).showStatusBanner, false);

      assert.throws(
        () =>
          setConfigValue({
            dataDir: tmp.dataDir,
            cwd: tmp.cwd,
            key: "showStatusBanner",
            rawValue: "maybe",
          }),
        /showStatusBanner.*boolean/i,
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("workspace writes only to <cwd>/.agents/auto-handoff.json", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        workspace: true,
        key: "handoffPercent",
        rawValue: "75",
      });

      assert.equal(result.writtenPath, tmp.workspacePath);
      assert.equal(fs.existsSync(tmp.globalPath), false);
      const persisted = readJson(tmp.workspacePath);
      assert.equal(persisted.handoffPercent, 75);

      const merged = loadConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd });
      assert.equal(merged.sources.workspace, true);
      assert.equal(merged.config.handoffPercent, 75);
    } finally {
      tmp.cleanup();
    }
  });

  test("workspace writes require cwd", () => {
    const tmp = makeTempWorkspace();
    try {
      assert.throws(
        () =>
          setConfigValue({
            dataDir: tmp.dataDir,
            workspace: true,
            key: "handoffPercent",
            rawValue: "75",
          }),
        /cwd/i,
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("throws descriptive errors for invalid ranges, enums and keys", () => {
    const tmp = makeTempWorkspace();
    try {
      const base = { dataDir: tmp.dataDir, cwd: tmp.cwd };
      assert.throws(
        () => setConfigValue({ ...base, key: "handoffPercent", rawValue: "105" }),
        /handoffPercent/,
      );
      assert.throws(
        () => setConfigValue({ ...base, key: "handoffPercent", rawValue: "abc" }),
        /handoffPercent/,
      );
      assert.throws(
        () =>
          setConfigValue({
            ...base,
            key: "hardStopBehavior",
            rawValue: "invalid",
          }),
        /hardStopBehavior/,
      );
      assert.throws(
        () =>
          setConfigValue({
            ...base,
            key: "compactStrategy",
            rawValue: "invalid",
          }),
        /compactStrategy/,
      );
      assert.throws(
        () =>
          setConfigValue({
            ...base,
            key: "warnPercent",
            rawValue: "85",
          }),
        /warnPercent/,
      );
      assert.throws(
        () =>
          setConfigValue({
            ...base,
            key: "notARealKey",
            rawValue: "1",
          }),
        /notARealKey/,
      );
      assert.throws(
        () =>
          setConfigValue({
            ...base,
            key: "cliAutoCompact.notARealField",
            rawValue: "1",
          }),
        /cliAutoCompact/,
      );
      assert.equal(fs.existsSync(tmp.globalPath), false);
    } finally {
      tmp.cleanup();
    }
  });

  test("accepts K/M context limit values", () => {
    const tmp = makeTempWorkspace();
    try {
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "modelContextLimits.gemini-4-neon-*",
        rawValue: "512K",
      });
      assert.equal(result.config.modelContextLimits["gemini-4-neon-*"], 524288);
    } finally {
      tmp.cleanup();
    }
  });

  test("repairs a malformed target file instead of throwing", () => {
    const tmp = makeTempWorkspace();
    try {
      fs.writeFileSync(tmp.globalPath, "{ nope", "utf8");
      const result = setConfigValue({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        key: "showStatusBanner",
        rawValue: "false",
      });
      assert.equal(result.config.showStatusBanner, false);
      assert.deepEqual(readJson(tmp.globalPath), { showStatusBanner: false });
    } finally {
      tmp.cleanup();
    }
  });
});

describe("resetConfig", () => {
  test("removes global config and leaves workspace config intact", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.globalPath, { handoffPercent: 75 });
      writeJson(tmp.workspacePath, { handoffPercent: 76 });

      const result = resetConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd });
      assert.equal(result.writtenPath, tmp.globalPath);
      assert.equal(fs.existsSync(tmp.globalPath), false);
      assert.equal(fs.existsSync(tmp.workspacePath), true);

      const loaded = loadConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd });
      assert.equal(loaded.config.handoffPercent, 76);
      assert.deepEqual(loaded.sources, { global: false, workspace: true });
    } finally {
      tmp.cleanup();
    }
  });

  test("removes workspace config when requested and is idempotent", () => {
    const tmp = makeTempWorkspace();
    try {
      writeJson(tmp.workspacePath, { handoffPercent: 76 });
      const result = resetConfig({
        dataDir: tmp.dataDir,
        cwd: tmp.cwd,
        workspace: true,
      });
      assert.equal(result.writtenPath, tmp.workspacePath);
      assert.equal(fs.existsSync(tmp.workspacePath), false);

      assert.doesNotThrow(() => resetConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd }));
      assert.doesNotThrow(() =>
        resetConfig({ dataDir: tmp.dataDir, cwd: tmp.cwd, workspace: true }),
      );
    } finally {
      tmp.cleanup();
    }
  });
});

describe("matchModelPattern", () => {
  test("prefers an exact match over wildcards", () => {
    assert.equal(
      matchModelPattern("gemini-4-neon", {
        "gemini-4-neon": 111000,
        "gemini-4-neon-*": 222000,
        "gemini-*": 333000,
      }),
      111000,
    );
  });

  test("chooses the most-specific wildcard by literal character count", () => {
    assert.equal(
      matchModelPattern("gemini-4-neon-latest", {
        "gemini-*": 100000,
        "gemini-4-*": 200000,
        "gemini-4-neon-*": 300000,
      }),
      300000,
    );
    assert.equal(
      matchModelPattern("gemini-4-carbon-latest", {
        "gemini-*": 100000,
        "gemini-4-*": 200000,
        "gemini-4-neon-*": 300000,
      }),
      200000,
    );
  });

  test("returns null when nothing matches and ignores invalid values", () => {
    assert.equal(matchModelPattern("unknown-model", { "gemini-*": 100000 }), null);
    assert.equal(matchModelPattern("gemini-4-neon", { "gemini-4-neon": 0 }), null);
    assert.equal(
      matchModelPattern("gemini-4-neon", { "gemini-4-neon": Number.NaN }),
      null,
    );
    assert.equal(matchModelPattern("", { "*": 1000 }), null);
  });

  test("matching is case-insensitive", () => {
    assert.equal(
      matchModelPattern("Gemini-4-Neon-Latest", {
        "gemini-4-neon-*": 256000,
      }),
      256000,
    );
  });
});

describe("usage-monitor settings reader", () => {
  test("parses K/M values and model: keys into wildcard patterns", () => {
    const tmp = makeTempWorkspace();
    try {
      const settingsPath = path.join(tmp.root, "usage-monitor", "settings.json");
      writeJson(settingsPath, {
        modelContextWindows: {
          "model:gemini-4-neon": "512K",
          "gemini-4-carbon-1": "300000",
          "gpt-oss-120b-*": "1M",
          "broken": "lots",
        },
      });

      const limits = readUsageMonitorLimits([settingsPath]);
      assert.equal(limits["gemini-4-neon"], 524288);
      assert.equal(limits["gemini-4-neon-*"], 524288);
      assert.equal(limits["gemini-4-carbon-1"], 300000);
      assert.equal(limits["gpt-oss-120b-*"], 1048576);
      assert.equal(limits.broken, undefined);
    } finally {
      tmp.cleanup();
    }
  });

  test("supports array entries and object entries", () => {
    const tmp = makeTempWorkspace();
    try {
      const settingsPath = path.join(tmp.root, "settings.json");
      writeJson(settingsPath, {
        modelContextWindows: [
          { model: "array-model", contextWindow: "128K" },
          { id: "object-model", limit: { tokens: 64000 } },
        ],
      });
      const limits = readUsageMonitorLimits(settingsPath);
      assert.equal(limits["array-model"], 131072);
      assert.equal(limits["object-model"], 64000);
    } finally {
      tmp.cleanup();
    }
  });

  test("returns an empty object for missing or malformed settings", () => {
    const tmp = makeTempWorkspace();
    try {
      const missing = path.join(tmp.root, "missing.json");
      assert.deepEqual(readUsageMonitorLimits([missing]), {});

      const malformed = path.join(tmp.root, "malformed.json");
      fs.writeFileSync(malformed, "{ bad", "utf8");
      assert.deepEqual(readUsageMonitorLimits([malformed]), {});
    } finally {
      tmp.cleanup();
    }
  });
});

describe("resolveModelContextLimit", () => {
  const config = {
    ...DEFAULT_CONFIG,
    readUsageMonitorLimits: true,
    defaultContextLimit: 123456,
    modelContextLimits: {
      "gemini-*": 100000,
      "gemini-4-*": 200000,
      "gemini-4-neon-*": 256000,
      "gemini-4-neon-exact": 257000,
    },
  };
  const workspaceOverrides = { "gemini-4-neon-*": 400000 };
  const globalOverrides = { "gemini-4-neon-*": 350000 };
  const usageMonitorLimits = { "gemini-4-neon-*": 300000 };

  test("honors workspace > global > usage-monitor > built-in > default", () => {
    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", config, {
        workspaceOverrides,
        globalOverrides,
        usageMonitorLimits,
      }),
      { limit: 400000, source: "workspace" },
    );

    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", config, {
        globalOverrides,
        usageMonitorLimits,
      }),
      { limit: 350000, source: "global" },
    );

    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", config, {
        usageMonitorLimits,
      }),
      { limit: 300000, source: "usage-monitor" },
    );

    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", config, {
        usageMonitorLimits: {},
      }),
      { limit: 256000, source: "builtin" },
    );

    assert.deepEqual(
      resolveModelContextLimit("gemini-4-carbon-latest", config, {
        usageMonitorLimits: {},
      }),
      { limit: 200000, source: "builtin" },
    );

    assert.deepEqual(
      resolveModelContextLimit("unmatched-model", config, {
        usageMonitorLimits: {},
      }),
      { limit: 123456, source: "default" },
    );
  });

  test("exact built-in match beats wildcard matches", () => {
    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-exact", config, {
        usageMonitorLimits: {},
      }),
      { limit: 257000, source: "builtin" },
    );
  });

  test("skips usage-monitor limits when readUsageMonitorLimits is false", () => {
    const disabled = { ...config, readUsageMonitorLimits: false };
    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", disabled, {
        usageMonitorLimits,
      }),
      { limit: 256000, source: "builtin" },
    );
  });

  test("reads custom usage-monitor settings paths", () => {
    const tmp = makeTempWorkspace();
    try {
      const settingsPath = path.join(tmp.root, "settings.json");
      writeJson(settingsPath, {
        modelContextWindows: {
          "model:gemini-4-neon": "512K",
          "gemini-4-carbon-1": "300000",
        },
      });

      assert.deepEqual(
        resolveModelContextLimit("gemini-4-neon-latest", config, {
          usageMonitorPaths: [settingsPath],
        }),
        { limit: 524288, source: "usage-monitor" },
      );

      assert.deepEqual(
        resolveModelContextLimit("gemini-4-carbon-1", config, {
          usageMonitorPaths: [settingsPath],
        }),
        { limit: 300000, source: "usage-monitor" },
      );
    } finally {
      tmp.cleanup();
    }
  });

  test("falls back safely for missing models and missing config", () => {
    assert.deepEqual(
      resolveModelContextLimit("", config, { usageMonitorLimits: {} }),
      { limit: 123456, source: "default" },
    );
    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", undefined, {
        usageMonitorLimits: {},
      }),
      { limit: 512000, source: "builtin" },
    );
    assert.deepEqual(
      resolveModelContextLimit("totally-unmatched-model", undefined, {
        usageMonitorLimits: {},
      }),
      { limit: 256000, source: "default" },
    );
  });

  test("workspaceOverrides may be a config-shaped object", () => {
    assert.deepEqual(
      resolveModelContextLimit("gemini-4-neon-latest", config, {
        workspaceOverrides: { modelContextLimits: { "gemini-4-neon-*": 450000 } },
        usageMonitorLimits: {},
      }),
      { limit: 450000, source: "workspace" },
    );
  });

  test("tolerates a null opts argument", () => {
    assert.deepEqual(
      resolveModelContextLimit(
        "unmatched-model",
        { ...config, readUsageMonitorLimits: false },
        null,
      ),
      { limit: 123456, source: "default" },
    );
  });
});
