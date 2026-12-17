#!/usr/bin/env python3
"""Re-appliable interruption debug log for the local auto-resume fork.

Upstream does not want this logging in its tree, so it lives here as a patch
script: run it after every rebase/merge with upstream. It is idempotent — a
second run is a no-op. It edits SOURCE ONLY; deploy with config/bin/deploy-plugins.

Log target: ~/.local/share/opencode/auto-resume-debug.log
  tail -f ~/.local/share/opencode/auto-resume-debug.log

Usage:
  python3 patches/add_debug_log.py            # apply (safe to re-run)
  python3 patches/add_debug_log.py --check    # verify it is applied
  python3 patches/add_debug_log.py --repo DIR # patch another checkout
"""

import argparse
import os
import sys

SENTINEL = "// --- AR_DEBUG_PATCH:v2 START (local fork only; re-apply after rebase) ---"
END = "// --- AR_DEBUG_PATCH:v2 END ---"
FUNC_SIG = (
    "async function instantResumeAfterNonUserInterrupt(sid: string, "
    "reason: string, interruptedAt: number): Promise<void> {"
)

HELPER = [
    SENTINEL,
    'const AR_DEBUG_LOG = `${process.env.HOME ?? ""}/.local/share/opencode/auto-resume-debug.log`',
    "const arDebug = (msg: string) => {",
    "\ttry {",
    '\t\tappendFileSync(AR_DEBUG_LOG, `${new Date().toISOString()} ${msg}\\n`, "utf8")',
    "\t} catch {}",
    "}",
    END,
]

# insert a log line BEFORE the guard; never rewrite the guard itself.
# (anchor line, log line)
GUARDS = [
    (
        'if (reason !== "shutdown" && reason !== "superseded" && reason !== "inactivity" && reason !== "user" && reason !== undefined) return',
        'arDebug(`instantResume SKIP reason=${JSON.stringify(reason)} not in allowlist`)',
    ),
    (
        "if (w.instantInterruptResumeFired || sharedFired.has(sid)) return",
        "arDebug(`instantResume SKIP one-shot already fired sid=${short(sid)}`)",
    ),
    (
        'if ((reason !== "user" && reason !== undefined && w.userCancelled) || w.gaveUp || w.permissionPending || w.failureLoopLatched) return',
        "arDebug(`instantResume SKIP latch sid=${short(sid)} userCancelled=${w.userCancelled} gaveUp=${w.gaveUp} permissionPending=${w.permissionPending} failureLoopLatched=${w.failureLoopLatched}`)",
    ),
    (
        "if (w.completionSignaled || w.completionHard) return",
        "arDebug(`instantResume SKIP completion sid=${short(sid)} signaled=${w.completionSignaled} hard=${w.completionHard}`)",
    ),
    (
        "if (w.recovering) return",
        "arDebug(`instantResume SKIP recovering sid=${short(sid)} reason=${JSON.stringify(reason)}`)",
    ),
    (
        "if (w.compacting || selfAbortActive(w)) return",
        "arDebug(`instantResume SKIP compacting/selfAbort sid=${short(sid)} compacting=${w.compacting}`)",
    ),
    (
        "if (isSyntheticInterrupt(newestUserText)) return",
        "arDebug(`instantResume SKIP syntheticRecovery sid=${short(sid)}`)",
    ),
    (
        'if ((reason !== "user" && reason !== undefined && w.userCancelled) || w.lastGenuineUserAt >= interruptedAt) return',
        "arDebug(`instantResume SKIP takeover sid=${short(sid)} userCancelled=${w.userCancelled} lastGenuineUserAt=${w.lastGenuineUserAt} interruptedAt=${interruptedAt}`)",
    ),
    (
        "if (isWaitingOnUser(sid, w, messages)) return",
        "arDebug(`instantResume SKIP waitingOnUser sid=${short(sid)}`)",
    ),
    (
        "if (tail && turnEndsWithCompletionClaim(tail)) return",
        "arDebug(`instantResume SKIP completionClaimTail sid=${short(sid)}`)",
    ),
    (
        r'if (/\btask\s+complete(d)?\b[.!]*$/i.test(lastLine)) return',
        "arDebug(`instantResume SKIP taskCompleteLastLine sid=${short(sid)}`)",
    ),
    (
        "if (continuesInWindow(w) >= baseLoopMaxContinues || lifetimeExhausted(sid, w)) return",
        "arDebug(`instantResume SKIP budget sid=${short(sid)} continues=${continuesInWindow(w)}`)",
    ),
]

ENTRY_AFTER = "const w = ensureWatch(sid)"
ENTRY_LOG = (
    "arDebug(`instantResume ENTER sid=${short(sid)} reason=${JSON.stringify(reason)} "
    "recovering=${w.recovering} userCancelled=${w.userCancelled} "
    "completionSignaled=${w.completionSignaled} completionHard=${w.completionHard} "
    "instantFired=${w.instantInterruptResumeFired}`)"
)
LOCK_ANCHOR = "locked (${kind}) — refusing instant resume after interruption"
LOCK_LOG = "arDebug(`instantResume SKIP lock sid=${short(sid)} kind=${kind}`)"
INJECT_ANCHOR = (
    'const ok = await injectOnce(sid, opts.continuePrompt ?? SAFE_EMPTY_IDLE_PROMPT, '
    '"interruption — instant resume")'
)
INJECT_LOG = "arDebug(`instantResume inject sid=${short(sid)} ok=${ok}`)"
EVENT_ANCHOR = 'if (!mine && (!w.userCancelled || reason === "user" || reason === undefined)) {'
EVENT_LOG = (
    "arDebug(`interrupt EVENT sid=${short(sid)} reason=${JSON.stringify(reason)} "
    "mine=${mine} userCancelled=${w.userCancelled} recovering=${w.recovering} "
    'willCall=${!mine && (!w.userCancelled || reason === "user" || reason === undefined)}`)'
)


def die(msg):
    print("add_debug_log: " + msg, file=sys.stderr)
    sys.exit(1)


def indent_of(line):
    return line[: len(line) - len(line.lstrip())]


def find_one(lines, anchor, start=0, end=None):
    end = len(lines) if end is None else end
    hits = [i for i in range(start, end) if lines[i].strip() == anchor]
    if len(hits) != 1:
        die(f"expected exactly one line matching {anchor!r}, found {len(hits)} — upstream changed, aborting")
    return hits[0]


def contains_one(lines, needle, start=0, end=None):
    end = len(lines) if end is None else end
    hits = [i for i in range(start, end) if needle in lines[i]]
    if len(hits) != 1:
        die(f"expected exactly one line containing {needle!r}, found {len(hits)} — upstream changed, aborting")
    return hits[0]


def main():
    ap = argparse.ArgumentParser()
    here = os.path.dirname(os.path.abspath(__file__))
    ap.add_argument("--repo", default=os.path.dirname(here))
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()

    src = os.path.join(args.repo, "src", "v2", "index.ts")
    if not os.path.isfile(src):
        die(f"no source at {src}")

    with open(src, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()

    applied = any(SENTINEL in line for line in lines)
    if args.check:
        calls = sum(line.count("arDebug(") for line in lines)
        if not applied or calls < 15:
            die(f"debug patch not fully applied (sentinel={applied}, arDebug calls={calls})")
        print(f"OK: debug patch v2 applied, {calls} log call sites -> ~/.local/share/opencode/auto-resume-debug.log")
        return

    if applied:
        calls = sum(line.count("arDebug(") for line in lines)
        print(f"already applied ({calls} log call sites); no change")
        return

    # strip any v1 patch left in the tree before applying v2
    v1 = [i for i, l in enumerate(lines) if "AR_DEBUG_PATCH:v1" in l]
    if v1:
        die("v1 debug patch found in source; restore clean source (git show refs/remotes/fork/pr54:src/v2/index.ts) first")

    fs_idx = contains_one(lines, 'from "node:fs"')
    if "appendFileSync" not in lines[fs_idx]:
        lines[fs_idx] = lines[fs_idx].replace("import {", "import { appendFileSync,", 1)
        print("re-added appendFileSync import")

    # event handler first (later in file) so earlier indices stay valid
    ev_idx = find_one(lines, EVENT_ANCHOR)
    lines.insert(ev_idx, indent_of(lines[ev_idx]) + EVENT_LOG)

    f_idx = find_one(lines, FUNC_SIG)
    hi = min(len(lines), f_idx + 80)

    # all edits are pure insertions; apply bottom-up
    inserts = []
    for anchor, log in GUARDS:
        idx = find_one(lines, anchor, f_idx, hi)
        inserts.append((idx, log))
    inserts.append((contains_one(lines, LOCK_ANCHOR, f_idx, hi), LOCK_LOG))
    inserts.append((find_one(lines, INJECT_ANCHOR, f_idx, hi) + 1, INJECT_LOG))
    inserts.append((find_one(lines, ENTRY_AFTER, f_idx, hi) + 1, ENTRY_LOG))

    for idx, log in sorted(inserts, key=lambda x: x[0], reverse=True):
        lines.insert(idx, indent_of(lines[idx]) + log)

    f_idx = find_one(lines, FUNC_SIG)
    ind = indent_of(lines[f_idx])
    lines[f_idx:f_idx] = [ind + h for h in HELPER]

    with open(src, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")

    calls = sum(line.count("arDebug(") for line in lines)
    if calls < 15 or sum(SENTINEL in line for line in lines) != 1:
        die(f"post-write verification failed (calls={calls})")
    print(f"patched {src}: {calls} log call sites")
    print("log: ~/.local/share/opencode/auto-resume-debug.log")
    print("next: bun run build && config/bin/deploy-plugins auto-resume")


if __name__ == "__main__":
    main()
