import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

/**
 * Regression: a turn that ends on an ACP compression notice.
 *
 * ses_d9760afa (2026-12-12): the ACP plugin folded the conversation into block
 * summaries, the block notice became the newest assistant text, and the turn
 * ended right after it. Every idle heuristic judged the notice (not model
 * output) and found nothing to continue on, so auto-resume stayed silent until
 * the user typed. The notice means the turn was cut mid-work: nudge instead.
 */

const LOG_SALT = "IndexCompressionTailTest"
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_compression_tail"
const OLD_USER_MS = 30 * 60_000

const COMPRESSION_TEXT =
	"📦 [ACP] Compressed m00128–m00129, m00131–m00132 → 9 block(s), ~23078 tokens saved.] folded at 2026-12-12 05:09:35"

type Injected = { kind: string; text?: string; description?: string }

function makeEventStream() {
	const queue: any[] = []
	const waiters: ((ev: any) => void)[] = []
	let closed = false
	const stream = {
		push(ev: any) {
			if (waiters.length) waiters.shift()!(ev)
			else queue.push(ev)
		},
		close() {
			closed = true
			while (waiters.length) waiters.shift()!(null)
		},
		subscribe: () => stream,
		[Symbol.asyncIterator]() {
			return {
				next: () =>
					new Promise((resolve) => {
						if (queue.length) return resolve({ value: queue.shift(), done: false })
						if (closed) return resolve({ value: undefined, done: true })
						waiters.push((ev) =>
							resolve(ev === null ? { value: undefined, done: true } : { value: ev, done: false }),
						)
					}),
				return: () => {
					closed = true
					return Promise.resolve({ value: undefined, done: true })
				},
			}
		},
	}
	return stream
}

const textPart = (t: string) => ({ type: "text", text: t })

const oldUserTurn = () => ({
	type: "user",
	id: "msg_u0",
	time: { created: Date.now() - OLD_USER_MS },
	content: [textPart("go ahead")],
})

function assistantTurn(text: string) {
	return { type: "assistant", id: "msg_a1", time: { created: Date.now() - 60_000 }, content: [textPart(text)] }
}

const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID: SID, ...data } })

function turnEvents(text: string) {
	return [
		ev("session.execution.started"),
		ev("session.text.delta", { messageID: "msg_a1", delta: text }),
		ev("session.text.ended", { messageID: "msg_a1" }),
		ev("session.idle"),
	]
}

async function replay(opts: { messages: any[]; events: any[] }): Promise<Injected[]> {
	const injected: Injected[] = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const ctx: any = {
		event: stream,
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		options: { registryScope: LOG_SALT, toolTextCheckDelayMs: 0 },
		session: {
			context: async () => opts.messages,
			active: async () => ({}),
			synthetic: async (a: any) => {
				injected.push({ kind: "synthetic", ...a })
				return {}
			},
			prompt: async (a: any) => {
				injected.push({ kind: "prompt", ...a })
				return {}
			},
		},
	}
	const cleanup = await (plugin as any).setup(ctx)
	for (const e of opts.events) {
		stream.push(e)
		await wait(10)
	}
	await wait(500)
	;(cleanup as (() => void) | undefined)?.()
	capture.stop()
	return injected
}

describe("v2: turn ends on an ACP compression notice", () => {
	test("CONTROL: unmatched plain tail -> silent (the bug surface)", async () => {
		const injected = await replay({
			messages: [oldUserTurn(), assistantTurn("here is where things stand")],
			events: turnEvents("here is where things stand"),
		})
		expect(injected).toEqual([])
	})

	test("FIX: compression notice tail -> continue nudge", async () => {
		const injected = await replay({
			messages: [oldUserTurn(), assistantTurn(COMPRESSION_TEXT)],
			events: turnEvents(COMPRESSION_TEXT),
		})
		expect(injected.length).toBeGreaterThan(0)
		expect(injected[0].kind).toBe("synthetic")
	})

	// ses_d7165ca9 (2026-12-19): user prompt 3m49s old when the compress
	// idle landed — inside the 5-minute activity window, so the stand-down
	// (checked first) swallowed the notice and the deferred recheck fired
	// while the next step was busy and was dropped. The prompt was already
	// answered (the compress ran on it); recent != pending.
	test("FIX2: compression notice with a recently-active (already answered) user -> nudge", async () => {
		const injected = await replay({
			messages: [
				{ ...oldUserTurn(), time: { created: Date.now() - 60_000 } },
				assistantTurn(COMPRESSION_TEXT),
			],
			events: turnEvents(COMPRESSION_TEXT),
		})
		expect(injected.length).toBeGreaterThan(0)
		expect(injected[0].kind).toBe("synthetic")
	})

	test("FIX3: compression no-op notice -> nudge", async () => {
		const NOOP_TEXT =
			"📦 [ACP] Compression no-op: nothing was folded and nothing failed — Range m00001..m00035 folded nothing. Continue your current task."
		const injected = await replay({
			messages: [oldUserTurn(), assistantTurn(NOOP_TEXT)],
			events: turnEvents(NOOP_TEXT),
		})
		expect(injected.length).toBeGreaterThan(0)
		expect(injected[0].kind).toBe("synthetic")
	})

	test("GUARD: compression notice with a trailing user message -> silent (user already replied)", async () => {
		const injected = await replay({
			messages: [
				assistantTurn(COMPRESSION_TEXT),
				{ ...oldUserTurn(), id: "msg_u1", time: { created: Date.now() - 5_000 } },
			],
			events: turnEvents(COMPRESSION_TEXT),
		})
		expect(injected).toEqual([])
	})
})
