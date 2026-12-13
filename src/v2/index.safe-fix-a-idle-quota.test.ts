import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

const LOG_SALT = "IndexSafeFixAIdleQuotaTest"
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_idlequota"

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

const QUOTA_IDLE = {
	outcome: "failed",
	error: {
		type: "provider.free-limit",
		message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
		status: 429,
		response: { body: JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }) },
	},
}

describe("v2 safe fix A: drain-level quota surfaced as session.idle outcome=failed", () => {
	test("idle+provider.free-limit arms the quota ladder, NOT stall recovery", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv(QUOTA_IDLE))
		await wait(300)
		// quota synthetic notice, no plain continue recovery
		expect(h.injected.some((i) => /Rate limited, retrying in/.test(i.text ?? ""))).toBe(true)
		expect(h.injected.some((i) => i.text === "continue" || /PROGRESS REPORT REQUIRED/.test(i.text ?? ""))).toBe(false)
		const logs = h.capture.lines
		expect(logs.some((l) => l.includes("rate limited") && l.includes("standing down"))).toBe(true)
		h.capture.stop(); h.cleanup?.()
	})

	test("the same failed idle twice is deduped (no second quota handling)", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv(QUOTA_IDLE)); await wait(150)
		h.stream.push(idleEv(QUOTA_IDLE)); await wait(200)
		const notices = h.injected.filter((i) => /Rate limited, retrying in/.test(i.text ?? ""))
		expect(notices.length).toBe(1)
		const logs = h.capture.lines
		expect(logs.filter((l) => l.includes("next attempt in")).length).toBe(1)
		h.capture.stop(); h.cleanup?.()
	})

	test("CONTROL: aborted idle outcome=failed is NOT quota", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv({ outcome: "failed", error: { type: "aborted", message: "step interrupted" } }))
		await wait(300)
		expect(h.injected.some((i) => /Rate limited/.test(i.text ?? ""))).toBe(false)
		h.capture.stop(); h.cleanup?.()
	})

	test("CONTROL: non-quota idle failure is NOT quota", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv({ outcome: "failed", error: { type: "provider.transport", message: "upstream returned 503 Service Unavailable" } }))
		await wait(300)
		expect(h.injected.some((i) => /Rate limited/.test(i.text ?? ""))).toBe(false)
		h.capture.stop(); h.cleanup?.()
	})

	test("CONTROL: MessageAbortedError idle outcome=failed is NOT quota", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv({ outcome: "failed", error: { type: "MessageAbortedError", message: "The running turn was stopped before OpenCode could send the next message." } }))
		await wait(300)
		expect(h.injected.some((i) => /Rate limited/.test(i.text ?? ""))).toBe(false)
		h.capture.stop(); h.cleanup?.()
	})

	test("CONTROL: quota text in a plain idle event (no outcome=failed) is NOT scanned", async () => {
		const h = await replay({ rateLimitCooldownsMs: [60_000] })
		h.stream.push(idleEv({})); await wait(150)
		h.stream.push(idleEv({ message: "Free usage limit reached" })); await wait(200) // no outcome=failed, no error
		expect(h.injected.some((i) => /Rate limited/.test(i.text ?? ""))).toBe(false)
		h.capture.stop(); h.cleanup?.()
	})
})
