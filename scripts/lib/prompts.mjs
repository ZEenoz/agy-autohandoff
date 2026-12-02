/**
 * Auto Handoff prompts: Antigravity injectSteps envelopes for warnings,
 * handoff requests, immediate yield, hard stops, rehydration, and worker
 * failures.
 *
 * Pure Node.js >=18 ESM. No external dependencies.
 */

const MAX_HANDOFF_SECTION_LINES = 150;
const MAX_ROLLING_HANDOFF_LINES = 100;

function toNumber(value, fallback = 0) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function formatTokens(value) {
  const number = Math.round(toNumber(value, 0));
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatPercent(value) {
  const number = toNumber(value, 0);
  return Number.isInteger(number) ? String(number) : number.toFixed(1);
}

function oneLine(value, fallback = "") {
  const text = typeof value === "string" && value.trim().length > 0 ? value : fallback;
  return text.replace(/\s+/g, " ").trim().slice(0, 600);
}

function ownershipToken(value) {
  const token = String(value ?? "")
    .replace(/\s+/g, "_")
    .replace(/--/g, "_");
  return token.length > 0 ? token : "unknown";
}

function ownershipHeader(conversationId, cycle, chainDepth) {
  const safeCycle = Number.isInteger(Number(cycle)) && Number(cycle) >= 0 ? Number(cycle) : 0;
  const depth = Number(chainDepth);
  const depthSuffix =
    Number.isInteger(depth) && depth >= 0 ? ` chainDepth=${depth}` : "";
  return `<!-- auto-handoff: conversationId=${ownershipToken(conversationId)} cycle=${safeCycle}${depthSuffix} -->`;
}

function systemStep(systemMessage, userMarkdown) {
  return {
    systemMessage: {
      systemMessage,
      metadata: { user_markdown: userMarkdown },
    },
  };
}

function statusMarkdown(showStatusBanner, markdown) {
  return showStatusBanner === false ? "" : markdown;
}

/**
 * Lightweight warning at warnPercent: one-line model note + optional UI status.
 */
export function buildWarnStep({
  percent = 0,
  usedTokens = 0,
  limitTokens = 0,
  handoffPercent = 0,
  showStatusBanner = true,
} = {}) {
  const pct = formatPercent(percent);
  const used = formatTokens(usedTokens);
  const limit = formatTokens(limitTokens);
  const threshold = formatPercent(handoffPercent);

  return systemStep(
    `Context usage is ${pct}% (${used} / ${limit} tokens). Auto-handoff will request HANDOFF.md at ${threshold}%. Continue the current work normally.`,
    statusMarkdown(
      showStatusBanner,
      `ℹ️ Context ${pct}% (${used}/${limit}) — auto-handoff armed at ${threshold}%`,
    ),
  );
}

/**
 * Request a HANDOFF.md at handoffPercent. The agent must write the file with
 * the exact ownership header, then yield the turn immediately.
 */
export function buildHandoffRequestStep({
  percent = 0,
  usedTokens = 0,
  limitTokens = 0,
  handoffPath = "",
  conversationId = "",
  cycle = 0,
  showStatusBanner = true,
} = {}) {
  const pct = formatPercent(percent);
  const used = formatTokens(usedTokens);
  const limit = formatTokens(limitTokens);
  const target = handoffPath || "(configured handoff path unavailable)";
  const header = ownershipHeader(conversationId, cycle);

  const systemMessage = [
    "<AUTO-HANDOFF-REQUIRED>",
    `Context usage is ${pct}% (${used} / ${limit} tokens) — the configured handoff threshold was reached.`,
    "",
    "Write the handoff file NOW at exactly this path:",
    target,
    "",
    "The FIRST line of HANDOFF.md MUST be exactly this ownership header, with these values:",
    header,
    "",
    `Keep the whole file at or below ${MAX_HANDOFF_SECTION_LINES} lines, using these sections in order:`,
    "# Handoff — <short task title>",
    "## Goal",
    "## Completed",
    "## Modified Files & Key Lines",
    "## Decisions & Constraints",
    "## Exact Next Step",
    "## Verification Commands",
    "",
    "Requirements:",
    "- Be concrete: file paths, line numbers, commands, and decisions the next turn needs.",
    "- `Exact Next Step` must be one actionable instruction for the post-compact session.",
    '- If something is unknown, write "(unknown)" instead of guessing.',
    "- Do NOT start new work and do NOT run unrelated tools.",
    "- IMMEDIATELY after writing HANDOFF.md, end this turn with one short confirmation line.",
    "  Do not continue implementing before compaction.",
    "</AUTO-HANDOFF-REQUIRED>",
  ].join("\n");

  return systemStep(
    systemMessage,
    statusMarkdown(
      showStatusBanner,
      `⚠️ **Auto-Handoff**: Context ${pct}% — write \`HANDOFF.md\` now, then yield.\n\n📝 \`${target}\``,
    ),
  );
}

/**
 * After HANDOFF.md is written: make the agent yield, and show the surface-
 * appropriate compact instruction.
 */
export function buildYieldAfterHandoffStep({
  percent = 0,
  strategy = "assisted",
  handoffPath = "",
  showStatusBanner = true,
} = {}) {
  const pct = formatPercent(percent);
  const target = handoffPath || "(configured handoff path unavailable)";
  const isCli = strategy === "auto-cli";
  const isOff = strategy === "off";

  let systemMessage =
    `<AUTO-HANDOFF-SAVED>HANDOFF.md is saved at ${target}. ` +
    "Stop working now and yield immediately with a one-line confirmation. " +
    "Do not start new work before the session is compacted.";

  let banner;
  if (isCli) {
    banner = `✅ **Auto-Handoff**: Saved \`HANDOFF.md\` (${pct}%). Auto-compacting this session when the turn yields...`;
  } else if (isOff) {
    systemMessage +=
      " Automatic compaction is disabled; the handoff will be restored after the user compacts.";
    banner = `✅ **Auto-Handoff**: Saved \`HANDOFF.md\` (${pct}%). Auto-compact is off — run \`/compact\` when ready.`;
  } else {
    systemMessage +=
      " The user will run /compact; if compaction has not happened yet, ask them to run /compact.";
    banner = `✅ **Auto-Handoff**: Saved \`HANDOFF.md\` (${pct}%). Run \`/compact\` now — context will auto-restore in this session.`;
  }

  return systemStep(systemMessage, statusMarkdown(showStatusBanner, banner));
}

/**
 * Hard-stop threshold. "block" terminates the turn with an errorMessage;
 * "warn" only injects an urgent prompt and lets the user continue.
 */
export function buildHardStopStep({
  percent = 0,
  usedTokens = 0,
  limitTokens = 0,
  handoffPath = "",
  behavior = "warn",
} = {}) {
  const pct = formatPercent(percent);
  const used = formatTokens(usedTokens);
  const limit = formatTokens(limitTokens);
  const target = handoffPath || "(configured handoff path unavailable)";

  if (behavior === "block") {
    const userMessage =
      `🛑 **Auto-Handoff hard stop** — context is at ${pct}% (${used} / ${limit} tokens), above the hard-stop threshold. ` +
      `HANDOFF.md: ${target}. Run \`/compact\` to continue. ` +
      "To bypass this block deliberately, include `[override]` in your next message.";
    return {
      injectSteps: [{ errorMessage: { userMessage } }],
      terminationBehavior: "terminate",
    };
  }

  const systemMessage = [
    "<AUTO-HANDOFF-HARD-STOP>",
    `Context is at ${pct}% (${used} / ${limit} tokens), above the hard-stop threshold.`,
    `HANDOFF.md: ${target}`,
    "Stop starting new work. If HANDOFF.md is not written yet, write it now with the ownership header, then run /compact immediately.",
    "</AUTO-HANDOFF-HARD-STOP>",
  ].join("\n");

  return {
    injectSteps: [
      systemStep(
        systemMessage,
        `🛑 **Auto-Handoff**: Context at ${pct}% (${used}/${limit}). Run \`/compact\` now to avoid losing context.\n\n📝 \`${target}\``,
      ),
    ],
    terminationBehavior: "",
  };
}

function formatCompactRange(oldTokens, newTokens) {
  const oldNum = Math.round(toNumber(oldTokens, 0));
  const hasNew =
    newTokens !== null &&
    newTokens !== undefined &&
    Number.isFinite(Number(newTokens)) &&
    Number(newTokens) > 0;

  if (hasNew) {
    return `${formatTokens(oldNum)} → ${formatTokens(Number(newTokens))} tokens`;
  }
  if (oldNum > 0) {
    return `from ${formatTokens(oldNum)} tokens`;
  }
  return "context reset";
}

/**
 * Post-compact rehydration: restore HANDOFF.md and distinguish "continue" from
 * a genuinely new user request.
 */
export function buildRehydrateStep({
  oldTokens = 0,
  newTokens = 0,
  handoffPath = "",
  handoffContent = "",
  cycle = 0,
  showStatusBanner = true,
} = {}) {
  const compactSummary = formatCompactRange(oldTokens, newTokens);
  const target = handoffPath || "(configured handoff path unavailable)";
  const content =
    typeof handoffContent === "string" && handoffContent.trim().length > 0
      ? handoffContent
      : "(HANDOFF.md was empty or unavailable after compaction.)";

  const systemMessage = [
    "<AUTO-HANDOFF-REHYDRATE>",
    `The session was compacted (${compactSummary}). Cycle: ${Number(cycle) || 0}.`,
    `Handoff file: ${target}`,
    "",
    "Resume rules:",
    "- If the user ran /compact or asked to continue, resume IMMEDIATELY from `Exact Next Step` in the handoff below. Do not re-ask for context and do not repeat completed work.",
    "- If the user explicitly gave a brand-new unrelated request, prioritize their new request and treat this handoff as reference only.",
    "",
    "--- BEGIN HANDOFF.md ---",
    content,
    "--- END HANDOFF.md ---",
    "</AUTO-HANDOFF-REHYDRATE>",
  ].join("\n");

  return systemStep(
    systemMessage,
    statusMarkdown(
      showStatusBanner,
      `✅ **Auto-Handoff**: Compacted (${compactSummary}). Restored \`HANDOFF.md\` into this session.`,
    ),
  );
}

/**
 * Surface a CLI auto-compact worker failure once so the user can fall back to
 * manual /compact without losing the saved handoff.
 */
export function buildWorkerFailureStep({ error = "", handoffPath = "" } = {}) {
  const detail = oneLine(
    typeof error === "string" ? error : error instanceof Error ? error.message : String(error),
    "unknown error",
  );
  const target = handoffPath || "(configured handoff path unavailable)";

  const systemMessage = [
    "<AUTO-HANDOFF-WORKER-FAILURE>",
    `CLI auto-compact failed: ${detail}`,
    `HANDOFF.md is intact at ${target}.`,
    "Do not start new work automatically. Tell the user to run /compact in this session; the handoff will restore after compaction.",
    "</AUTO-HANDOFF-WORKER-FAILURE>",
  ].join("\n");

  return systemStep(
    systemMessage,
    `⚠️ **Auto-Handoff**: CLI auto-compact failed (${detail}). Run \`/compact\` manually — \`HANDOFF.md\` will restore automatically.`,
  );
}

/* ------------------------------------------------------------------ */
/* v2: rolling handoff, bloat guard, successors, and Stop reasons      */
/* ------------------------------------------------------------------ */

/**
 * Soft rolling handoff at handoffPercent: ask for a short HANDOFF.md without
 * interrupting the subtask mid-sentence. Git/files are appended by the hook.
 */
export function buildRollingHandoffStep({
  percent = 0,
  usedTokens = 0,
  limitTokens = 0,
  handoffPath = "",
  conversationId = "",
  cycle = 0,
  chainDepth = 0,
  showStatusBanner = true,
} = {}) {
  const pct = formatPercent(percent);
  const used = formatTokens(usedTokens);
  const limit = formatTokens(limitTokens);
  const target = handoffPath || "(configured handoff path unavailable)";
  const header = ownershipHeader(conversationId, cycle, chainDepth);

  const systemMessage = [
    "<AUTO-HANDOFF-ROLLING>",
    `Context usage is ${pct}% (${used} / ${limit} tokens). Write a concise handoff now, then finish the current subtask cleanly.`,
    "",
    `Write HANDOFF.md at exactly this path: ${target}`,
    "",
    "The FIRST line of HANDOFF.md MUST be exactly this ownership header, with these values:",
    header,
    "",
    `Keep the whole file at or below ${MAX_ROLLING_HANDOFF_LINES} lines, using these sections in order:`,
    "# Handoff — <short task title>",
    "## Goal",
    "## Decisions & Constraints",
    "## Exact Next Step",
    "",
    "Requirements:",
    "- Do NOT list git status, modified files, or diff stats; the hook appends a verified `## Git & Workspace Snapshot` automatically.",
    "- Be concrete about decisions, file paths, and commands the next turn needs.",
    "- Finish the current subtask cleanly: complete the edit or command already in flight.",
    "- Do NOT interrupt mid-sentence or leave a tool call half-run.",
    "- Do NOT start new work after writing HANDOFF.md.",
    "</AUTO-HANDOFF-ROLLING>",
  ].join("\n");

  return systemStep(
    systemMessage,
    statusMarkdown(
      showStatusBanner,
      `📝 **Auto-Handoff**: Context ${pct}% — writing \`HANDOFF.md\` (≤${MAX_ROLLING_HANDOFF_LINES} lines). Git/files are appended automatically; finish the current subtask cleanly.\n\n📝 \`${target}\``,
    ),
  );
}

/**
 * One-line, once-per-step bloat warning for a single turn that jumped too far.
 */
export function buildBloatWarnStep({
  deltaTokens = 0,
  usedTokens = 0,
  limitTokens = 0,
  showStatusBanner = true,
} = {}) {
  const delta = Math.max(0, Math.round(toNumber(deltaTokens, 0)));
  const used = formatTokens(usedTokens);
  const limit = formatTokens(limitTokens);
  const percent =
    toNumber(limitTokens, 0) > 0
      ? formatPercent((toNumber(usedTokens, 0) / toNumber(limitTokens, 1)) * 100)
      : "0";

  const line =
    `⚠️ Last turn added +${formatTokens(delta)} tokens — prefer ranged reads and concise tool outputs. ` +
    `Context ${percent}% (${used}/${limit}).`;

  return systemStep(line, statusMarkdown(showStatusBanner, line));
}

/**
 * One-time notice after an AFK successor spawn attempt.
 */
export function buildSuccessorNoticeStep({
  status = "error",
  newConversationId = "",
  part = 0,
  error = "",
  handoffPath = "",
} = {}) {
  const target = handoffPath || "(configured handoff path unavailable)";
  const safePart = Number.isInteger(Number(part)) && Number(part) > 0 ? Number(part) : 2;
  const conversationId =
    typeof newConversationId === "string" ? newConversationId.trim() : "";

  if (status === "ok" && conversationId.length > 0) {
    const link = `[Continue in Part ${safePart}](conversation://${conversationId})`;
    return systemStep(
      [
        "<AUTO-HANDOFF-SUCCESSOR>",
        `AFK successor conversation started: Part ${safePart}.`,
        `New conversation: ${conversationId}`,
        `Handoff file: ${target}`,
        "This session can stop; the successor will resume from `Exact Next Step` without re-asking.",
        "</AUTO-HANDOFF-SUCCESSOR>",
      ].join("\n"),
      `✅ **Auto-Handoff**: AFK successor ready — ${link}`,
    );
  }

  const detail = oneLine(
    typeof error === "string" ? error : error instanceof Error ? error.message : String(error),
    "unknown error",
  );
  return systemStep(
    [
      "<AUTO-HANDOFF-SUCCESSOR-ERROR>",
      `AFK successor conversation could not be started: ${detail}`,
      `HANDOFF.md is intact at ${target}.`,
      "Do not start new work automatically. Tell the user to run /compact in this session; the handoff will restore after compaction.",
      "</AUTO-HANDOFF-SUCCESSOR-ERROR>",
    ].join("\n"),
    `⚠️ **Auto-Handoff**: Successor spawn failed (${detail}). Run \`/compact\` manually — \`HANDOFF.md\` will restore automatically.`,
  );
}

/**
 * Plain-string reason for a Stop hook `{ decision: "continue" }` after /compact.
 */
export function buildCompactContinueReason({
  oldTokens = 0,
  newTokens = 0,
  handoffPath = "",
  handoffContent = "",
  cycle = 0,
  pendingSummary = "",
} = {}) {
  const target = handoffPath || "(configured handoff path unavailable)";
  const content =
    typeof handoffContent === "string" && handoffContent.trim().length > 0
      ? handoffContent
      : "";
  const pending =
    typeof pendingSummary === "string" && pendingSummary.trim().length > 0
      ? pendingSummary.trim()
      : "";

  const compactSummary = formatCompactRange(oldTokens, newTokens);
  const lines = [
    "<AUTO-HANDOFF-REHYDRATE>",
    `The session was compacted (${compactSummary}). Cycle: ${Math.max(0, Math.round(toNumber(cycle, 0)))}.`,
    `Handoff file: ${target}`,
    "Resume IMMEDIATELY from `Exact Next Step` without re-asking and without repeating completed work.",
  ];

  if (content.length > 0) {
    lines.push("", "--- BEGIN HANDOFF.md ---", content, "--- END HANDOFF.md ---");
  } else if (pending.length > 0) {
    lines.push("", `Unfinished work: ${pending}`);
  }

  lines.push("</AUTO-HANDOFF-REHYDRATE>");
  return lines.join("\n");
}

/**
 * Plain-string reason for an opt-in `untilDone` Stop hook continuation.
 */
export function buildAutoContinueReason({ summary = "", remaining = 0 } = {}) {
  const detail = oneLine(summary, "unfinished work remains");
  const left = Math.max(0, Math.round(toNumber(remaining, 0)));
  return [
    `AUTO-CONTINUE: Unfinished work remains (${detail}). Continue immediately without asking unless blocked.`,
    `Remaining auto-continues: ${left}.`,
  ].join("\n");
}
