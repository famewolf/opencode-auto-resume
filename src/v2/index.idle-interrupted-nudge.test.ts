import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

const LOG_SALT = "IndexIdleInterruptedNudgeTest"
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_idleinterrupted"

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

const userTurn = () => ({ type: "user", id: "msg_u0", time: { created: Date.now() - 60 * 60_000 }, content: [{ type: "text", text: "do the thing" }] })
const OPTIONS = { chunkTimeoutMs: 600_000, toolTextCheckDelayMs: 0, checkIntervalMs: 20, gracePeriodMs: 0, warmupMs: 0, baseBackoffMs: 1, maxBackoffMs: 2, injectIntervalMs: 0, debug: true }

async function replay(opts: Record<string, unknown> = {}) {
	const injected: Array<{ text?: string; resume?: boolean; synth?: boolean }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: { ...OPTIONS, ...opts, registryScope: LOG_SALT },
		session: {
			context: async () => [userTurn()],
			active: async () => ({}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => { injected.push({ text: a?.text, resume: a?.resume, synth: true }); return {} },
			prompt: async (a: any) => { injected.push({ text: a?.text }); return {} },
		},
		client: { session: { get: async () => ({ data: {} }) } },
	}
	const cleanup = await (plugin as any).setup(ctx)
	return { injected, stream, capture, cleanup }
}

const idleEv = (data: Record<string, unknown>) => ({ type: "session.idle", data: { sessionID: SID, ...data } })
const INTERRUPTED = (at: number) => ({ outcome: "interrupted", time: { created: at } })
const isIdleContinue = (i: { text?: string }) => (i.text ?? "").startsWith("continue\nAutomatic idle notice")

describe("v2: idle outcome=interrupted must not double-inject the idle continue", () => {
	test("an empty idle already injects exactly one continue", async () => {
		const h = await replay()
		h.stream.push(idleEv({}))
		await wait(300)
		expect(h.injected.filter(isIdleContinue)).toHaveLength(1)
		h.capture.stop(); h.cleanup?.()
	})

	test("interrupted idle injects the same single continue (no extra)", async () => {
		const h = await replay()
		h.stream.push(idleEv(INTERRUPTED(2_000_001)))
		await wait(400)
		expect(h.injected.filter(isIdleContinue)).toHaveLength(1)
		h.capture.stop(); h.cleanup?.()
	})

	test("the same interrupted idle twice stays one continue", async () => {
		const h = await replay()
		h.stream.push(idleEv(INTERRUPTED(2_000_002))); await wait(300)
		h.stream.push(idleEv(INTERRUPTED(2_000_002))); await wait(300)
		expect(h.injected.filter(isIdleContinue)).toHaveLength(1)
		h.capture.stop(); h.cleanup?.()
	})

	test("CONTROL: quota idle failure arms quota and never the idle continue", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv({ outcome: "failed", time: { created: 2_000_003 }, error: { type: "provider.free-limit", message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.", status: 429 } }))
		await wait(300)
		expect(h.injected.filter(isIdleContinue)).toHaveLength(0)
		expect(h.injected.some((i) => /Rate limited, retrying in/.test(i.text ?? ""))).toBe(true)
		h.capture.stop(); h.cleanup?.()
	})

})
