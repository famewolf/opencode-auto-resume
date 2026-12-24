import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// I2b regression (2026-12-24 audit): after two failures (#1, #2) a genuine
// user message starts a new episode; the next failure must read #1, never
// adopt the pre-read durable record (written for the old episode) via the
// CLAIM reconcile. The record's `at` is newer than the message timestamp
// (it was written by the #2 sync), so only the resetAt gate rejects it.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_i2b_probe"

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
const FAIL = { error: { type: "provider.invalid-request", message: "streaming error" } }

async function setup(scope: string, historyRef: { current: any[] }, storage: any): Promise<any> {
	const injected: Array<{ text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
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

describe("I2b: stale durable record after genuine reset", () => {
	test("genuine user message resets episode: next failure reads #1, not adopted #3", async () => {
		const kv = new Map<string, any>()
		const storage = {
			get: async (k: string) => kv.get(k) ?? null,
			set: async (k: string, v: any) => { kv.set(k, v) },
			remove: async (k: string) => { kv.delete(k) },
		}
		const historyRef = { current: [] as any[] }
		const h = await setup("i2b-stale-reconcile", historyRef, storage)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 2)
			// Genuine user message arrives between episodes. Seed the durable
			// record as the old episode's #2 sync (its `at` postdates the
			// message, exactly as in production), and do NOT push
			// execution.started first: the reset must happen inside the
			// claim, after the pre-read snapshot.
			historyRef.current = [
				{ role: "user", id: "msg_user_new", time: { created: Date.now() }, content: [{ type: "text", text: "please continue the work" }] },
			]
			kv.set(`resume-counters/${SID}`, {
				v: 1, workRetries: 2, resumeAttempts: 0, lifetimeContinues: 0, episodeRefires: 0, at: Date.now(),
			})
			// Let the #2 recovery settle (w.recovering clears) so the third
			// failure reaches the claim instead of hitting the recover guard.
			await wait(150)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 3)
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			console.log("RETRIES(i2b):", JSON.stringify(retries))
			expect(retries.slice(0, 3)).toEqual([1, 2, 1])
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})
})

async function waitFor(what: () => boolean, budgetMs = 3000): Promise<boolean> {
	const deadline = Date.now() + budgetMs
	while (!what()) {
		if (Date.now() > deadline) return false
		await wait(10)
	}
	return true
}
