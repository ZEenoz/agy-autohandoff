/**
 * Auto Handoff completion guards: detect model turns that end in a user
 * question/approval prompt, and extract genuinely unfinished work.
 *
 * Pure Node.js >=18 ESM. Deterministic, no external dependencies.
 */

import fs from "node:fs";
import path from "node:path";

import { inspectHandoffFile } from "./state.mjs";

const MAX_GUARD_LINES = 3;
const MAX_SUMMARY_CHARS = 300;
const UNCHECKED_TASK_RE = /^\s*-\s*\[\s\]\s+(.+)$/;

const THAI_CONFIRMATION_PATTERNS = [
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

const ENGLISH_APPROVAL_RE =
  /\b(?:approve|proceed|confirm)\b|which option|would you like|do you want|let me know|should i\b/i;

const NON_PENDING_VALUES = new Set([
  "",
  "none",
  "done",
  "(unknown)",
  "n/a",
  "na",
  "complete",
]);

function listMarkdownFiles(directoryPath) {
  if (typeof directoryPath !== "string" || directoryPath.length === 0) return [];
  try {
    return fs
      .readdirSync(directoryPath, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          /\.md$/i.test(entry.name) &&
          entry.name.toLowerCase() !== "handoff.md",
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function collectUncheckedTasks({
  artifactDirectoryPath,
  maxFileAgeMs = 0,
  nowMs = Date.now(),
}) {
  const tasks = [];
  const fileNames = listMarkdownFiles(artifactDirectoryPath);
  const enforceAge = Number.isFinite(maxFileAgeMs) && maxFileAgeMs > 0;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();

  for (const name of fileNames) {
    const filePath = path.join(artifactDirectoryPath, name);
    let text;
    try {
      if (enforceAge) {
        const stat = fs.statSync(filePath);
        if (now - stat.mtimeMs > maxFileAgeMs) continue;
      }
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
      const match = UNCHECKED_TASK_RE.exec(line);
      if (!match) continue;
      const task = match[1].trim();
      if (task.length > 0) tasks.push(task);
    }
  }

  return tasks;
}

function extractExactNextStep(content) {
  if (typeof content !== "string" || content.length === 0) return "";
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const startIndex = lines.findIndex((line) =>
    /^##\s+Exact Next Step\s*$/i.test(line.trim()),
  );
  if (startIndex === -1) return "";

  const section = [];
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (/^#{1,6}\s+\S/.test(lines[index].trim())) break;
    section.push(lines[index]);
  }
  return section.join("\n");
}

function normalizePendingSummary(raw) {
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

/**
 * True when the model's last three non-empty lines ask the user a question or
 * request approval/confirmation. Normal declarative summaries return false.
 */
export function looksLikeUserQuestionOrApproval(text) {
  if (typeof text !== "string" || text.trim().length === 0) return false;

  const tailLines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-MAX_GUARD_LINES);

  if (tailLines.length === 0) return false;
  const tail = tailLines.join("\n");

  if (/[?؟]/.test(tail)) return true;
  if (THAI_CONFIRMATION_PATTERNS.some((pattern) => tail.includes(pattern))) {
    return true;
  }
  return ENGLISH_APPROVAL_RE.test(tail);
}

/**
 * Detect unfinished work from artifact checklists first, then from a fresh,
 * owned HANDOFF.md `## Exact Next Step` section.
 *
 * @returns {{hasPending: boolean, source: "checklist"|"handoff"|"none",
 *   summary: string}}
 */
export function extractPendingWork({
  artifactDirectoryPath,
  handoffPath,
  conversationId,
  includeHandoff = true,
  maxFileAgeMs = 0,
  nowMs = Date.now(),
} = {}) {
  const tasks = collectUncheckedTasks({
    artifactDirectoryPath,
    maxFileAgeMs,
    nowMs,
  });
  if (tasks.length > 0) {
    return {
      hasPending: true,
      source: "checklist",
      summary: `${tasks.length} unchecked task(s): ${tasks[0]}`,
    };
  }

  if (includeHandoff === false) {
    return { hasPending: false, source: "none", summary: "" };
  }

  const handoff = inspectHandoffFile(handoffPath, {
    conversationId,
    artifactDirectoryPath,
  });
  if (!handoff.exists || !handoff.ownerMatches) {
    return { hasPending: false, source: "none", summary: "" };
  }

  const raw = extractExactNextStep(handoff.content);
  const summary = normalizePendingSummary(raw);
  const comparable = summary.toLowerCase().replace(/[.;]+$/, "");
  if (NON_PENDING_VALUES.has(comparable)) {
    return { hasPending: false, source: "none", summary: "" };
  }

  return {
    hasPending: true,
    source: "handoff",
    summary: summary.slice(0, MAX_SUMMARY_CHARS),
  };
}
