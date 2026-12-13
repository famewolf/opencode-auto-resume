#!/usr/bin/env python3
"""Re-appliable one-time continue on interruption for the local auto-resume fork.

Upstream (v1.2.11) has SAFE_EMPTY_IDLE_PROMPT but does NOT have the one-shot
instant-resume-after-interruption feature. Run this after every rebase/merge.
Idempotent: a second run is a no-op. Edits SOURCE ONLY.

TRIGGER: exactly one call site -- the `session.execution.interrupted` event.
It is NOT used for step.failed, transport errors, or any other error path.
The reason allowlist is user / shutdown / superseded / inactivity.

Usage:
  python3 patches/add_instant_resume.py            # apply (safe to re-run)
  python3 patches/add_instant_resume.py --check    # verify applied
  python3 patches/add_instant_resume.py --repo DIR # patch another checkout
"""

import argparse
import os
import sys

SENTINEL = "// --- AR_INSTANT_RESUME_PATCH:v2 START (local fork only) ---"
END = "// --- AR_INSTANT_RESUME_PATCH:v2 END ---"

FIRED_HELPER = [
    SENTINEL,
    "/** Process-wide one-shot for instant resume after an interruption. Shared",
    " * across plugin INSTANCES so a reload storm cannot fire one nudge per instance. */",
    'const INSTANT_FIRED_KEY = "__auto_resume_instant_fired__"',
    "/** sid -> wall-clock when the one-shot fired; re-arm only on a newer user message. */",
    "function firedSet(): Map<string, number> {",
    "\tconst g = globalThis as unknown as Record<string, Map<string, number> | undefined>",
    "\tif (!(g[INSTANT_FIRED_KEY] instanceof Map)) g[INSTANT_FIRED_KEY] = new Map<string, number>()",
    "\treturn g[INSTANT_FIRED_KEY]!",
    "}",
    END,
]

FUNC = r'''		async function instantResumeAfterNonUserInterrupt(sid: string, reason: string, interruptedAt: number): Promise<void> {
			if (reason !== "shutdown" && reason !== "superseded" && reason !== "inactivity" && reason !== "user" && reason !== undefined) return
			const w = ensureWatch(sid)
			// Refresh from history FIRST so a genuine new user message (new
			// episode / model work since the last nudge) re-arms the one-shot
			// before we test it. A second bare stop has no new message and stays
			// fired — stop twice and it stays stopped.
			if (reason === "user") await new Promise((resolve) => setTimeout(resolve, 200))
			const messages = await loadMessages(sid)
			noteInboundUserMessage(sid, w, messages)
			const sharedFired = firedSet()
			if (w.instantInterruptResumeFired || sharedFired.has(sid)) return
			if ((reason !== "user" && reason !== undefined && w.userCancelled) || w.gaveUp || w.permissionPending || w.failureLoopLatched) return
			if (w.completionSignaled || w.completionHard) return
			if (w.recovering) return
			{
				const kind = lockKind(w)
				if (kind) {
					dbg(`${short(sid)} locked (${kind}) — refusing instant resume after interruption`)
					return
				}
			}
			if (w.compacting || selfAbortActive(w)) return
			// Only opencode's OWN interruption-recovery message means the turn
			// already resumed. A genuine user message followed by a normal
			// answer must NOT suppress the one-shot (Echo Bluetooth session,
			// 2026-11-29 21:44Z): the next stop still needs a continue.
			let newestUserText: string | undefined
			for (let i = messages.length - 1; i >= 0; i--) {
				const m = messages[i] as { role?: unknown; type?: unknown } | null | undefined
				if (m && typeof m === "object" && msgRole(m) === "user") {
					newestUserText = messageTextOf(m)
					break
				}
			}
			if (isSyntheticInterrupt(newestUserText)) return
			if ((reason !== "user" && reason !== undefined && w.userCancelled) || w.lastGenuineUserAt >= interruptedAt) return
			if (reason === "user" || reason === undefined) {
				w.userCancelled = false
				w.userCancelledAt = 0
				markIdle(sid)
			}
			if (isWaitingOnUser(sid, w, messages)) return
			// A turn that ended with a completion claim is done, not interrupted
			// mid-work — never restart it. Check the literal last line explicitly
			// so a trailing TASK COMPLETE cannot slip through the pattern check.
			const tail = w.lastAssistantText || lastAssistantTextFrom(messages)
			if (tail && turnEndsWithCompletionClaim(tail)) return
			const lastLine = stripBoundaryMarkers(tail).split("\n").map((l) => l.trim()).filter((l) => l.length > 0).pop() ?? ""
			if (/\btask\s+complete(d)?\b[.!]*$/i.test(lastLine)) return
			// Budget: this instant continue is the episode's first, so it counts
			// toward the shared loop window and lifetime cap like any other.
			if (continuesInWindow(w) >= baseLoopMaxContinues || lifetimeExhausted(sid, w)) return
			w.instantInterruptResumeFired = true
			firedSet().set(sid, Date.now())
			recordContinue(sid)
			syncCounters(sid, w)
			log("info", `${short(sid)} instant resume after interruption (${reason}) — one-shot before stall timeout`)
			const ok = await injectOnce(sid, opts.continuePrompt ?? SAFE_EMPTY_IDLE_PROMPT, "interruption — instant resume")
			if (ok) {
				if (reason === "user" || reason === undefined) {
					w.userCancelled = false
					w.userCancelledAt = 0
				}
				touch(sid)
				markBusy(sid)
			}
		}'''


def die(msg):
    print("add_instant_resume: " + msg, file=sys.stderr)
    sys.exit(1)


def find_one(lines, needle, start=0):
    hits = [i for i in range(start, len(lines)) if needle in lines[i]]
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
    has_func = any("instantResumeAfterNonUserInterrupt" in line for line in lines)
    if args.check:
        ok = applied and has_func and any("function firedSet" in l for l in lines) and any("instantInterruptResumeFired" in l for l in lines)
        if not ok:
            die("instant-resume patch not fully applied")
        print("OK: one-time continue on interruption applied (single trigger: session.execution.interrupted)")
        return
    if applied:
        print("already applied; no change")
        return
    if has_func:
        die("instantResumeAfterNonUserInterrupt found without sentinel — partial state, restore clean upstream source first")

    # upstream must reuse SAFE_EMPTY_IDLE_PROMPT
    find_one(lines, "const SAFE_EMPTY_IDLE_PROMPT =")

    inserts = []

    # 1) SessionWatch field + init (only if not already present)
    if not any("instantInterruptResumeFired" in l for l in lines):
        init_idx = find_one(lines, "emptyIdleNudged: false,")
        inserts.append((init_idx + 1, "\t\t\t\t\tinstantInterruptResumeFired: false,"))

    # 2) firedSet helper before singletonRegistry
    f_idx = find_one(lines, "function singletonRegistry(scope?: string)")
    inserts.append((f_idx, FIRED_HELPER))

    # 3) the function before the "True when any assistant message exists" helper comment
    fn_anchor = find_one(lines, "True when any assistant message exists after the newest user message")
    c_start = fn_anchor
    while c_start > 0 and "/**" not in lines[c_start]:
        c_start -= 1
    inserts.append((c_start, FUNC.split("\n")))

    # 4) reset in noteInboundUserMessage after the resumeAttempts=0 that is followed by providerRetryAt=0
    r_idx = find_one(lines, "w.providerRetryAt = 0")
    if "w.resumeAttempts = 0" not in "\n".join(lines[max(0, r_idx - 4):r_idx]):
        die("providerRetryAt anchor not near resumeAttempts reset — upstream changed, aborting")
    inserts.append((r_idx, [
        "\t\t\t\tw.instantInterruptResumeFired = false",
        "\t\t\t\tconst firedAt = firedSet().get(sid)",
        "\t\t\t\tif (firedAt === undefined || (typeof latest.at === \"number\" && latest.at > firedAt)) firedSet().delete(sid)",
    ]))

    # 5) event hook inside session.execution.interrupted handler.
    #    Insert AFTER the `w.recovering = false` line that follows the `mine` guard.
    ev_idx = find_one(lines, 'const reason = typeof ev.data?.reason === "string"')
    rec_idxs = [i for i in range(ev_idx, min(ev_idx + 20, len(lines)))
                if lines[i].strip() == "w.recovering = false"]
    if not rec_idxs:
        die("could not find interrupted handler `w.recovering = false` — upstream changed, aborting")
    g_idx = rec_idxs[0]
    inserts.append((g_idx + 1, [
        "\t\t\t\t\t// A non-user interruption (shutdown/superseded/inactivity) must",
        "\t\t\t\t\t// not leave the session sitting idle for the whole stall timeout.",
        "\t\t\t\t\t// Fire one immediate, fully-guarded continue before that wait.",
        "\t\t\t\t\tif (!mine && (!w.userCancelled || reason === \"user\" || reason === undefined)) {",
        "\t\t\t\t\t\tvoid instantResumeAfterNonUserInterrupt(sid, reason, Date.now())",
        "\t\t\t\t\t}",
    ]))

    # apply bottom-up
    for idx, block in sorted(inserts, key=lambda x: x[0], reverse=True):
        if isinstance(block, str):
            block = [block]
        lines[idx:idx] = block

    with open(src, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")

    chk = open(src, encoding="utf-8").read()
    if SENTINEL not in chk or chk.count("instantResumeAfterNonUserInterrupt") < 2:
        die("post-write verification failed")
    print(f"patched {src}: one-time continue on interruption")
    print("trigger: session.execution.interrupted ONLY (reason: user/shutdown/superseded/inactivity)")
    print("next: python3 patches/add_debug_log.py && bun run build && config/bin/deploy-plugins auto-resume")


if __name__ == "__main__":
    main()
