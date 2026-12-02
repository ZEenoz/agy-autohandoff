/**
 * Auto Handoff AFK successor spawner: talks to the documented Antigravity
 * ConversationService Connect HTTP+JSON API to start a fresh, linked session.
 *
 * Pure Node.js >=18 ESM. No external dependencies. This module never throws.
 */

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_ERROR_CHARS = 300;
const PART_SUFFIX_RE = /\s*\[Part \d+\]\s*$/i;

function toErrorResult(message) {
  const detail =
    typeof message === "string" && message.trim().length > 0
      ? message.trim().slice(0, MAX_ERROR_CHARS)
      : "unknown error";
  return { status: "error", error: detail };
}

function buildServiceUrl(lsAddress, method) {
  const host = String(lsAddress ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  return `http://${host}/product.v1.ConversationService/${method}`;
}

function unwrapConversation(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (body.conversation && typeof body.conversation === "object") {
    return body.conversation;
  }
  return body;
}

function readText(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function describeFailure(result) {
  const body = result.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const candidate =
      readText(body.message) ||
      readText(body.code) ||
      readText(body.error && body.error.message) ||
      readText(typeof body.error === "string" ? body.error : "");
    if (candidate) return candidate;
  }
  return readText(result.text) || `HTTP ${result.status}`;
}

async function callService({ fetchFn, url, csrfToken, payload, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    let text = "";
    try {
      text = typeof response.text === "function" ? await response.text() : "";
    } catch {
      text = "";
    }

    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }

    return { ok: response.ok === true, status: response.status, body, text };
  } finally {
    clearTimeout(timer);
  }
}

function extractNewConversationId(body) {
  if (!body || typeof body !== "object") return "";
  const candidates = [
    body.conversationId,
    body.id,
    body.conversation && body.conversation.conversationId,
    body.conversation && body.conversation.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "";
}

/**
 * Spawn an AFK successor conversation seeded with the handoff.
 *
 * @returns {Promise<{status: "ok", newConversationId: string, part: number,
 *   chainDepth: number, title: string} | {status: "error", error: string}>}
 */
export async function spawnSuccessorConversation({
  conversationId,
  model,
  handoffPath,
  handoffContent,
  chainDepth = 0,
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  try {
    if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
      return toErrorResult("conversationId is required");
    }
    if (typeof fetchFn !== "function") {
      return toErrorResult("fetch is unavailable");
    }

    const resolvedEnv = env && typeof env === "object" ? env : {};
    const lsAddress = readText(resolvedEnv.ANTIGRAVITY_LS_ADDRESS);
    const csrfToken = readText(resolvedEnv.ANTIGRAVITY_CSRF_TOKEN);
    if (!lsAddress) return toErrorResult("ANTIGRAVITY_LS_ADDRESS is not set");
    if (!csrfToken) return toErrorResult("ANTIGRAVITY_CSRF_TOKEN is not set");

    const requestTimeout =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : DEFAULT_TIMEOUT_MS;

    const call = (method, payload) =>
      callService({
        fetchFn,
        url: buildServiceUrl(lsAddress, method),
        csrfToken,
        payload,
        timeoutMs: requestTimeout,
      });

    // 1. Read the original conversation metadata.
    const getResult = await call("GetConversation", { conversationId });
    if (!getResult.ok) {
      return toErrorResult(`GetConversation failed: ${describeFailure(getResult)}`);
    }

    const conversation = unwrapConversation(getResult.body);
    if (!conversation) {
      return toErrorResult("GetConversation returned no conversation");
    }

    const metadata =
      conversation.metadata && typeof conversation.metadata === "object"
        ? conversation.metadata
        : {};
    const annotations =
      conversation.annotations && typeof conversation.annotations === "object"
        ? conversation.annotations
        : {};
    const state =
      conversation.state && typeof conversation.state === "object"
        ? conversation.state
        : {};

    const projectId =
      readText(metadata.projectId) ||
      readText(conversation.projectId) ||
      readText(resolvedEnv.ANTIGRAVITY_PROJECT_ID);

    const rawTitle =
      readText(annotations.title) || readText(state.summary) || "Auto Handoff";
    const baseTitle = rawTitle.replace(PART_SUFFIX_RE, "").trim() || "Auto Handoff";
    const conversationGroupId = readText(annotations.conversationGroupId);

    // 2. Compute successor part numbering from the persisted chain depth.
    const parsedDepth = Number(chainDepth);
    const safeDepth =
      Number.isInteger(parsedDepth) && parsedDepth >= 0 ? parsedDepth : 0;
    const nextDepth = safeDepth + 1;
    const nextPart = nextDepth + 1;
    const title = `${baseTitle} [Part ${nextPart}]`;

    // 3. Create the successor conversation, inheriting the model when known.
    const content =
      typeof handoffContent === "string" && handoffContent.trim().length > 0
        ? handoffContent
        : "(HANDOFF.md was empty or unavailable.)";
    const promptText = [
      "<AUTO-HANDOFF-SUCCESSOR>",
      `Continuing from conversation ${conversationId} (Part ${nextPart}, chainDepth=${nextDepth}).`,
      `Handoff file: ${handoffPath || "(configured handoff path unavailable)"}`,
      "",
      content,
      "",
      "Resume immediately from Exact Next Step without re-asking.",
    ].join("\n");

    const createPayload = {
      title,
      tags: ["auto-handoff", `part-${nextPart}`],
    };
    if (projectId) createPayload.projectId = projectId;
    const trimmedModel = typeof model === "string" ? model.trim() : "";
    if (trimmedModel.length > 0 && trimmedModel !== "auto") {
      createPayload.model = trimmedModel;
    }
    createPayload.prompt = [{ text: promptText }];

    let createResult = await call("CreateConversation", createPayload);
    if (!createResult.ok && createPayload.model && /model/i.test(describeFailure(createResult))) {
      const retryPayload = { ...createPayload };
      delete retryPayload.model;
      createResult = await call("CreateConversation", retryPayload);
    }
    if (!createResult.ok) {
      return toErrorResult(`CreateConversation failed: ${describeFailure(createResult)}`);
    }

    const newConversationId = extractNewConversationId(createResult.body);
    if (!newConversationId) {
      return toErrorResult("CreateConversation returned no conversation id");
    }

    // 4. Preserve the original conversation group (best-effort only).
    if (conversationGroupId) {
      try {
        await call("UpdateConversation", {
          conversationId: newConversationId,
          annotations: { conversationGroupId },
        });
      } catch {
        // Group preservation must never fail the spawn.
      }
    }

    return {
      status: "ok",
      newConversationId,
      part: nextPart,
      chainDepth: nextDepth,
      title,
    };
  } catch (error) {
    const message =
      error && typeof error.message === "string" ? error.message : String(error);
    return toErrorResult(message);
  }
}
