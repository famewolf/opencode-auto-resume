# Local fork — rebase procedure

Upstream (`Mte90/opencode-auto-resume`) does not carry the interruption debug
log. After every rebase/merge with upstream, re-add that ONE local-only item.
Do not hand-edit `config/plugins/auto-resume/index.js` — it is a build artifact.

## 1. Rebase

```bash
cd /home/famewolf/projects/opencode/auto-resume-pr
git fetch origin
git rebase origin/master
```

Pause is in-memory upstream (`w.paused`, cleared on restart). The old disk-backed
marker is NOT wanted and was removed — do not re-add it.

## 2. LOCAL-ONLY patches (re-add after every rebase, in THIS order)

Both are idempotent. Order matters: the debug log hooks the instant-resume
function, so instant-resume must go first.

```bash
python3 patches/add_instant_resume.py          # one-shot continue on interruption
python3 patches/add_debug_log.py               # interruption debug log
python3 patches/add_instant_resume.py --check  # verify
python3 patches/add_debug_log.py --check       # verify
```

`add_instant_resume.py` adds the one-shot continue. Its ONLY trigger is the
`session.execution.interrupted` event (reason: user / shutdown / superseded /
inactivity). It is NOT wired to `step.failed`, transport errors, or any other
error path. It skips when the model already replied after the newest user
message (`hasAssistantReplySinceUser`) — opencode's own interruption-recovery
message counts as a reply, so the one-shot never overrides a resumed turn.

Three local tests (PR51 user-stop, `dead-stream` CONTROL, `user-rearm` CONTROL)
assert this local one-shot; upstream's "user stop is final" assertion does not
apply to this fork.

Both write to `~/.local/share/opencode/auto-resume-debug.log` / re-add the
one-shot. They stay OUT of any PR: upstream declined both. Do not push
`patches/` or any `arDebug(` / `AR_INSTANT_RESUME_PATCH` lines.

## 3. Build + deploy

```bash
bun run build
/home/famewolf/projects/opencode/config/bin/deploy-plugins auto-resume
sha256sum ~/.config/opencode/plugins/auto-resume/index.js dist/v2/index.js | cut -c1-16
```

## 4. Reload the host

Restart OpenChamber so the primary app picks up the bundle. `opencode2-serve` on
:4097 is a separate backend and is not sufficient.

3. **Policy-gate own-prompt shapes** (`src/recovery/shared.ts`, `OWN_PROMPT_SHAPES`):
   `/^BLOCKED by policy-gate:/` and `/^COMPLETION BLOCKED - bare TASK COMPLETE/`.
   These recognize this box's policy-gate correction messages so they do not
   read as genuine user turns (which would reset stall counters). LOCAL-ONLY:
   never send upstream — upstream has no policy-gate plugin. Re-add after rebase.
