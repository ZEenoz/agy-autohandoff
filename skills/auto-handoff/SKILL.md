---
name: auto-handoff
description: "Inspect, configure, and operate Auto Handoff & Compact for same-session context continuity. Use when the user mentions auto handoff, auto compact, handoff status, context usage or status, context limits, changing the handoff threshold, per-model limits, manual handoff, or says ตั้งค่า handoff, ปรับ limit context, เช็กสถานะ context/handoff, ทำ handoff ตอนนี้."
---

# Auto Handoff & Compact

Use this skill to read live context status, change thresholds or model limits, arm a manual handoff, reset configuration, and diagnose the plugin. The hooks reload config on every invocation, so changes apply on the next turn without restarting Antigravity.

## v0.2.0 features

- **Instant resume after `/compact`** (`autoContinue.instantResumeAfterCompact`, default `true`): the `Stop` hook resumes the same session after a checkpoint without an extra prompt.
- **Rolling handoff** (`rollingHandoff`, default `true`): refreshes `HANDOFF.md` with a hook-appended git/workspace snapshot at `handoffPercent` and lets the agent finish the current subtask cleanly.
- **AFK successor** (`autoContinue.afkSuccessor`, default `false`): on Desktop/IDE, spawns a fresh linked session at the threshold. Bound it with `autoContinue.maxSuccessorChain` (1–10).
- **Continue until done** (`autoContinue.untilDone`, default `false`): continues while artifact checklists or `## Exact Next Step` remain and the reply is not a question. Bound it with `autoContinue.maxAutoContinues` (1–20).
- **Burn rate and bloat alerts** (`bloatAlertTokens`, default `30000`): status and the Settings UI show tokens per turn and estimated turns to handoff, and one soft warning fires when a turn adds at least this many tokens (`0` disables).

## CLI paths

POSIX (macOS, Linux, Git Bash):

```bash
node "$HOME/.gemini/config/plugins/auto-handoff/scripts/config-cli.mjs" status
```

Windows PowerShell:

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\auto-handoff\scripts\config-cli.mjs" status
```

The examples below use a convenience variable pointing at the same script. Keep the full path when running one-off commands.

## Inspect status

```bash
# POSIX
AH_CLI="$HOME/.gemini/config/plugins/auto-handoff/scripts/config-cli.mjs"
node "$AH_CLI" status --conversation "<conversationId>" --transcript "<transcriptPath>" --json
```

```powershell
# Windows PowerShell
$AH_CLI = "$env:USERPROFILE\.gemini\config\plugins\auto-handoff\scripts\config-cli.mjs"
node "$AH_CLI" status --conversation "<conversationId>" --transcript "<transcriptPath>" --json
```

Report the effective threshold triplet, model limit and source, live token usage and percent, burn rate, estimated turns to handoff, surface, phase, cycle, strategy, and `HANDOFF.md` path. Omit `--transcript` when it is unavailable; `status` falls back to the conversation's last recorded metrics.

## Read configuration

```bash
node "$AH_CLI" get
node "$AH_CLI" get handoffPercent
node "$AH_CLI" get cliAutoCompact.resumeMode
```

`get` with no key prints the merged config and the active global/workspace source files.

## Change configuration

`set` writes the global config by default. Threshold changes automatically keep `10 <= warnPercent < handoffPercent < hardStopPercent <= 98` and print the adjusted triplet.

```bash
# Thresholds
node "$AH_CLI" set handoffPercent 75
node "$AH_CLI" set warnPercent 65
node "$AH_CLI" set hardStopPercent 92

# Per-model context limits (quote keys containing dots and wildcards)
node "$AH_CLI" set "modelContextLimits.gemini-4-neon-*" 512000
node "$AH_CLI" set "modelContextLimits.claude-opus-5-5-*" 200000
node "$AH_CLI" set defaultContextLimit 512000

# Behavior and durability
node "$AH_CLI" set hardStopBehavior block
node "$AH_CLI" set compactStrategy assisted
node "$AH_CLI" set autoResumeAfterCompact false
node "$AH_CLI" set cooldownSteps 6
node "$AH_CLI" set handoffFile ".agents/HANDOFF.md"

# Auto-continue (v0.2.0)
node "$AH_CLI" set rollingHandoff true
node "$AH_CLI" set bloatAlertTokens 30000
node "$AH_CLI" set autoContinue.instantResumeAfterCompact false
node "$AH_CLI" set autoContinue.afkSuccessor true
node "$AH_CLI" set autoContinue.maxSuccessorChain 3
node "$AH_CLI" set autoContinue.untilDone true
node "$AH_CLI" set autoContinue.maxAutoContinues 5

# Workspace override: writes <workspace>/.agents/auto-handoff.json
node "$AH_CLI" set handoffPercent 75 --workspace "/path/to/workspace"
```

```powershell
node "$AH_CLI" set handoffPercent 75
node "$AH_CLI" set "modelContextLimits.gemini-4-neon-*" 512000
node "$AH_CLI" set hardStopBehavior block
node "$AH_CLI" set compactStrategy assisted
node "$AH_CLI" set rollingHandoff true
node "$AH_CLI" set autoContinue.instantResumeAfterCompact false
node "$AH_CLI" set handoffPercent 75 --workspace "C:\path\to\workspace"
```

Use `--workspace "<dir>"` only when the change should be scoped to one workspace. Valid enum values:

- `hardStopBehavior`: `warn` (default) or `block`.
- `compactStrategy`: `auto` (default), `auto-cli`, `assisted`, or `off`.
- `cliAutoCompact.resumeMode`: `default`, `accept-edits`, or `auto` (never `--dangerously-skip-permissions`).

## Manual handoff (`arm`)

Only arm after a complete `HANDOFF.md` exists:

1. Write `HANDOFF.md` at the chosen absolute path. Its first line must be exactly `<!-- auto-handoff: conversationId=<id> cycle=<n> -->`, followed by Goal, Completed, Modified Files & Key Lines, Decisions & Constraints, Exact Next Step, and Verification Commands. Keep it at or below 150 lines.
2. Arm the state machine with the same path:

```bash
node "$AH_CLI" arm "<conversationId>" --handoff-path "/absolute/path/to/HANDOFF.md"
```

```powershell
node "$AH_CLI" arm "<conversationId>" --handoff-path "C:\path\to\HANDOFF.md"
```

This sets `phase: "AWAITING_COMPACT"`. On CLI, the detached worker compacts when the turn yields if `auto-cli` is effective. On Desktop/IDE, or when auto-compaction is off, run `/compact`; the next turn auto-rehydrates the handoff. Omit `--handoff-path` to use the configured `handoffFile` path.

## Reset

```bash
node "$AH_CLI" reset
node "$AH_CLI" reset --workspace "/path/to/workspace"
```

Reset deletes the selected config file so defaults apply; it does not delete conversation state or `HANDOFF.md`.

## Doctor

```bash
node "$AH_CLI" doctor
node "$AH_CLI" doctor --json
```

Doctor checks Node.js >=18, manifest and script integrity, `PLUGIN_DATA` writability, `agy` availability, and config validity. Add `--json` when you need machine-readable results.

## Operating rules

- Prefer the CLI over hand-editing JSON; it validates values and adapts thresholds.
- Use the current conversation ID when available (for example from the hook payload or `ANTIGRAVITY_CONVERSATION_ID`).
- After a config change, summarize the effective thresholds or value and the file that was written.
- Do not claim compaction succeeded until `status` shows a new cycle or a lower token percentage, or the user confirms `/compact`.
- If `doctor` reports invalid config, inspect both config paths, fix the JSON or run `reset`, then rerun `doctor`.
