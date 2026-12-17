# Local fork — do-not-upstream list + patch reapply procedure

## DO NOT UPSTREAM

These items are local-only for this box. Do not send them as PRs as-is, and do
not push `patches/` or generated cache. If upstream work is ever needed, submit
only a separate clean v2 fix on its own branch; none of the items below are PR
candidates in their current local form.

| Item | Where it lives | Why it stays local |
|---|---|---|
| One-shot instant continue | `patches/add_instant_resume.py`; `AR_INSTANT_RESUME_PATCH`, `instantResumeAfterNonUserInterrupt`, `instantInterruptResumeFired` | Local interruption behavior. Only trigger: `session.execution.interrupted` with reason user / shutdown / superseded / inactivity / undefined. Upstream's "user stop is final" semantics differ. |
| Interruption debug log (scripted part) | `patches/add_debug_log.py`; `AR_DEBUG_PATCH:v2`, `arDebug` helper and instant-resume guard/entry/inject/event call sites | Diagnostic logging to `~/.local/share/opencode/auto-resume-debug.log`. Upstream does not carry it. |
| Counter instrumentation (branch source) | `arDebug` / `arSkip` / `watchId` lines in `src/v2/index.ts`: `WATCH-NEW/DROP`, `LATCH-SET/CLEAR`, `RESET-*`, `RECONCILE`, `CLAIM` | Diagnostic only; explains retry-counter movement after cleanup/reload. No behavior change. The patch scripts do **not** recreate all of it — verify markers after a sync. |
| ACP compression-tail handling | `isCompressionNotice()` + the `inspectOnIdle` compression-tail branch (`8074ae3`) | ACP fold notices are this box's harness behavior. Upstream does not run billion-context/ACP and does not emit these notices. |
| Policy-gate own-prompt shapes | `src/recovery/shared.ts`, last `OWN_PROMPT_SHAPES` entries: `/^BLOCKED by policy-gate:/`, `/^COMPLETION BLOCKED - bare TASK COMPLETE/` | Recognize this box's policy-gate correction messages so they do not read as genuine user turns. Upstream has no policy-gate plugin. Keep them last so upstream's positional shape contract still indexes correctly. |
| Own-message walk-back rewrite | `noteInboundUserMessage` loop in `src/v2/index.ts` | Supports the local instant-resume: our newest injected prompt must not hide the genuine user message behind it. Upstream instead stops on the newest message and re-classifies with `ownBy*` checks. Do not send separately. |
| `patches/` + `__pycache__` | this directory | Local tooling and generated cache. Never push generated cache. |

Already upstream / no action: `302c46e` (PRs #56–#59) and `cfbcc9b` enhanced
notices (`5d52225`). Comment-wording-only differences are not upstream items.

Pause is in-memory upstream (`w.paused`, cleared on restart). The old
disk-backed marker is NOT wanted and was removed — do not re-add it.

## Current sync + reapply procedure

Verified 2026-12-17 against upstream `d131358`: both patch scripts pass
`--check` on the branch and apply + `--check` cleanly on a fresh
`upstream/HEAD` worktree. `add_debug_log.py` anchors were refreshed for
`d131358` in commit `52b889c`.

Order matters: the debug log hooks the instant-resume function, so
instant-resume goes first. Both scripts are idempotent.

```bash
cd /home/famewolf/projects/opencode/auto-resume-pr
git fetch upstream
git switch local-patches
git merge upstream/HEAD        # resolve conflicts; take v2-scope changes only
python3 patches/add_instant_resume.py
python3 patches/add_debug_log.py
python3 patches/add_instant_resume.py --check
python3 patches/add_debug_log.py --check
```

`add_instant_resume.py` adds the one-shot continue. Its ONLY trigger is the
`session.execution.interrupted` event (reason: user / shutdown / superseded /
inactivity / undefined). It is NOT wired to `step.failed`, transport errors, or
any other error path. It skips when the model already replied after the newest
user message (`hasAssistantReplySinceUser`) — opencode's own
interruption-recovery message counts as a reply, so the one-shot never
overrides a resumed turn.

Three local tests (PR51 user-stop, `dead-stream` CONTROL, `user-rearm` CONTROL)
assert this local one-shot; upstream's "user stop is final" assertion does not
apply to this fork.

If a sync dropped manual local items, re-add and verify them explicitly:
ACP compression-tail branch, policy-gate shapes (last), own-message walk-back,
and counter instrumentation markers (`counter WATCH-NEW`, `counter LATCH-SET`).

## Build + deploy

```bash
bun run test
/home/famewolf/projects/opencode/config/bin/deploy-plugins auto-resume
sha256sum ~/.config/opencode/plugins/auto-resume/index.js dist/v2/index.js | cut -c1-16
```

`deploy-plugins` verifies the bundle parses, checks required markers, and
atomically replaces the live file; the opencode server hot-reloads the plugin.
Do not restart `opencode2-serve` (:4097) for this — it is a separate backend.
Do not hand-edit `config/plugins/auto-resume/index.js`; it is a build artifact.
