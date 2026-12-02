(function () {
  "use strict";

  const POLL_INTERVAL_MS = 5000;
  const TOAST_TIMEOUT_MS = 6500;
  const THRESHOLD_IDS = new Set([
    "warnNumber",
    "warnRange",
    "handoffNumber",
    "handoffRange",
    "hardStopNumber",
    "hardStopRange",
  ]);
  const FORBIDDEN_PATTERNS = new Set([
    "__proto__",
    "prototype",
    "constructor",
  ]);
  const LIMIT_SOURCE_LABELS = Object.freeze({
    workspace: "Workspace override",
    global: "Global config",
    "usage-monitor": "Usage monitor",
    builtin: "Built-in model map",
    default: "Default limit",
  });

  const state = {
    session: null,
    payload: null,
    dirty: false,
    busy: false,
    pollTimer: 0,
    toastTimer: 0,
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function setText(id, value) {
    const node = byId(id);
    if (node) node.textContent = value === null || value === undefined ? "" : String(value);
  }

  function getConversationId() {
    const id = window.sidecar?.conversationId;
    return typeof id === "string" ? id.trim() : "";
  }

  function toNumber(value, fallback) {
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function formatNumber(value) {
    return Math.round(toNumber(value, 0)).toLocaleString("en-US");
  }

  function formatBurnRate(value) {
    const rate = Math.round(toNumber(value, 0));
    if (rate <= 0) return "—";
    if (rate >= 1000) {
      const thousands = rate / 1000;
      const text = Number.isInteger(thousands)
        ? String(thousands)
        : thousands.toFixed(1);
      return `+${text}k / turn`;
    }
    return `+${formatNumber(rate)} / turn`;
  }

  function formatEstTurns(value) {
    if (value === null || value === undefined || value === "") return "—";
    const turns = Math.round(toNumber(value, 0));
    if (!Number.isFinite(turns)) return "—";
    if (turns <= 0) return "At handoff";
    return `~${turns} ${turns === 1 ? "turn" : "turns"}`;
  }

  function readNumberInput(id) {
    const input = byId(id);
    if (!input) return NaN;
    const raw = typeof input.value === "string" ? input.value.trim() : "";
    if (!raw) return NaN;
    const value = Number(raw);
    return Number.isFinite(value) ? value : NaN;
  }

  function readNumberOr(id, fallback) {
    const value = readNumberInput(id);
    return Number.isFinite(value) ? value : fallback;
  }

  async function apiCall(path, body) {
    const fetcher =
      typeof window.sidecar?.fetch === "function"
        ? window.sidecar.fetch.bind(window.sidecar)
        : window.fetch.bind(window);

    const response = await fetcher(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });

    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    if (!payload || typeof payload !== "object") payload = {};

    if (!response.ok) {
      const errors = Array.isArray(payload.errors)
        ? payload.errors.filter((entry) => typeof entry === "string")
        : [];
      const message =
        errors.length > 0
          ? errors.join(" ")
          : typeof payload.error === "string"
            ? payload.error
            : `Request failed (HTTP ${response.status}).`;
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }

    return payload;
  }

  /* ---------------------------------------------------------------- */
  /* Status messaging                                                  */
  /* ---------------------------------------------------------------- */

  function showToast(message, kind) {
    const toast = byId("statusToast");
    if (!toast) return;

    toast.textContent = message === null || message === undefined ? "" : String(message);
    toast.classList.toggle("is-ok", kind === "ok");
    toast.classList.toggle("is-error", kind === "error");

    if (state.toastTimer) {
      window.clearTimeout(state.toastTimer);
      state.toastTimer = 0;
    }
    if (toast.textContent) {
      state.toastTimer = window.setTimeout(() => {
        toast.textContent = "";
        toast.classList.remove("is-ok", "is-error");
        state.toastTimer = 0;
      }, TOAST_TIMEOUT_MS);
    }
  }

  function markDirty() {
    state.dirty = true;
    const indicator = byId("dirtyIndicator");
    if (indicator) indicator.hidden = false;
  }

  function markClean() {
    state.dirty = false;
    const indicator = byId("dirtyIndicator");
    if (indicator) indicator.hidden = true;
  }

  function setBusy(busy, { spinRefresh = true } = {}) {
    for (const id of ["saveBtn", "resetBtn", "addModelBtn", "refreshBtn"]) {
      const button = byId(id);
      if (button) button.disabled = busy;
    }
    const refresh = byId("refreshBtn");
    if (refresh) {
      refresh.classList.toggle("is-spinning", Boolean(busy) && spinRefresh);
    }
  }

  function updateArmButton() {
    const button = byId("armBtn");
    if (!button) return;
    button.disabled = !(state.session && state.session.conversationId);
  }

  /* ---------------------------------------------------------------- */
  /* Threshold helpers                                                 */
  /* ---------------------------------------------------------------- */

  function placeTick(id, percent) {
    const tick = byId(id);
    if (!tick) return;
    tick.style.left = `${clamp(toNumber(percent, 0), 0, 100)}%`;
  }

  function updateThresholdTicks() {
    placeTick("tickWarn", readNumberOr("warnNumber", 70));
    placeTick("tickHandoff", readNumberOr("handoffNumber", 80));
    placeTick("tickHard", readNumberOr("hardStopNumber", 90));
  }

  function updateThresholdFeedback() {
    const hint = byId("thresholdHint");
    const warn = readNumberInput("warnNumber");
    const handoff = readNumberInput("handoffNumber");
    const hardStop = readNumberInput("hardStopNumber");
    const errors = [];

    if (![warn, handoff, hardStop].every((value) => Number.isInteger(value))) {
      errors.push("Use whole-number percentages for all three thresholds.");
    } else {
      if (warn < 10 || warn > 98) {
        errors.push("Warn must be between 10 and 98.");
      }
      if (handoff < 10 || handoff > 98) {
        errors.push("Handoff must be between 10 and 98.");
      }
      if (hardStop < 10 || hardStop > 98) {
        errors.push("Hard stop must be between 10 and 98.");
      }
      if (warn >= handoff) {
        errors.push("Warn must be lower than handoff.");
      }
      if (handoff >= hardStop) {
        errors.push("Handoff must be lower than hard stop.");
      }
    }

    if (hint) {
      hint.textContent =
        errors.length > 0
          ? errors.join(" ")
          : "Order valid: 10 ≤ warn < handoff < hard stop ≤ 98";
      hint.classList.toggle("is-error", errors.length > 0);
      hint.classList.toggle("is-ok", errors.length === 0);
    }

    updateThresholdTicks();
    return errors;
  }

  function syncThresholdPair(name) {
    const range = byId(`${name}Range`);
    const number = byId(`${name}Number`);
    if (!range || !number) return;

    range.addEventListener("input", () => {
      number.value = range.value;
    });

    number.addEventListener("input", () => {
      const raw = number.value.trim();
      if (!raw) return;
      const value = Number(raw);
      if (!Number.isFinite(value)) return;
      range.value = String(clamp(value, Number(range.min) || 10, Number(range.max) || 98));
    });
  }

  function setThresholdValue(name, value) {
    const numeric = Math.round(toNumber(value, 0));
    const number = byId(`${name}Number`);
    const range = byId(`${name}Range`);
    if (number) number.value = String(numeric);
    if (range) {
      range.value = String(clamp(numeric, Number(range.min) || 10, Number(range.max) || 98));
    }
  }

  /* ---------------------------------------------------------------- */
  /* Rendering                                                         */
  /* ---------------------------------------------------------------- */

  const PHASE_LABELS = Object.freeze({
    IDLE: "Idle",
    WARNED: "Warned",
    HANDOFF_REQUESTED: "Handoff requested",
    AWAITING_COMPACT: "Awaiting compact",
  });

  function phaseLabel(phase) {
    const key = typeof phase === "string" && phase ? phase : "IDLE";
    return PHASE_LABELS[key] || key;
  }

  function phaseClass(phase) {
    const text = typeof phase === "string" && phase ? phase : "IDLE";
    return text.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  }

  function limitSourceLabel(source) {
    if (typeof source !== "string" || !source) return "—";
    return LIMIT_SOURCE_LABELS[source] || source;
  }

  function surfaceLabel(surface) {
    if (typeof surface !== "string" || !surface || surface === "unknown") return "—";
    const labels = { desktop: "Desktop", cli: "CLI", ide: "IDE" };
    return labels[surface.toLowerCase()] || surface;
  }

  function formatWorkerResult(result) {
    if (!result || typeof result !== "object") return "—";
    const parts = [];
    if (typeof result.status === "string" && result.status) parts.push(result.status);
    if (Number.isFinite(Number(result.cycle))) parts.push(`cycle ${Number(result.cycle)}`);
    if (typeof result.error === "string" && result.error) parts.push(result.error);
    if (parts.length === 0 && result.notified === true) parts.push("notified");
    return parts.length > 0 ? parts.join(" · ") : "—";
  }

  function renderSession(session) {
    state.session = session && typeof session === "object" ? session : {};
    const current = state.session;
    const percent = Math.max(0, toNumber(current.percent, 0));
    const warn = readNumberOr("warnNumber", 70);
    const hardStop = readNumberOr("hardStopNumber", 90);
    const isHot = percent >= hardStop;
    const isWarn = !isHot && percent >= warn;

    const fill = byId("contextFill");
    if (fill) {
      const ratio = clamp(percent, 0, 100) / 100;
      fill.style.transform = `scaleX(${ratio})`;
      fill.classList.toggle("is-hot", isHot);
      fill.classList.toggle("is-warn", isWarn);
    }

    const percentEl = byId("contextPercent");
    if (percentEl) {
      percentEl.textContent = `${percent.toFixed(1)}%`;
      percentEl.classList.toggle("is-hot", isHot);
      percentEl.classList.toggle("is-warn", isWarn);
    }

    setText(
      "contextUsage",
      `${formatNumber(current.usedTokens)} / ${formatNumber(current.limitTokens)} tokens`,
    );
    setText(
      "sessionModel",
      typeof current.model === "string" && current.model ? current.model : "Unknown model",
    );
    setText("limitSource", limitSourceLabel(current.limitSource));
    setText("sessionSurface", surfaceLabel(current.surface));
    setText("workerResult", formatWorkerResult(current.lastWorkerResult));
    setText("burnRate", formatBurnRate(current.burnRatePerTurn));
    setText("estTurnsLeft", formatEstTurns(current.estTurnsToHandoff));

    const pClass = phaseClass(current.phase);
    const phaseBadge = byId("phaseBadge");
    if (phaseBadge) {
      phaseBadge.textContent = phaseLabel(current.phase);
      phaseBadge.className = `ah-phase-text ah-phase-${pClass}`;
    }
    const phaseDot = byId("phaseDot");
    if (phaseDot) {
      phaseDot.className = `ah-dot ah-phase-${pClass}`;
    }

    setText("cycleBadge", `Cycle ${Math.max(0, Math.round(toNumber(current.cycle, 0)))}`);

    const handoffPath = typeof current.handoffPath === "string" ? current.handoffPath : "";
    setText("handoffPath", handoffPath || "Not resolved");
    const pathNode = byId("handoffPath");
    if (pathNode) pathNode.title = handoffPath;

    const fileState = byId("handoffExists");
    if (fileState) {
      const exists = current.handoffExists === true;
      fileState.textContent = exists ? "Present" : "Not written";
      fileState.className = `ah-file-state ${exists ? "is-present" : "is-missing"}`;
    }

    const note = byId("sessionNote");
    if (note) {
      if (!current.conversationId) {
        note.hidden = false;
        note.textContent =
          "Open this pane from a conversation to read live tokens and arm a manual handoff.";
      } else if (!current.model) {
        note.hidden = false;
        note.textContent =
          "No transcript metrics yet. The session is idle or the transcript has no planner response.";
      } else {
        note.hidden = true;
        note.textContent = "";
      }
    }

    updateArmButton();
    updateThresholdTicks();
  }

  function renderWarnings(warnings) {
    const box = byId("warningsBox");
    const list = byId("warningsList");
    if (!box || !list) return;

    list.replaceChildren();
    const entries = Array.isArray(warnings) ? warnings : [];
    for (const warning of entries) {
      if (typeof warning !== "string" || !warning.trim()) continue;
      const item = document.createElement("li");
      item.textContent = warning;
      list.appendChild(item);
    }
    box.hidden = list.children.length === 0;
  }

  function renderMeta(payload) {
    const configPath = typeof payload.configPath === "string" ? payload.configPath : "";
    setText("configPath", configPath);
    const pathNode = byId("configPath");
    if (pathNode) pathNode.title = configPath || "Shared global config path";
    renderWarnings(payload.warnings);
  }

  function createModelRow(pattern, tokens) {
    const row = document.createElement("div");
    row.className = "ah-model-row";

    const patternInput = document.createElement("input");
    patternInput.type = "text";
    patternInput.className = "ah-model-pattern";
    patternInput.value = String(pattern);
    patternInput.spellcheck = false;
    patternInput.setAttribute("autocomplete", "off");
    patternInput.setAttribute("aria-label", `Model pattern ${pattern}`);

    const tokenInput = document.createElement("input");
    tokenInput.type = "number";
    tokenInput.className = "ah-model-tokens";
    tokenInput.min = "1";
    tokenInput.step = "1";
    tokenInput.inputMode = "numeric";
    tokenInput.value = String(tokens);
    tokenInput.setAttribute("aria-label", `Context limit for ${pattern}`);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ah-btn ah-remove-btn";
    const svgNs = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(svgNs, "svg");
    icon.setAttribute("class", "ah-icon");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "1.5");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    icon.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svgNs, "path");
    path.setAttribute("d", "M18 6 6 18M6 6l12 12");
    icon.appendChild(path);
    remove.appendChild(icon);
    remove.title = `Remove ${pattern}`;
    remove.setAttribute("aria-label", `Remove model pattern ${pattern}`);
    remove.addEventListener("click", () => {
      row.remove();
      markDirty();
    });

    row.append(patternInput, tokenInput, remove);
    return row;
  }

  function renderModelLimits(limits) {
    const list = byId("modelLimitsList");
    if (!list) return;
    list.replaceChildren();

    if (!limits || typeof limits !== "object" || Array.isArray(limits)) return;
    for (const [pattern, tokens] of Object.entries(limits)) {
      if (FORBIDDEN_PATTERNS.has(pattern)) continue;
      list.appendChild(createModelRow(pattern, tokens));
    }
  }

  function setChecked(id, checked) {
    const input = byId(id);
    if (input) input.checked = Boolean(checked);
  }

  function setValue(id, value) {
    const input = byId(id);
    if (input) input.value = value === null || value === undefined ? "" : String(value);
  }

  function setSelected(id, value) {
    const select = byId(id);
    if (!select) return;
    const text = String(value === null || value === undefined ? "" : value);
    for (const option of select.options) {
      if (option.value === text) {
        select.value = text;
        return;
      }
    }
  }

  function renderForm(config) {
    if (!config || typeof config !== "object") return;
    const cli =
      config.cliAutoCompact && typeof config.cliAutoCompact === "object"
        ? config.cliAutoCompact
        : {};
    const auto =
      config.autoContinue && typeof config.autoContinue === "object"
        ? config.autoContinue
        : {};

    setChecked("masterEnabled", config.enabled !== false);
    setThresholdValue("warn", config.warnPercent);
    setThresholdValue("handoff", config.handoffPercent);
    setThresholdValue("hardStop", config.hardStopPercent);

    setSelected("compactStrategy", config.compactStrategy);
    setSelected("hardStopBehavior", config.hardStopBehavior);
    setValue("cooldownSteps", config.cooldownSteps);
    setValue("handoffFile", config.handoffFile);

    setChecked("autoResumeAfterCompact", config.autoResumeAfterCompact);
    setChecked("readUsageMonitorLimits", config.readUsageMonitorLimits);
    setChecked("showStatusBanner", config.showStatusBanner);

    setChecked("instantResumeAfterCompact", auto.instantResumeAfterCompact);
    setChecked("rollingHandoff", config.rollingHandoff);
    setChecked("afkSuccessor", auto.afkSuccessor);
    setChecked("untilDone", auto.untilDone);
    setValue("maxSuccessorChain", auto.maxSuccessorChain);
    setValue("maxAutoContinues", auto.maxAutoContinues);
    setValue("bloatAlertTokens", config.bloatAlertTokens);

    setValue("defaultContextLimit", config.defaultContextLimit);
    renderModelLimits(config.modelContextLimits);

    setChecked("cliEnabled", cli.enabled);
    setValue("cliDelayMs", cli.delayMs);
    setValue("cliCompactTimeoutSec", cli.compactTimeoutSec);
    setValue("cliResumeTimeoutSec", cli.resumeTimeoutSec);
    setValue("cliMaxConsecutiveAutoCompacts", cli.maxConsecutiveAutoCompacts);
    setSelected("cliResumeMode", cli.resumeMode);
    setChecked("cliAllowInteractiveTui", cli.allowInteractiveTui);
    setValue("cliResumePrompt", cli.resumePrompt);

    updateThresholdFeedback();
    markClean();
  }

  function applyPayload(payload, { applyConfig = true } = {}) {
    if (!payload || typeof payload !== "object") return;
    state.payload = payload;
    if (applyConfig && payload.config) renderForm(payload.config);
    renderSession(payload.session);
    renderMeta(payload);
  }

  /* ---------------------------------------------------------------- */
  /* Collection and actions                                            */
  /* ---------------------------------------------------------------- */

  function collectModelLimits() {
    const limits = {};
    const list = byId("modelLimitsList");
    if (!list) return limits;

    for (const row of list.querySelectorAll(".ah-model-row")) {
      const patternInput = row.querySelector(".ah-model-pattern");
      const tokenInput = row.querySelector(".ah-model-tokens");
      const pattern = patternInput ? patternInput.value.trim() : "";
      if (!pattern || FORBIDDEN_PATTERNS.has(pattern)) continue;
      const raw = tokenInput ? tokenInput.value.trim() : "";
      limits[pattern] = raw === "" ? null : Number(raw);
    }
    return limits;
  }

  function collectConfig() {
    return {
      enabled: byId("masterEnabled").checked,
      warnPercent: readNumberInput("warnNumber"),
      handoffPercent: readNumberInput("handoffNumber"),
      hardStopPercent: readNumberInput("hardStopNumber"),
      hardStopBehavior: byId("hardStopBehavior").value,
      compactStrategy: byId("compactStrategy").value,
      autoResumeAfterCompact: byId("autoResumeAfterCompact").checked,
      handoffFile: byId("handoffFile").value.trim(),
      cooldownSteps: readNumberInput("cooldownSteps"),
      defaultContextLimit: readNumberInput("defaultContextLimit"),
      modelContextLimits: collectModelLimits(),
      readUsageMonitorLimits: byId("readUsageMonitorLimits").checked,
      rollingHandoff: byId("rollingHandoff").checked,
      bloatAlertTokens: readNumberInput("bloatAlertTokens"),
      autoContinue: {
        instantResumeAfterCompact: byId("instantResumeAfterCompact").checked,
        afkSuccessor: byId("afkSuccessor").checked,
        maxSuccessorChain: readNumberInput("maxSuccessorChain"),
        untilDone: byId("untilDone").checked,
        maxAutoContinues: readNumberInput("maxAutoContinues"),
      },
      cliAutoCompact: {
        enabled: byId("cliEnabled").checked,
        delayMs: readNumberInput("cliDelayMs"),
        compactTimeoutSec: readNumberInput("cliCompactTimeoutSec"),
        resumeTimeoutSec: readNumberInput("cliResumeTimeoutSec"),
        maxConsecutiveAutoCompacts: readNumberInput("cliMaxConsecutiveAutoCompacts"),
        resumeMode: byId("cliResumeMode").value,
        allowInteractiveTui: byId("cliAllowInteractiveTui").checked,
        resumePrompt: byId("cliResumePrompt").value.trim(),
      },
      showStatusBanner: byId("showStatusBanner").checked,
    };
  }

  function addModelPattern() {
    const patternInput = byId("newModelPattern");
    const tokenInput = byId("newModelLimit");
    const hint = byId("modelLimitsHint");
    if (!patternInput || !tokenInput || !hint) return;

    const pattern = patternInput.value.trim();
    const rawTokens = tokenInput.value.trim();
    const tokens = rawTokens === "" ? NaN : Number(rawTokens);

    hint.classList.remove("is-error", "is-ok");

    if (!pattern) {
      hint.textContent = "Enter a model pattern; * wildcards are supported.";
      hint.classList.add("is-error");
      patternInput.focus();
      return;
    }
    if (FORBIDDEN_PATTERNS.has(pattern)) {
      hint.textContent = "That model pattern is not allowed.";
      hint.classList.add("is-error");
      return;
    }

    const duplicate = Array.from(
      byId("modelLimitsList").querySelectorAll(".ah-model-pattern"),
    ).some((input) => input.value.trim() === pattern);
    if (duplicate) {
      hint.textContent = "That model pattern is already listed.";
      hint.classList.add("is-error");
      return;
    }
    if (!Number.isInteger(tokens) || tokens <= 0) {
      hint.textContent = "Token limit must be a positive integer.";
      hint.classList.add("is-error");
      tokenInput.focus();
      return;
    }

    byId("modelLimitsList").appendChild(createModelRow(pattern, tokens));
    patternInput.value = "";
    tokenInput.value = "";
    hint.textContent = `Added ${pattern}.`;
    hint.classList.add("is-ok");
    markDirty();
  }

  async function refreshStatus({ manual = false } = {}) {
    if (state.busy) return;
    state.busy = true;
    setBusy(true, { spinRefresh: manual });

    try {
      const payload = await apiCall("/api/state", {
        conversationId: getConversationId(),
      });
      applyPayload(payload, { applyConfig: !state.dirty });
      if (manual) {
        showToast(
          state.dirty
            ? "Live status refreshed. Unsaved edits kept."
            : "Live status refreshed.",
          "ok",
        );
      }
    } catch (error) {
      showToast(`Refresh failed: ${error.message || "unknown error"}`, "error");
    } finally {
      state.busy = false;
      setBusy(false);
      updateArmButton();
    }
  }

  async function saveSettings() {
    if (state.busy) return;

    const thresholdErrors = updateThresholdFeedback();
    if (thresholdErrors.length > 0) {
      showToast(`Fix thresholds first: ${thresholdErrors[0]}`, "error");
      return;
    }

    state.busy = true;
    setBusy(true);
    try {
      const payload = await apiCall("/api/save", {
        config: collectConfig(),
        conversationId: getConversationId(),
      });
      applyPayload(payload);
      showToast("Saved. Every surface uses these settings on its next turn.", "ok");
    } catch (error) {
      showToast(error.message || "Save failed.", "error");
    } finally {
      state.busy = false;
      setBusy(false);
      updateArmButton();
    }
  }

  async function resetSettings() {
    if (state.busy) return;
    if (
      typeof window.confirm === "function" &&
      !window.confirm("Reset Auto Handoff settings to defaults for every surface?")
    ) {
      return;
    }

    state.busy = true;
    setBusy(true);
    try {
      const payload = await apiCall("/api/reset", {
        conversationId: getConversationId(),
      });
      applyPayload(payload);
      showToast("Defaults restored. The shared config override was removed.", "ok");
    } catch (error) {
      showToast(error.message || "Reset failed.", "error");
    } finally {
      state.busy = false;
      setBusy(false);
      updateArmButton();
    }
  }

  async function armHandoff() {
    if (state.busy) return;
    const conversationId = getConversationId();
    if (!conversationId) {
      showToast("No active conversation to arm.", "error");
      return;
    }

    state.busy = true;
    setBusy(true);
    const armButton = byId("armBtn");
    if (armButton) armButton.disabled = true;

    try {
      const body = { conversationId };
      if (
        state.session &&
        typeof state.session.handoffPath === "string" &&
        state.session.handoffPath
      ) {
        body.handoffPath = state.session.handoffPath;
      }
      const payload = await apiCall("/api/arm", body);
      applyPayload(payload, { applyConfig: !state.dirty });
      showToast("Handoff armed. Compact this session when ready.", "ok");
    } catch (error) {
      showToast(error.message || "Could not arm the handoff.", "error");
    } finally {
      state.busy = false;
      setBusy(false);
      updateArmButton();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Event wiring                                                      */
  /* ---------------------------------------------------------------- */

  function handleFormMutation(event) {
    const target = event.target;
    if (!target || typeof target.matches !== "function") return;
    if (!target.matches("input, select, textarea")) return;
    if (THRESHOLD_IDS.has(target.id)) updateThresholdFeedback();
    markDirty();
  }

  function bindEvents() {
    syncThresholdPair("warn");
    syncThresholdPair("handoff");
    syncThresholdPair("hardStop");

    const form = byId("settingsForm");
    if (form) {
      form.addEventListener("input", handleFormMutation);
      form.addEventListener("change", handleFormMutation);
      form.addEventListener("submit", (event) => event.preventDefault());
    }

    const master = byId("masterEnabled");
    if (master) master.addEventListener("change", markDirty);

    const refreshButton = byId("refreshBtn");
    if (refreshButton) {
      refreshButton.addEventListener("click", () => refreshStatus({ manual: true }));
    }

    const saveButton = byId("saveBtn");
    if (saveButton) saveButton.addEventListener("click", saveSettings);

    const resetButton = byId("resetBtn");
    if (resetButton) resetButton.addEventListener("click", resetSettings);

    const armButton = byId("armBtn");
    if (armButton) armButton.addEventListener("click", armHandoff);

    const addButton = byId("addModelBtn");
    if (addButton) addButton.addEventListener("click", addModelPattern);

    for (const id of ["newModelPattern", "newModelLimit"]) {
      const input = byId(id);
      if (!input) continue;
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        addModelPattern();
      });
    }

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !state.busy) refreshStatus({ manual: false });
    });
  }

  function startPolling() {
    if (state.pollTimer) window.clearInterval(state.pollTimer);
    state.pollTimer = window.setInterval(() => {
      if (document.visibilityState === "hidden" || state.busy) return;
      refreshStatus({ manual: false });
    }, POLL_INTERVAL_MS);
  }

  function init() {
    bindEvents();
    updateArmButton();
    refreshStatus({ manual: false });
    startPolling();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
