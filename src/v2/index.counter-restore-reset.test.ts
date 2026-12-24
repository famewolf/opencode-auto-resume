import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// Two counter-invariant regressions from the 2026-12-22/23 audit:
//  I1 (ses_d60e00b6): a durable record written between a genuine user
//    message and the claim's reset was adopted by the reconcile, so the
//    first nudge of the new episode read retry #3. The reset boundary
//    must be the reset execution time, not the message time.
//  I2 (ses_d60ac27a1): after a reload restored workRetries=1, a fresh
//    watch re-ran the episode reset on the same old user message and
//    zeroed it, so the next claim read #1 again. The durable record now
//    carries the last user message it was reset against, so restore
//    dedups the history scan instead of re-resetting.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_counter_restore_probe"

function makeEventStream() {
	const queue: any[] = []
	const waiters: ((ev: any) => void)[] = []
	let closed = false
	const stream = {
		push(ev: any) { if (waiters.length) waiters.shift()!(ev); else queue.push(ev) },
		close() { closed = true; while (waiters.length) waiters.shift()!(null) },
		subscribe: () => stream,
		[Symbol.asyncIterator]() {
			return {
				next: () => new Promise((resolve) => {
					if (queue.length) return resolve({ value: queue.shift(), done: false })
					if (closed) return resolve({ value: undefined, done: true })
					waiters.push((ev) => resolve(ev === null ? { value: undefined, done: true } : { value: ev, done: false }))
				}),
				return: () => { closed = true; return Promise.resolve({ value: undefined, done: true }) },
			}
		},
	}
	return stream
}

const ev = (type: string, sid: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID: sid, ...data } })
const retryOf = (t?: string) => { const m = /retry #(\d+)/.exec(t ?? ""); return m ? Number(m[1]) : null }

async function waitFor(what: () => boolean, budgetMs = 4000): Promise<boolean> {
	const deadline = Date.now() + budgetMs
	while (Date.now() < deadline) { if (what()) return true; await wait(10) }
	return what()
}

async function setup(scope: string, historyRef: { current: any[] }, kv: Map<string, any>, shareWatchState = true): Promise<any> {
	const injected: Array<{ text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const storage = {
		get: async (k: string) => kv.get(k) ?? null,
		set: async (k: string, v: any) => { kv.set(k, v) },
		remove: async (k: string) => { kv.delete(k) },
	}
	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			registryScope: scope,
			chunkTimeoutMs: 600_000,
			toolTextCheckDelayMs: 0,
			checkIntervalMs: 600_000,
			gracePeriodMs: 0,
			warmupMs: 0,
			baseBackoffMs: 1,
			maxBackoffMs: 2,
			maxRetries: 3,
			loopMaxContinues: 99,
			injectIntervalMs: 0,
			subagentWaitMs: 40,
			shareWatchState,
			debug: true,
		},
		session: {
			context: async () => historyRef.current,
			active: async () => ({}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => (injected.push({ text: a?.text }), {}),
			prompt: async (a: any) => (injected.push({ text: a?.text }), {}),
		},
		client: {
			session: {
				get: async ({ path }: any) => ({ data: { id: path?.id } }),
				list: async () => ({ data: [{ id: SID }] }),
				message: { list: async () => historyRef.current },
			},
		},
		storage,
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}
	const cleanup = await (plugin as any).setup(ctx)
	await wait(50)
	return { injected, cleanup, capture, streamRef: stream }
}

const FAIL = { error: { type: "provider.invalid-request", message: "streaming error" } }

describe("counter restore/reset invariants", () => {
	test("I1: record written after the user message but before the reset does not resurrect the count", async () => {
		const kv = new Map<string, any>()
		const historyRef = { current: [] as any[] }
		const h = await setup("counter-i1", historyRef, kv)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			expect(retryOf(h.injected[0].text)).toBe(1)
			// Genuine user message, then a stale high record written after it
			// (as a concurrent claim would), then the next stall.
			historyRef.current = [
				{ role: "user", id: "msg_user_1", time: { created: Date.now() - 1000 }, content: [{ type: "text", text: "continue" }] },
			]
			kv.set(`resume-counters/${SID}`, { v: 1, at: Date.now(), workRetries: 2, resumeAttempts: 0, lifetimeContinues: 0, episodeRefires: 0 })
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 2)
			expect(retryOf(h.injected[1].text)).toBe(1)
		} finally { h.cleanup?.(); h.capture.stop() }
	})

	test("I2: reload restore survives a history scan of the same old user message", async () => {
		const kv = new Map<string, any>()
		const historyRef = { current: [] as any[] }
		const scope = "counter-i2-reload"
		const h1 = await setup(scope, historyRef, kv)
		try {
			h1.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h1.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h1.injected.length >= 1)
			expect(retryOf(h1.injected[0].text)).toBe(1)
			// User message from before the claim; the record (workRetries=1)
			// is newer and names this message as already reset against, so
			// restore dedups the history scan instead of re-resetting.
			historyRef.current = [
				{ role: "user", id: "msg_user_old", time: { created: Date.now() - 5000 }, content: [{ type: "text", text: "keep going" }] },
			]
			kv.set(`resume-counters/${SID}`, { v: 1, at: Date.now(), workRetries: 1, resumeAttempts: 0, lifetimeContinues: 0, episodeRefires: 0, lastUserMessageId: "msg_user_old" })
		} finally { h1.cleanup?.(); h1.capture.stop() }
		// Reload: restore brings workRetries=1 back; the history scan must
		// not reset it on the pre-record message.
		// Fresh watch (production WATCH-NEW shape): restore must run from kv.
		const h2 = await setup(scope, historyRef, kv, false)
		try {
			h2.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h2.injected.length >= 1)
			expect(retryOf(h2.injected[0].text)).toBe(2)
		} finally { h2.cleanup?.(); h2.capture.stop() }
	})
})
