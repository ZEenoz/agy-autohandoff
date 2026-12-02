# Auto Handoff Protocol

These always-on rules govern the Auto Handoff plugin directives. Obey them exactly.

## `<AUTO-HANDOFF-REQUIRED>`

1. Immediately write `HANDOFF.md` at the exact path in the directive. Do not start new work.
2. The first line MUST be exactly `<!-- auto-handoff: conversationId=<id> cycle=<n> -->`.
3. Keep it at or below 150 lines. Use `# Handoff — <short task title>`, `## Goal`, `## Completed`, `## Modified Files & Key Lines`, `## Decisions & Constraints`, `## Exact Next Step`, `## Verification Commands`.
4. Be concrete: file paths, line numbers, commands, decisions. Write `(unknown)` instead of guessing.
5. After writing the file, yield immediately with a one-line summary.

## `<AUTO-HANDOFF-ROLLING>`

1. Write a concise `HANDOFF.md` at the exact path, at or below 100 lines, with the ownership header `<!-- auto-handoff: conversationId=<id> cycle=<n> -->` as its first line.
2. Use the same sections as `<AUTO-HANDOFF-REQUIRED>`; omit empty ones.
3. Finish the current immediate subtask cleanly, then yield. Do not interrupt mid-edit or start new work.
4. The hook appends the verified `## Git & Workspace Snapshot` automatically; do not list git state yourself.

## `<AUTO-HANDOFF-SUCCESSOR>`

Resume immediately from `## Exact Next Step` in the provided handoff. Do not re-ask, re-plan, or repeat completed work.

## `<AUTO-HANDOFF-SAVED>`

Yield immediately with one short confirmation. Make no further tool calls and do not start or resume work.

## `<AUTO-HANDOFF-REHYDRATE>`

Resume immediately from `## Exact Next Step` in the restored handoff. Do not repeat completed work, re-ask for context, or re-read the handoff unnecessarily.

If the user explicitly gave a brand-new unrelated request, prioritize that request and treat the handoff as reference only.
