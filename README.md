<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="Auto Handoff & Compact logo" />
</p>

<h1 align="center">Auto Handoff &amp; Compact (<code>agy-autohandoff</code>)</h1>

<p align="center">
  <strong>Same-session context continuity, rolling handoffs, instant post-<code>/compact</code> resume, and a live Settings UI for Google Antigravity.</strong>
</p>

<p align="center">
  <code>v0.2.0</code> &middot; <code>Node.js &gt;= 18</code> &middot; <code>Zero External Dependencies</code> &middot; <code>264 Automated Tests</code>
</p>

---

Long Antigravity sessions eventually approach their context window limit: reasoning degrades, the host compacts mid-thought, and the next turn forgets constraints, modified files, and the exact next step.

**Auto Handoff & Compact** (`auto-handoff`) is a zero-dependency Antigravity plugin that continuously monitors real context usage (`input_tokens + cache_read_tokens`), prepares a structured `HANDOFF.md` with an automatically appended verified git & workspace snapshot at your configured threshold, compacts cleanly, and **resumes work automatically in the same conversation** without losing continuity.

---

## Table of Contents

- [Key Features (v0.2.0)](#key-features-v020)
- [Installation](#installation)
- [Plugin Details & Architecture](#plugin-details--architecture)
  - [Directory Layout](#directory-layout)
  - [Plugin Components](#plugin-components)
  - [Core Library Modules](#core-library-modules)
- [How It Works & State Machine](#how-it-works--state-machine)
  - [Lifecycle Flow](#lifecycle-flow)
  - [Surfaces & Compaction Strategies](#surfaces--compaction-strategies)
  - [Hook Execution & Protocol Directives](#hook-execution--protocol-directives)
- [Visual Settings UI Sidecar](#visual-settings-ui-sidecar)
- [Configuration Reference](#configuration-reference)
  - [Config Files & Precedence](#config-files--precedence)
  - [Top-Level Keys](#top-level-keys)
  - [Model Context Limits](#model-context-limits)
  - [`cliAutoCompact` Keys](#cliautocompact-keys)
  - [`autoContinue` Keys](#autocontinue-keys)
  - [Context-Limit Resolution Order](#context-limit-resolution-order)
- [CLI Commands & Manual Handoff](#cli-commands--manual-handoff)
- [Quick Start (ภาษาไทย)](#quick-start-ภาษาไทย)
- [Testing & Verification](#testing--verification)
- [Troubleshooting](#troubleshooting)
- [Safety Boundaries](#safety-boundaries)

---

## Key Features (v0.2.0)

- **Accurate Live Token Monitoring** — Reads `input_tokens + cache_read_tokens` from the latest post-checkpoint `PLANNER_RESPONSE` in `transcript.jsonl` (or a fast 256 KB tail slice of `transcript_full.jsonl`). Correctly distinguishes pending post-`/compact` state (`awaitingPostCompactMetrics`) so pre-checkpoint tokens never falsely trigger warnings or duplicate handoffs.
- **Instant Same-Session Resume After `/compact`** — Enabled by default (`autoContinue.instantResumeAfterCompact: true`). As soon as `/compact` writes a new `CHECKPOINT`, the `Stop` hook returns `decision: "continue"` with the restored `HANDOFF.md` so the agent resumes immediately with zero extra typing. Loop-safe via persisted `rehydratedCheckpointStep` and `executionNum`.
- **Rolling Handoff + Verified Git & Workspace Snapshot** — Enabled by default (`rollingHandoff: true`). At `handoffPercent`, the agent writes a concise `HANDOFF.md` (≤100 lines) and finishes the current subtask cleanly instead of stopping mid-edit; `PostInvocation` silently appends a bounded, verified `## Git & Workspace Snapshot` (`branch`, `git status --short`, `git diff --stat`, active artifacts, unchecked tasks).
- **Burn Rate Telemetry & Single-Turn Bloat Alerts** — Tracks average token burn rate per turn (last 5 positive post-checkpoint deltas) and estimated turns remaining to handoff in both CLI `status` and the Settings UI. Emits a single soft warning when one turn spikes by `>= bloatAlertTokens` (default `30,000`).
- **Opt-In AFK Successor Sessions (Desktop / IDE)** — When `autoContinue.afkSuccessor: true`, hitting the threshold on Desktop/IDE spawns a fresh linked successor session (`[Part N]`, preserving project and group via documented `ConversationService` APIs), capped by `autoContinue.maxSuccessorChain` (default `3`).
- **Opt-In Continue Until Done** — When `autoContinue.untilDone: true`, `Stop` keeps going past intermediate phase summaries while unchecked artifact checklists or a real `## Exact Next Step` remain — automatically pausing whenever the model asks a question or requests approval (English & Thai patterns), capped by `autoContinue.maxAutoContinues` (default `5`).
- **Hands-Free CLI Compaction (`auto-cli`)** — On `antigravity-cli/`, `Stop` spawns a detached Node worker that waits for trajectory flush, runs `agy --conversation <id> -p "/compact" --model <model> --output-format stream-json`, and optionally resumes with safe permission flags (`default`, `accept-edits`, or `auto` — never `--dangerously-skip-permissions`).
- **Visual Settings Panel Sidecar** — Auxiliary side pane inside Antigravity (`Auto Handoff Settings`) with a live context gauge, burn rate & turns-left telemetry, threshold & auto-continue controls, per-model context-limit pattern editor, and one-click manual handoff arming.
- **Freshness & Cross-Conversation Protection** — Validates ownership headers (`<!-- auto-handoff: conversationId=<id> cycle=<n> [chainDepth=<d>] -->`), ignores subagents automatically, rejects foreign/consumed handoffs, and guards against stale or step-drifted (>25 steps) `HANDOFF.md` files while preserving legitimate overnight pauses.
- **Zero External Dependencies** — Pure Node.js >= 18 ESM built-ins only. Every hook fails open with `{}` and exit code `0`.

---

## Installation

### Prerequisites

- **Google Antigravity** (Desktop, IDE, or CLI)
- **Node.js >= 18** available on `PATH`

### Clone Directly Into Antigravity Plugins Directory

**Windows (PowerShell):**

```powershell
git clone https://github.com/ZEenoz/agy-autohandoff.git "$env:USERPROFILE\.gemini\config\plugins\auto-handoff"
```

**macOS / Linux:**

```bash
git clone https://github.com/ZEenoz/agy-autohandoff.git "$HOME/.gemini/config/plugins/auto-handoff"
```

### Enable & Verify

1. Restart Antigravity (or reload plugins) and confirm **Auto Handoff & Compact** is enabled under **Customizations → Installed Plugins**.
2. Run the built-in health check and test suite:

```powershell
# Windows PowerShell
$PLUGIN = "$env:USERPROFILE\.gemini\config\plugins\auto-handoff"
node "$PLUGIN\scripts\config-cli.mjs" doctor
node --test "$PLUGIN\test\*.test.mjs"
```

```bash
# macOS / Linux
PLUGIN="$HOME/.gemini/config/plugins/auto-handoff"
node "$PLUGIN/scripts/config-cli.mjs" doctor
node --test "$PLUGIN/test/"*.test.mjs
```

Expected output: `Doctor: healthy` and `264/264` passing tests.

---

## Plugin Details & Architecture

### Directory Layout

```text
auto-handoff/
├── plugin.json                         # Antigravity plugin manifest (v0.2.0, logo, suggested prompts)
├── hooks.json                          # Lifecycle hook bindings (SessionStart, Pre/PostInvocation, Stop)
├── assets/
│   └── logo.svg                        # Flat vector plugin glyph (Graphite + Emerald)
├── rules/
│   └── AGENTS.md                       # Always-on agent protocol for handoff/rehydrate directives
├── skills/
│   └── auto-handoff/
│       └── SKILL.md                    # Interactive /auto-handoff skill (English + Thai triggers)
├── sidecars/
│   └── settings_panel/
│       ├── sidecar.json                # Aux-pane sidecar manifest (auto-handoff/settings_panel)
│       ├── main.mjs                    # Local HTTP backend (/api/state, /api/save, /api/reset, /api/arm)
│       ├── index.html                  # Settings & live telemetry UI markup
│       ├── styles.css                  # Studio telemetry theme (4px grid, --ah-* tokens)
│       └── app.js                      # Reactive client UI logic
├── scripts/
│   ├── hook-runner.mjs                 # Unified hook dispatcher + state machine (sync & async)
│   ├── cli-compact-worker.mjs          # Detached CLI compaction & safe resume worker
│   ├── config-cli.mjs                  # CLI tool: status, get, set, arm, reset, doctor
│   └── lib/
│       ├── config.mjs                  # Layered config loader, validator, dot-path writer, model limits
│       ├── transcript.mjs              # Fast JSONL tail-reader, surface/subagent guard, burn rate
│       ├── state.mjs                   # Atomic per-conversation state, ownership check, fallback handoff
│       ├── prompts.mjs                 # Antigravity injectSteps & Stop-reason prompt builders
│       ├── snapshot.mjs                # Fail-open git & artifact snapshot collector + idempotent appender
│       ├── continue-guard.mjs          # Thai/English question guard & pending-work extractor
│       └── successor.mjs               # Opt-in AFK successor launcher (ConversationService)
└── test/
    ├── config.test.mjs                 # Config layering, validation, wildcards, v1→v2 compatibility
    ├── transcript.test.mjs             # Tail windowing, token math, checkpoints, burn rate, subagents
    ├── state-machine.test.mjs          # State schema, atomic IO, ownership headers, prompt envelopes
    ├── v2-modules.test.mjs             # Snapshot, continue-guard, v2 prompts, successor RPC mocks
    ├── hook-runner.test.mjs            # Full lifecycle scenarios, regressions, AFK & CLI worker tests
    ├── config-cli.test.mjs             # CLI subcommands, JSON output, cross-surface state discovery
    └── settings-sidecar.test.mjs       # Sidecar HTTP API, validation, save/reset/arm round-trips
```

### Plugin Components

| Component | Path | Purpose |
| --- | --- | --- |
| **Plugin Manifest** | `plugin.json` | Registers `auto-handoff` (`Auto Handoff & Compact` v0.2.0), icon (`assets/logo.svg`), and 3 starter suggested prompts. |
| **Lifecycle Hooks** | `hooks.json` | Binds `auto-handoff-guard` to `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop` (`node ./scripts/hook-runner.mjs`, 10s timeout). |
| **Always-On Rule** | `rules/AGENTS.md` | Instructs the agent how to execute `<AUTO-HANDOFF-REQUIRED>`, `<AUTO-HANDOFF-ROLLING>`, `<AUTO-HANDOFF-SAVED>`, `<AUTO-HANDOFF-SUCCESSOR>`, and `<AUTO-HANDOFF-REHYDRATE>` cleanly. |
| **Interactive Skill** | `skills/auto-handoff/SKILL.md` | Triggered via `/auto-handoff` or natural requests in English/Thai ("check context usage", "set handoff threshold", "ตั้งค่า handoff", "เช็กสถานะ context", "ทำ handoff ตอนนี้"). |
| **Settings Sidecar** | `sidecars/settings_panel/` | Auxiliary webview pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) for live context monitoring, burn-rate telemetry, threshold editing, model limits, and manual arming. |

### Core Library Modules

| Module | Responsibility |
| --- | --- |
| `scripts/lib/config.mjs` | Deep-merges layered JSON config (`defaults < shared canonical global < surface PLUGIN_DATA < workspace`), validates threshold ordering (`warn < handoff < hardStop`), handles wildcard `modelContextLimits`, and reads `usage-monitor` limits read-only. |
| `scripts/lib/transcript.mjs` | Detects surface (`cli` / `desktop` / `ide`), checks step 0 (≤4 KB) to skip subagents, prefers `transcript.jsonl` over `transcript_full.jsonl`, tail-reads 256 KB (widening up to 4 MB+ if needed), computes `usedTokens`, `preCheckpointUsedTokens`, `awaitingPostCompactMetrics`, `lastTurnDelta`, and `burnRatePerTurn`. |
| `scripts/lib/state.mjs` | Atomic temp-file+rename persistence for per-conversation state (`cycle`, `phase`, `lastCheckpointStep`, `rehydratedCheckpointStep`, `handoffWrittenStep`, etc.), UTF-8-safe 12 KB `HANDOFF.md` truncation, ownership header parsing, fallback handoff synthesis, and 256 KB rotating NDJSON logs. |
| `scripts/lib/prompts.mjs` | Builds structured `injectSteps` envelopes (warnings, rolling/strict handoff requests, yield confirmations, hard stops, bloat warnings, successor notices, rehydration) and plain-string `Stop` continuation reasons. |
| `scripts/lib/snapshot.mjs` | Runs bounded fail-open `git` commands (`rev-parse`, `status --short`, `diff --stat`; 1500ms timeout, 25-line cap) and scans artifact `.md` checklists; idempotently updates `<!-- auto-handoff:snapshot:start/end -->` in `HANDOFF.md`. |
| `scripts/lib/continue-guard.mjs` | Inspects the last 3 non-empty lines of a model response for English/Thai question or approval cues (`?`, `ไหมครับ`, `ยืนยัน`, `approve`, `should I`, etc.) and extracts unfinished work from fresh artifacts or owned handoffs. |
| `scripts/lib/successor.mjs` | Implements opt-in AFK successor creation using `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` (`GetConversation` → `CreateConversation` with model fallback → `UpdateConversation` group preservation; 5000ms timeout, fail-open). |

---

## How It Works & State Machine

### Lifecycle Flow

```mermaid
flowchart TD
    A["IDLE (monitoring PreInvocation)"] -->|"usage >= warnPercent (70%)"| B["WARNED (+ status banner & silent snapshot)"]
    A -->|"usage >= handoffPercent (80%)"| C["HANDOFF_REQUESTED"]
    B -->|"usage >= handoffPercent (80%)"| C
    C -->|"rollingHandoff=true (Desktop/IDE)"| D["Write concise HANDOFF.md & finish current subtask"]
    C -->|"strict / CLI / AFK mode"| E["Write HANDOFF.md & yield immediately"]
    D -->|"PostInvocation detects fresh HANDOFF.md"| F["AWAITING_COMPACT (git snapshot appended)"]
    E -->|"PostInvocation detects fresh HANDOFF.md"| F
    C -->|"Stop: missing HANDOFF.md"| G["Retry once, then synthesize fallback HANDOFF.md"]
    G --> F
    F -->|"CLI (auto-cli)"| H["Detached worker runs agy /compact + optional resume"]
    F -->|"Desktop/IDE (assisted)"| I["User runs /compact"]
    F -->|"Desktop/IDE (afkSuccessor=true)"| J["Spawn linked Part N successor session"]
    H --> K["CHECKPOINT appended"]
    I --> K
    K -->|"Stop (executionNum=0, instantResumeAfterCompact=true)"| L["Verify freshness & return decision: continue with HANDOFF.md"]
    K -->|"PreInvocation fallback (if Stop skipped)"| L
    L -->|"cycle++, phase=IDLE, awaitingPostCompactMetrics=true"| A
```

1. **Monitor (`PreInvocation`)** — Reads `transcript.jsonl` (falling back to the last 256 KB of `transcript_full.jsonl`) and computes `usedTokens = input_tokens + cache_read_tokens` against the resolved model window. While `awaitingPostCompactMetrics` is `true` (immediately after `CHECKPOINT`, before the first new `PLANNER_RESPONSE`), threshold checks are deferred so stale pre-compact counts never trigger false handoffs.
2. **Warn & Telemetry** — At `warnPercent` (default `70%`), emits a lightweight inline status banner and refreshes a silent workspace snapshot (respecting `cooldownSteps`). If a single turn jumps by `>= bloatAlertTokens` (`30,000`), emits one soft warning for that step.
3. **Save Handoff** — At `handoffPercent` (default `80%`):
   - **Rolling mode (default on Desktop/IDE):** Injects `<AUTO-HANDOFF-ROLLING>` so the agent writes a concise `HANDOFF.md` (≤100 lines) and completes its immediate subtask cleanly. `PostInvocation` appends the verified git/workspace snapshot and transitions to `AWAITING_COMPACT`.
   - **Strict / CLI / AFK mode:** Injects `<AUTO-HANDOFF-REQUIRED>` requiring an immediate yield after writing `HANDOFF.md`.
4. **Compact / Continue**:
   - **CLI (`auto-cli`):** `Stop` spawns a detached `cli-compact-worker.mjs` that waits `delayMs`, runs `agy --conversation <id> -p "/compact" --model <model> --output-format stream-json`, and optionally sends the resume turn.
   - **Desktop / IDE (`assisted`):** Shows a one-step banner to run `/compact`. With `autoContinue.afkSuccessor: true`, `Stop` instead launches a linked `[Part N]` successor session.
5. **Instant Rehydrate** — When a new `CHECKPOINT` appears, `Stop` (with `instantResumeAfterCompact: true`) validates that `HANDOFF.md` is owned by this conversation, not yet consumed (`mtimeMs > rehydratedHandoffMtime`), matches the current cycle, and is fresh (≤25 steps drift when tracked, or ≤2 hours old when untracked), then immediately returns `{"decision":"continue","reason":"<AUTO-HANDOFF-REHYDRATE>..."}`. `PreInvocation` catches host auto-compactions that did not go through `Stop`.
6. **Recovery & Hard Stop** — If the agent ignores a handoff request, `Stop` prompts once (`handoffRetries: 1`) and then synthesizes a fallback `HANDOFF.md` with snapshot enrichment. At `hardStopPercent` (`90%`), `warn` injects an urgent notice; `block` halts the turn unless bypassed with a leading `/` command or `[override]`.

### Surfaces & Compaction Strategies

| Surface | Detected From Transcript Path | Default (`compactStrategy: "auto"`) | Compaction Behavior |
| --- | --- | --- | --- |
| **Antigravity CLI** | `antigravity-cli/` | `auto-cli` (non-interactive TUI) | Detached `agy ... -p "/compact"` + optional safe resume |
| **Antigravity Desktop** | `antigravity/` | `assisted` | User runs `/compact` → instant same-session resume; opt-in AFK successor |
| **Antigravity IDE** | `antigravity-ide/` | `assisted` | User runs `/compact` → instant same-session resume; opt-in AFK successor |
| **Subagent / Unknown** | Step 0 `source !== "USER_EXPLICIT"` & `type !== "USER_INPUT"` | Ignored | Always a silent no-op (`{}`) |

`compactStrategy` options:
- `"auto"` — Uses `auto-cli` on eligible non-interactive CLI sessions, otherwise `assisted`.
- `"auto-cli"` — Uses the detached CLI worker on CLI sessions; safely falls back to `assisted` on Desktop/IDE.
- `"assisted"` — Never spawns a background CLI; always uses `/compact` + auto-rehydrate.
- `"off"` — Writes `HANDOFF.md` only; never prompts or triggers compaction.

### Hook Execution & Protocol Directives

| Hook Event | Responsibility |
| --- | --- |
| `SessionStart` | Initializes missing per-conversation state file (`surface`, `isSubagent` guard). |
| `PreInvocation` | Resets autonomous counters on new human turns, surfaces one-time worker/successor notices, handles fallback rehydration after host compaction, emits single-turn bloat alerts, refreshes silent snapshots, and triggers `WARNED` / `HANDOFF_REQUESTED` / hard-stop directives. |
| `PostInvocation` | Detects newly written `HANDOFF.md`, appends verified git & artifact snapshot, advances `HANDOFF_REQUESTED → AWAITING_COMPACT`, and injects `<AUTO-HANDOFF-SAVED>`. |
| `Stop` | Priority 1: instant post-`/compact` resume (`decision: "continue"`). Priority 2: single retry or fallback `HANDOFF.md` synthesis. Priority 3: AFK successor spawn (Desktop/IDE) or detached CLI compact worker. Priority 4: opt-in `untilDone` continuation with question/approval guard. |

---

## Visual Settings UI Sidecar

Open **Auto Handoff Settings** from the Antigravity auxiliary side pane (`sidecar://auto-handoff/settings_panel/`).

- **Live Telemetry Header** — Real-time context usage bar (`used / limit` & `%`), active `Phase` & `Cycle`, **Burn rate** (`+X.Xk / turn`), and **Est. turns left** (`~N turns`).
- **Thresholds & Behavior** — Edit `warnPercent`, `handoffPercent`, `hardStopPercent`, `hardStopBehavior`, `compactStrategy`, `rollingHandoff`, `bloatAlertTokens`, `cooldownSteps`, and `showStatusBanner`.
- **Auto-Continue Controls** — Toggle `instantResumeAfterCompact`, `afkSuccessor` (`maxSuccessorChain`), and `untilDone` (`maxAutoContinues`).
- **Model Context Limits** — Add, edit, or remove exact model names and `*` wildcard patterns (e.g., `gemini-4-neon-*` → `512000`) saved directly to the shared canonical global config so all surfaces inherit them immediately.
- **Manual Actions** — One-click **Arm Handoff** for the active conversation, plus **Reset to Defaults**.

**Sidecar HTTP Endpoints (`sidecars/settings_panel/main.mjs`):**

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/state` | `GET` | Returns merged config, config paths/sources, active conversation state, and live transcript metrics (including burn rate & turns left). |
| `/api/save` | `POST` | Validates and atomically writes global or workspace config updates. |
| `/api/reset` | `POST` | Deletes global or workspace config file to restore defaults. |
| `/api/arm` | `POST` | Arms `phase: "AWAITING_COMPACT"` for a conversation after manual `HANDOFF.md` creation. |

---

## Configuration Reference

Configuration is plain JSON and is reloaded on every hook invocation — **no restart required**.

### Config Files & Precedence

| Layer | Path |
| --- | --- |
| **Built-in defaults** | Bundled in `scripts/lib/config.mjs` |
| **Shared canonical global** | `~/.gemini/config/plugin-data/auto-handoff/config.json` (Windows: `%USERPROFILE%\.gemini\config\plugin-data\auto-handoff\config.json`) |
| **Surface `PLUGIN_DATA` (optional)** | `$PLUGIN_DATA/config.json` (when set by host) |
| **Workspace override** | `<workspaceRoot>/.agents/auto-handoff.json` |
| **Per-conversation state** | `<dataDir>/state/<conversationId>.json` |
| **Diagnostics log** | `<dataDir>/logs/auto-handoff.log` (NDJSON, auto-rotates at 256 KB) |

**Precedence (lowest → highest):** Built-in defaults → Shared canonical global config → Surface `PLUGIN_DATA` config → Workspace `.agents/auto-handoff.json`. Nested objects (`modelContextLimits`, `cliAutoCompact`, `autoContinue`) are deep-merged.

**Handoff file location:** `handoffFile: "auto"` uses `<artifactDirectoryPath>/HANDOFF.md` when available, otherwise `<workspaceRoot>/.agents/HANDOFF.md`. Custom relative paths resolve against the workspace root.

### Top-Level Keys

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch. `false` makes all hooks silent no-ops. |
| `warnPercent` | `70` | Context % for the first status banner and silent snapshot refresh. |
| `handoffPercent` | `80` | Context % to request `HANDOFF.md` (`warnPercent < handoffPercent < hardStopPercent`). |
| `hardStopPercent` | `90` | Urgent warning or turn-block threshold while in an active handoff phase. |
| `hardStopBehavior` | `"warn"` | `"warn"` shows an urgent banner; `"block"` terminates the turn until `/compact` (bypass with `/` or `[override]`). |
| `compactStrategy` | `"auto"` | `"auto"`, `"auto-cli"`, `"assisted"`, or `"off"`. |
| `autoResumeAfterCompact` | `true` | On CLI (`auto-cli`), send `cliAutoCompact.resumePrompt` after compaction succeeds. |
| `handoffFile` | `"auto"` | `"auto"`, workspace-relative path, or absolute path for `HANDOFF.md`. |
| `cooldownSteps` | `4` | Minimum transcript steps between handoff/snapshot triggers. |
| `defaultContextLimit` | `256000` | Fallback context window when no model limit matches. |
| `modelContextLimits` | *see below* | Map of exact model IDs or `*` wildcard patterns to token limits. |
| `readUsageMonitorLimits` | `true` | Best-effort read-only lookup of `usage-monitor` saved limits. |
| `cliAutoCompact` | *see below* | Detached CLI compact worker settings. |
| `showStatusBanner` | `true` | Render inline `user_markdown` status banners (system directives still run when `false`). |
| `rollingHandoff` | `true` | Write concise `HANDOFF.md` (≤100 lines), finish current subtask cleanly, and auto-append git snapshot. `false` enforces immediate yield. |
| `bloatAlertTokens` | `30000` | Warn once when a single turn adds at least this many tokens (`0` disables). |
| `autoContinue` | *see below* | Instant resume after `/compact`, AFK successor, and continue-until-done settings. |

### Model Context Limits

Built-in defaults (case-insensitive; exact match wins first, then most literal characters, then fewest wildcards):

| Pattern | Default Tokens |
| --- | --- |
| `gemini-4-neon-*` | `256000` |
| `gemini-4-carbon-*` | `256000` |
| `gemini-4-argon-*` | `256000` |
| `gemini-4-hydrogen-*` | `256000` |
| `gemini-3.8-flash-*` | `256000` |
| `gemini-pro-orchestrator*` | `256000` |
| `claude-opus-5-5-*` | `200000` |
| `claude-sonnet-5-5-*` | `200000` |
| `gpt-oss-120b-*` | `128000` |

### `cliAutoCompact` Keys

| Key | Default | Description |
| --- | --- | --- |
| `cliAutoCompact.enabled` | `true` | Enable detached CLI compaction worker. |
| `cliAutoCompact.delayMs` | `1500` | Delay before invoking `agy /compact` so the parent trajectory flushes cleanly. |
| `cliAutoCompact.compactTimeoutSec` | `120` | Timeout (seconds) for `/compact`. |
| `cliAutoCompact.resumeTimeoutSec` | `300` | Timeout (seconds) for the follow-up resume turn. |
| `cliAutoCompact.maxConsecutiveAutoCompacts` | `3` | Cap on autonomous CLI compactions without a new human message. |
| `cliAutoCompact.resumeMode` | `"default"` | `"default"` (no flag), `"accept-edits"` (`--mode accept-edits`), or `"auto"` (`--mode auto`). |
| `cliAutoCompact.allowInteractiveTui` | `false` | Opt in to spawning the worker during interactive `agy` TUI sessions. |
| `cliAutoCompact.resumePrompt` | `"Continue immediately from the restored HANDOFF.md in this same session."` | Prompt sent for the optional CLI resume turn. |

### `autoContinue` Keys

| Key | Default | Description |
| --- | --- | --- |
| `autoContinue.instantResumeAfterCompact` | `true` | Immediately continue the same session from `Stop` right after `/compact`. |
| `autoContinue.afkSuccessor` | `false` | On Desktop/IDE, spawn a linked `[Part N]` successor conversation at the handoff threshold. |
| `autoContinue.maxSuccessorChain` | `3` | Maximum successor chain depth (`1..10`). |
| `autoContinue.untilDone` | `false` | Continue automatically while unfinished checklist items or `## Exact Next Step` remain and the reply is not a question/approval prompt. |
| `autoContinue.maxAutoContinues` | `5` | Maximum consecutive auto-continues before stopping (`1..20`); resets on a real user turn. |

### Context-Limit Resolution Order

1. Workspace `modelContextLimits` match
2. Global `modelContextLimits` match
3. `usage-monitor` saved preference (when `readUsageMonitorLimits: true`)
4. Built-in `modelContextLimits` table
5. `defaultContextLimit`

Run `config-cli.mjs status --json` to inspect both `limitTokens` and `limitSource`.

---

## CLI Commands & Manual Handoff

All subcommands support `--json` for machine-readable output.

**Windows PowerShell:**

```powershell
$AH = "$env:USERPROFILE\.gemini\config\plugins\auto-handoff\scripts\config-cli.mjs"
```

**macOS / Linux:**

```bash
AH="$HOME/.gemini/config/plugins/auto-handoff/scripts/config-cli.mjs"
```

| Command | Description |
| --- | --- |
| `status [--conversation <id>] [--cwd <dir>] [--transcript <path>] [--json]` | Display thresholds, model limit & source, live tokens & %, burn rate, est. turns left, surface, phase, cycle, strategy, and `HANDOFF.md` path. |
| `get [key] [--cwd <dir>] [--json]` | Print merged config + source paths, or read a specific dot-path key. |
| `set <key> <value> [--workspace [<dir>]] [--cwd <dir>] [--json]` | Validate and write a global or workspace setting (supports `K`/`M` suffixes like `512k`). |
| `arm <conversationId> [--handoff-path <path>] [--cwd <dir>] [--json]` | Mark `phase: "AWAITING_COMPACT"` after writing a manual `HANDOFF.md`. |
| `reset [--workspace [<dir>]] [--cwd <dir>] [--json]` | Remove global or workspace config file so defaults apply. |
| `doctor [--cwd <dir>] [--json]` | Verify Node.js version, plugin/manifest files, `PLUGIN_DATA` writability, `agy` CLI, and config validity. |

### Common CLI Examples

```bash
# Check live status & burn rate
node "$AH" status --conversation "<conversationId>" --transcript "<transcriptPath>"

# Adjust thresholds (auto-preserves warn < handoff < hardStop)
node "$AH" set warnPercent 65
node "$AH" set handoffPercent 75
node "$AH" set hardStopPercent 92

# Raise a model's context window to 512K (quote wildcard patterns)
node "$AH" set "modelContextLimits.gemini-4-neon-*" 512000

# Workspace-scoped override
node "$AH" set handoffPercent 75 --workspace "/path/to/repo"

# Toggle v0.2.0 auto-continue features
node "$AH" set rollingHandoff true
node "$AH" set bloatAlertTokens 30000
node "$AH" set autoContinue.instantResumeAfterCompact true
node "$AH" set autoContinue.afkSuccessor true
node "$AH" set autoContinue.untilDone true

# Diagnostics & reset
node "$AH" doctor
node "$AH" reset
```

### Triggering a Manual Handoff

1. Write `HANDOFF.md` starting with the exact ownership header on line 1:
   ```markdown
   <!-- auto-handoff: conversationId=<conversationId> cycle=<n> -->
   ```
2. Include `## Goal`, `## Completed`, `## Modified Files & Key Lines`, `## Decisions & Constraints`, `## Exact Next Step`, and `## Verification Commands` (≤150 lines).
3. Arm the conversation:
   ```bash
   node "$AH" arm "<conversationId>" --handoff-path "/absolute/path/to/HANDOFF.md"
   ```
4. On CLI (`auto-cli`), compaction triggers automatically on turn yield. On Desktop/IDE, run `/compact` — the plugin restores `HANDOFF.md` and resumes automatically.

---

## Quick Start (ภาษาไทย)

1. **ติดตั้งปลั๊กอิน** โดย clone ไปไว้ในโฟลเดอร์ปลั๊กอินของ Antigravity:
   ```powershell
   git clone https://github.com/ZEenoz/agy-autohandoff.git "$env:USERPROFILE\.gemini\config\plugins\auto-handoff"
   ```
2. **เปิดใช้งาน** ใน **Customizations → Installed Plugins** แล้วรีสตาร์ท Antigravity
3. **การทำงานอัตโนมัติ:**
   - เมื่อ context ถึง `warnPercent` (ค่าเริ่มต้น `70%`) จะขึ้นแบนเนอร์แจ้งเตือนพร้อมเก็บ git/workspace snapshot เบื้องหลัง
   - เมื่อถึง `handoffPercent` (ค่าเริ่มต้น `80%`) ระบบจะให้ Agent เขียน `HANDOFF.md` แบบกระชับ (≤100 บรรทัด) และต่อท้ายข้อมูล git อัตโนมัติ
   - **Desktop / IDE:** พิมพ์ `/compact` ครั้งเดียว ระบบ **Instant Resume** จะ restore `HANDOFF.md` และสั่งให้ทำงานต่อในเซสชันเดิมทันทีโดยไม่ต้องพิมพ์สั่งซ้ำ (หรือเปิด `AFK Successor` เพื่อให้สร้างเซสชัน `[Part N]` ต่ออัตโนมัติเมื่อไม่อยู่หน้าจอ)
   - **CLI:** ระบบจะรัน `/compact` และ resume ในเซสชันเดิมให้แบบ hands-free
4. **ตั้งค่าผ่านหน้าจอ UI หรือ CLI:**
   - เปิดแผง **Auto Handoff Settings** เพื่อดูเกจ context, **Burn rate**, **Est. turns left**, ปรับ threshold, กำหนด context limit รายโมเดล (เช่น `gemini-4-neon-* = 512000`) และเปิด/ปิดโหมด Auto-Continue
   - หรือสั่งผ่านคำสั่ง `/auto-handoff` ในแชท เช่น *"เช็กสถานะ context"*, *"ปรับ handoff threshold เป็น 75%"*, *"ทำ handoff ตอนนี้"*
   - หรือผ่าน PowerShell:
     ```powershell
     $AH = "$env:USERPROFILE\.gemini\config\plugins\auto-handoff\scripts\config-cli.mjs"
     node "$AH" doctor
     node "$AH" status --transcript "<transcriptPath>"
     node "$AH" set "modelContextLimits.gemini-4-neon-*" 512000
     ```

---

## Testing & Verification

Run the complete test suite (zero dependencies, built-in `node:test`):

```bash
node --test test/*.test.mjs
```

| Test Suite | Coverage |
| --- | --- |
| `test/config.test.mjs` | Layered precedence, canonical global inheritance under surface `PLUGIN_DATA`, validation, wildcard matching, v1→v2 compatibility |
| `test/transcript.test.mjs` | Surface & subagent detection, tail-window widening, `input + cache_read` math, burn rate, post-checkpoint pending state |
| `test/state-machine.test.mjs` | State schema, atomic writes, UTF-8 truncation, ownership headers, fallback synthesis, prompt envelopes |
| `test/v2-modules.test.mjs` | Workspace snapshots, idempotent append, `chainDepth`, Thai/English question guard, stale artifact filtering, `ConversationService` mocks |
| `test/hook-runner.test.mjs` | End-to-end Desktop/IDE/CLI lifecycle, instant resume loop prevention, pre-checkpoint token regression, stale/drifted/consumed handoff guards, AFK successor, `untilDone`, CLI worker |
| `test/config-cli.test.mjs` | `status`, `get`, `set`, `arm`, `reset`, `doctor`, `--json`, cross-surface live state discovery |
| `test/settings-sidecar.test.mjs` | Sidecar HTTP routes (`/api/state`, `/api/save`, `/api/reset`, `/api/arm`), validation, telemetry calculations |

---

## Troubleshooting

- **Hooks do not appear to run:** Confirm the plugin is enabled in Antigravity, `hooks.json` is at the plugin root, and `node --version` is `>= 18`. Restart Antigravity after installing and run `node scripts/config-cli.mjs doctor`.
- **Context percentage does not match your model's window:** Run `status --json` to inspect `model`, `limitTokens`, and `limitSource`. Add an exact or `*` wildcard rule in Settings or via `set "modelContextLimits.<pattern>" <tokens>`.
- **Desktop / IDE asks for `/compact` instead of compacting automatically:** Expected when `autoContinue.afkSuccessor` is `false` because Antigravity Desktop exposes no compact RPC and `agy` CLI only compacts `antigravity-cli/` trajectories. Run `/compact` once and **Instant Resume** continues automatically, or enable `autoContinue.afkSuccessor` for hands-free linked `[Part N]` sessions.
- **`HANDOFF.md` was not rehydrated after `/compact`:** Rehydration requires the file to exist, match the current `conversationId` (or live inside its artifact directory), be newer than `rehydratedHandoffMtime`, match the current cycle, and be fresh (≤25 steps drift when tracked, or ≤2 hours old when untracked).
- **Hard stop blocks messages:** Run `/compact`, switch `hardStopBehavior` back to `"warn"`, or include `[override]` (or start with `/`) to bypass deliberately.
- **Too many inline banners:** Set `showStatusBanner: false`, raise `warnPercent`/`cooldownSteps`, or set `bloatAlertTokens: 0`.

---

## Safety Boundaries

- **Zero external dependencies** — Node.js built-ins only.
- **Documented interfaces only** — Uses Antigravity hooks, CLI, and documented `ConversationService` APIs; no undocumented RPC probing.
- **No host config mutation** — Never edits `~/.gemini/config/config.json`.
- **No unsafe permission flags** — The CLI worker never passes `--dangerously-skip-permissions`.
- **Fail-open hooks** — Unexpected errors always emit valid JSON (`{}`) and exit `0`.
- **Atomic & isolated state** — State and `HANDOFF.md` writes are atomic, content injection is UTF-8-safely capped at 12 KB, subagents are isolated, and ownership headers block cross-conversation leaks.
