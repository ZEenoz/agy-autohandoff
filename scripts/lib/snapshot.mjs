/**
 * Auto Handoff workspace snapshots: verified git/artifact state for HANDOFF.md
 * enrichment and v2 successor chain-depth parsing.
 *
 * Pure Node.js >=18 ESM. No external dependencies. Every operation fails open.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MAX_GIT_LINES = 25;
const MAX_ARTIFACTS = 10;
const MAX_UNCHECKED_TASKS = 10;
const GIT_TIMEOUT_MS = 1500;
const UNCHECKED_TASK_RE = /^\s*-\s*\[\s\]\s+(.+)$/;
const SNAPSHOT_START = "<!-- auto-handoff:snapshot:start -->";
const SNAPSHOT_END = "<!-- auto-handoff:snapshot:end -->";
const AUTO_HANDOFF_HEADER_RE = /<!--\s*auto-handoff:([\s\S]*?)-->/;

function capLines(value, maxLines) {
  if (typeof value !== "string" || value.length === 0) return "";
  const lines = value.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.slice(0, maxLines).join("\n");
}

function isExcludedArtifact(name) {
  return name.toLowerCase() === "handoff.md";
}

function listMarkdownFiles(directoryPath) {
  if (typeof directoryPath !== "string" || directoryPath.length === 0) return [];
  try {
    return fs
      .readdirSync(directoryPath, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          /\.md$/i.test(entry.name) &&
          !isExcludedArtifact(entry.name),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function scanUncheckedTasks(directoryPath, fileNames) {
  const tasks = [];
  for (const name of fileNames) {
    if (tasks.length >= MAX_UNCHECKED_TASKS) break;
    let text;
    try {
      text = fs.readFileSync(path.join(directoryPath, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
      if (tasks.length >= MAX_UNCHECKED_TASKS) break;
      const match = UNCHECKED_TASK_RE.exec(line);
      if (!match) continue;
      const task = match[1].trim();
      if (task.length > 0) tasks.push(task);
    }
  }
  return tasks;
}

function runGit(execFileSyncFn, cwd, args) {
  try {
    const output = execFileSyncFn("git", args, {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    return capLines(typeof output === "string" ? output : String(output ?? ""), MAX_GIT_LINES);
  } catch {
    return "";
  }
}

/**
 * Collect a bounded, fail-open snapshot of git state and active artifacts.
 *
 * @param {object} options
 * @param {string} [options.cwd]
 * @param {string} [options.artifactDirectoryPath]
 * @param {Function} [options.execFileSyncFn] Injectable git runner for tests.
 * @returns {{capturedAt: string, branch: string, statusShort: string,
 *   diffStat: string, artifacts: string[], uncheckedTasks: string[]}}
 */
export function collectWorkspaceSnapshot({
  cwd,
  artifactDirectoryPath,
  execFileSyncFn = execFileSync,
} = {}) {
  const snapshot = {
    capturedAt: new Date().toISOString(),
    branch: "",
    statusShort: "",
    diffStat: "",
    artifacts: [],
    uncheckedTasks: [],
  };

  try {
    const workingDir = typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
    if (typeof execFileSyncFn === "function") {
      snapshot.branch = runGit(execFileSyncFn, workingDir, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      snapshot.statusShort = runGit(execFileSyncFn, workingDir, ["status", "--short"]);
      snapshot.diffStat = runGit(execFileSyncFn, workingDir, ["diff", "--stat"]);
    }
  } catch {
    // Git collection is best-effort; leave whatever was gathered.
  }

  try {
    const fileNames = listMarkdownFiles(artifactDirectoryPath);
    snapshot.artifacts = fileNames.slice(0, MAX_ARTIFACTS);
    snapshot.uncheckedTasks = scanUncheckedTasks(artifactDirectoryPath, fileNames);
  } catch {
    // Artifact scanning is best-effort.
  }

  return snapshot;
}

function hasSnapshotContent(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false;
  return Boolean(
    snapshot.branch ||
      snapshot.statusShort ||
      snapshot.diffStat ||
      (Array.isArray(snapshot.artifacts) && snapshot.artifacts.length > 0) ||
      (Array.isArray(snapshot.uncheckedTasks) && snapshot.uncheckedTasks.length > 0),
  );
}

function fencedBlock(value) {
  const text = capLines(value, MAX_GIT_LINES);
  return ["````text", text, "````"].join("\n");
}

function renderSnapshotSection(snapshot) {
  const capturedAt =
    typeof snapshot.capturedAt === "string" && snapshot.capturedAt.length > 0
      ? snapshot.capturedAt
      : new Date().toISOString();
  const artifacts = Array.isArray(snapshot.artifacts)
    ? snapshot.artifacts
        .filter((item) => typeof item === "string" && item.trim().length > 0)
        .slice(0, MAX_ARTIFACTS)
    : [];
  const tasks = Array.isArray(snapshot.uncheckedTasks)
    ? snapshot.uncheckedTasks
        .filter((item) => typeof item === "string" && item.trim().length > 0)
        .slice(0, MAX_UNCHECKED_TASKS)
    : [];

  const lines = [
    SNAPSHOT_START,
    "## Git & Workspace Snapshot",
    "",
    `Captured: ${capturedAt}`,
    "",
    `Branch: \`${snapshot.branch || "(unavailable)"}\``,
    "",
    "Modified files (git status --short):",
    fencedBlock(snapshot.statusShort || "(clean or unavailable)"),
    "",
    "Diff stat (git diff --stat):",
    fencedBlock(snapshot.diffStat || "(no diff or unavailable)"),
    "",
    "Active artifacts:",
    ...(artifacts.length > 0 ? artifacts.map((name) => `- ${name}`) : ["- (none)"]),
    "",
    "Unchecked tasks:",
    ...(tasks.length > 0 ? tasks.map((task) => `- [ ] ${task}`) : ["- (none)"]),
    SNAPSHOT_END,
  ];

  return lines.join("\n");
}

function writeUtf8Atomic(targetPath, content) {
  const directory = path.dirname(targetPath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(targetPath)}.snapshot-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`,
  );
  try {
    fs.writeFileSync(tempPath, content, "utf8");
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

/**
 * Idempotently replace (or append) the bounded snapshot section in HANDOFF.md.
 *
 * @returns {boolean} true when the file was updated, false for a missing file,
 *   empty snapshot, or any IO failure.
 */
export function appendSnapshotToHandoff(handoffPath, snapshot) {
  if (typeof handoffPath !== "string" || handoffPath.length === 0) return false;
  if (!hasSnapshotContent(snapshot)) return false;

  let existing;
  try {
    existing = fs.readFileSync(handoffPath, "utf8");
  } catch {
    return false;
  }

  try {
    const section = renderSnapshotSection(snapshot);
    const startIndex = existing.indexOf(SNAPSHOT_START);
    const endIndex = existing.indexOf(SNAPSHOT_END);

    let next;
    if (startIndex !== -1 && endIndex > startIndex) {
      next =
        existing.slice(0, startIndex) +
        section +
        existing.slice(endIndex + SNAPSHOT_END.length);
    } else if (startIndex !== -1) {
      next = `${existing.slice(0, startIndex)}${section}`;
    } else {
      const trimmed = existing.replace(/\s+$/, "");
      next = trimmed.length > 0 ? `${trimmed}\n\n${section}` : section;
    }

    writeUtf8Atomic(handoffPath, next.endsWith("\n") ? next : `${next}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse the optional chainDepth=<n> field from the auto-handoff ownership
 * header. Defaults to 0 when absent or malformed.
 */
export function parseChainDepth(handoffContent) {
  if (typeof handoffContent !== "string" || handoffContent.length === 0) return 0;
  const header = AUTO_HANDOFF_HEADER_RE.exec(handoffContent);
  if (!header) return 0;
  const match = /\bchainDepth=(\d+)\b/.exec(header[1]);
  if (!match) return 0;
  const depth = Number.parseInt(match[1], 10);
  return Number.isInteger(depth) && depth >= 0 ? depth : 0;
}
