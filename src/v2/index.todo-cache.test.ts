import { describe, test, expect } from "bun:test"
import plugin, { normalizeTodoList, todosFromMessages } from "./index"
import { capturePluginLogs, waitForLogLine } from "./test-utils"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// targetedRecovery logs `${kind} detected — sending targeted prompt (N/max)`
// on every delivered reminder; (1/3) pins the first fire of an episode.
const FIRE_1 = "idle-open-todos detected — sending targeted prompt (1/3)"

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
						waiters.push((e) =>
							resolve(e === null ? { value: undefined, done: true } : { value: e, done: false })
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

const ev = (sid: string, type: string, data: Record<string, unknown> = {}) => ({
	type,
	data: { sessionID: sid, ...data },
})

const userMessage = (sid: string, text: string, at: number) => ({
	type: "user",
	id: `msg_u_${sid}_${at}`,
	time: { created: at },
	content: [{ type: "text", text }],
})

const assistantMessage = (sid: string, text: string, at: number) => ({
	type: "assistant",
	id: `msg_a_${sid}_${at}`,
	time: { created: at },
	content: [{ type: "text", text }],
	finish: "stop",
	tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
})

type Turn = {
	text: string
	userMessages?: Array<{ text: string; at: number }>
	/** Events pushed before this turn's lifecycle (tool calls, reverts). */
	pre?: Array<{ type: string; data?: Record<string, unknown> }>
	/** Poll until this log line appears before moving on. */
	waitFor?: string
	/** Poll until this many injections have landed before finishing. */
	waitForInjected?: number
	/** Sleep before this turn's events — lets an in-memory TTL expire. */
	settleMs?: number
}

async function replay(args: {
	sid: string
	turns: Turn[]
	/** Todo list the plugin storage mock serves for the session. */
	todos: unknown[]
	/** "service" simulates opencode serve --service: no client at all, storage starts empty and records plugin writes. */
	mode?: "service"
}): Promise<{ injected: string[]; store: Map<string, unknown> }> {
	const { sid, turns, todos, mode } = args
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const history: any[] = []
	const injected: string[] = []
	const store = new Map<string, unknown>()

	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			toolTextCheckDelayMs: 100,
			discoveryDelayMs: 100,
			injectIntervalMs: 50,
			debug: true,
			loopMaxContinues: 99,
			registryScope: "TodoCacheTest",
		},
		session: {
			context: async () => history,
			active: async () => ({}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => (injected.push(a?.text ?? ""), {}),
			prompt: async (a: any) => (injected.push(a?.text ?? ""), {}),
		},
		storage: (mode === "service"
			? {
					get: async (key: string) => store.get(key) ?? null,
					set: async (key: string, value: unknown) => {
						store.set(key, value)
					},
					remove: async (key: string) => {
						store.delete(key)
					},
				}
			: {
					get: async (key: string) => {
						if (key.startsWith("todos/")) {
							return { todos }
						}
						return { todos: [] }
					},
					set: async () => {},
					remove: async () => {},
				}),
		tool: { transform: async () => ({ dispose() {} }), list: async () => [] },
	}
	if (mode !== "service") {
		ctx.client = {
			session: {
				get: async () => ({ data: {} }),
				list: async () => ({ data: [] }),
			},
		}
	}

	let cleanup: (() => void) | undefined
	try {
		cleanup = await (plugin as any).setup(ctx)
		for (const turn of turns) {
			for (const m of turn.userMessages ?? []) history.push(userMessage(sid, m.text, m.at))
			history.push(assistantMessage(sid, turn.text, Date.now() - 30_000))
		}
		for (const turn of turns) {
			if (turn.settleMs) await wait(turn.settleMs)
			for (const p of turn.pre ?? []) {
				stream.push(ev(sid, p.type, p.data ?? {}))
				await wait(10)
			}
			for (const e of [
				"session.execution.started",
				"session.step.started",
				"session.step.ended",
				"session.idle",
			]) {
				stream.push(ev(sid, e))
				await wait(10)
			}
			if (turn.waitFor) {
				const seen = await waitForLogLine(capture, turn.waitFor, 4000)
				if (!seen) {
					if (process.env.TODO_CACHE_DEBUG) {
						process.stdout.write("\n=== captured lines ===\n" + capture.lines.join("\n") + "\n=== end ===\n")
					}
					throw new Error(`expected line not observed within 4s: ${turn.waitFor}`)
				}
			}
			if (turn.waitForInjected) {
				const deadline = Date.now() + 4000
				while (injected.length < turn.waitForInjected && Date.now() < deadline) await wait(25)
				if (injected.length < turn.waitForInjected) {
					throw new Error(`expected ${turn.waitForInjected} injections, saw ${injected.length}`)
				}
			}
		}
		return { injected, store }
	} finally {
		cleanup?.()
		capture.stop()
	}
}

// The todowrite success event carries the full updated list in metadata.todos;
// within the cache TTL that list must win over the storage fallback.
const todowritePair = (callId: string, todos: unknown[]) => [
	{ type: "session.tool.called", data: { id: callId, tool: "todowrite" } },
	{ type: "session.tool.success", data: { id: callId, metadata: { todos } } },
]

describe("todo cache via event pump", () => {
	test("todowrite success caches the event list within TTL", async () => {
		const sid = "ses_todoCache_write-" + Date.now()
		const { injected } = await replay({
			sid,
			turns: [
				{
					text: "working on it",
					pre: todowritePair("call_1", [{ content: "from-event", status: "pending" }]),
					waitFor: FIRE_1,
				},
			],
			todos: [{ content: "from-storage", status: "pending" }],
		})
		expect(injected[0]).toContain("from-event")
		expect(injected[0]).not.toContain("from-storage")
	})

	test("revert drops the cached list; the next read falls back to storage", async () => {
		const sid = "ses_todoCache_revert-" + Date.now()
		const { injected } = await replay({
			sid,
			turns: [
				{
					text: "working on it",
					pre: todowritePair("call_1", [{ content: "from-event", status: "pending" }]),
					waitFor: FIRE_1,
				},
				{
					text: "still working",
					pre: [{ type: "session.revert.committed" }],
					waitForInjected: 2,
				},
			],
			todos: [{ content: "from-storage", status: "pending" }],
		})
		expect(injected[0]).toContain("from-event")
		expect(injected[1]).toContain("from-storage")
		expect(injected[1]).not.toContain("from-event")
	})

	test("non-todowrite success does not touch the cache", async () => {
		const sid = "ses_todoCache_nonTodo-" + Date.now()
		const { injected } = await replay({
			sid,
			turns: [
				{
					text: "working on it",
					pre: [
						{ type: "session.tool.called", data: { id: "call_1", tool: "bash" } },
						{
							type: "session.tool.success",
							data: { id: "call_1", metadata: { todos: [{ content: "from-event", status: "pending" }] } },
						},
					],
					waitFor: FIRE_1,
				},
			],
			todos: [{ content: "from-storage", status: "pending" }],
		})
		expect(injected[0]).toContain("from-storage")
		expect(injected[0]).not.toContain("from-event")
	})
})

// Service mode: `opencode serve --service` gives the plugin neither a client
// nor any HTTP candidate (no port env vars, no --port flag), so the only
// restart-surviving source is the record the plugin writes itself from
// todowrite events.
describe("todo cache in service mode", () => {
	const TODOS = [{ content: "field-marker", status: "pending" }]

	test("todowrite capture writes through to plugin storage and feeds the trigger", async () => {
		const sid = "ses_todoCache_service_write-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [{ text: "working on it", pre: todowritePair("call_1", TODOS), waitFor: FIRE_1 }],
			todos: [],
		})
		expect(injected[0]).toContain("field-marker")
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toContain("field-marker")
	})

	test("todowrite capture survives a watch rebuild between called and success", async () => {
		// A revert between the called and success events drops the watch
		// (sessions.delete), so the per-watch inflightTools entry is gone
		// when success lands. The capture must still fire via the
		// plugin-scope todowrite call-id record, or storage keeps the
		// pre-todowrite list and every nudge quotes stale todos.
		const sid = "ses_todoCache_service_rebuild-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{
					text: "working on it",
					pre: [
						{ type: "session.tool.called", data: { id: "call_1", tool: "todowrite" } },
						{ type: "session.revert.committed" },
						{ type: "session.tool.success", data: { id: "call_1", metadata: { todos: TODOS } } },
					],
					waitFor: FIRE_1,
				},
			],
			todos: [],
		})
		expect(injected[0]).toContain("field-marker")
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toContain("field-marker")
	})

	test("after the in-memory TTL the self-written cache still feeds the trigger", async () => {
		const sid = "ses_todoCache_service_ttl-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{ text: "working on it", pre: todowritePair("call_1", TODOS), waitFor: FIRE_1 },
				// The in-memory cache TTL is 3000ms; settle past it so the second
				// inspection can only be fed by the persisted record.
				{ text: "still working", settleMs: 3500, waitForInjected: 2 },
			],
			todos: [],
		})
		expect(injected[0]).toContain("field-marker")
		expect(injected[1]).toContain("field-marker")
		const record = store.get(`todos/${sid}`) as { todos?: unknown[] } | undefined
		expect(Array.isArray(record?.todos)).toBe(true)
	})

	test("an empty todowrite capture clears the trigger input", async () => {
		const sid = "ses_todoCache_service_empty-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{ text: "working on it", pre: todowritePair("call_1", TODOS), waitFor: FIRE_1 },
				{ text: "board cleared", pre: todowritePair("call_2", []) },
			],
			todos: [],
		})
		const record = store.get(`todos/${sid}`) as { todos?: unknown[] } | undefined
		expect(Array.isArray(record?.todos)).toBe(true)
		expect((record?.todos ?? []).length).toBe(0)
		expect(injected.some((t) => t.includes("field-marker") && t !== injected[0])).toBe(false)
	})
})

// Message-log parser: a completed todowrite with todos: [] clears the board,
// so the newest list must win over an older pending list instead of being
// skipped as "malformed" and resurrecting the stale todos on every idle.
const todowriteMessage = (todos: unknown, end: number) => ({
	content: [
		{
			type: "tool",
			name: "todowrite",
			state: { status: "completed", input: { todos }, time: { end } },
		},
	],
})

describe("todosFromMessages empty board", () => {
	test("normalizeTodoList returns [] for an explicitly empty array", () => {
		expect(normalizeTodoList({ todos: [] })).toEqual([])
	})

	test("normalizeTodoList returns undefined when every entry is malformed", () => {
		expect(normalizeTodoList({ todos: [{ noContent: true }] })).toBeUndefined()
	})

	test("a newer empty todowrite wins over an older pending list", () => {
		const messages = [
			todowriteMessage([], 200),
			todowriteMessage([{ content: "stale", status: "pending" }], 100),
		]
		expect(todosFromMessages(messages)).toEqual([])
	})

	test("a newer malformed todowrite falls back to the previous valid list", () => {
		const messages = [
			todowriteMessage([{ noContent: true }], 200),
			todowriteMessage([{ content: "kept", status: "pending" }], 100),
		]
		expect(todosFromMessages(messages)).toEqual([
			{ content: "kept", status: "pending", priority: "medium" },
		])
	})
})

describe("todo list parsing from the message log", () => {
	test("normalizeTodoList treats an explicitly empty array as a cleared board", () => {
		expect(normalizeTodoList({ todos: [] })).toEqual([])
	})

	test("normalizeTodoList still rejects a non-empty array with no valid entries", () => {
		expect(normalizeTodoList({ todos: [{ content: 42, status: "pending" }] })).toBeUndefined()
		expect(normalizeTodoList({})).toBeUndefined()
		expect(normalizeTodoList(null)).toBeUndefined()
	})

	const todowriteMessage = (todos: unknown, end: number) => ({
		content: [
			{
				type: "tool",
				name: "todowrite",
				state: { status: "completed", input: { todos }, time: { end } },
			},
		],
	})

	test("a newest empty todowrite wins over an older pending list", () => {
		// Messages arrive newest-first; before the empty-array fix this fell
		// back to the older pending list and every idle nudged stale todos.
		const messages = [
			todowriteMessage([], 200),
			todowriteMessage([{ content: "stale", status: "pending" }], 100),
		]
		expect(todosFromMessages(messages)).toEqual([])
	})

	test("a newest malformed todowrite still falls back to the previous valid list", () => {
		const messages = [
			todowriteMessage([{ content: 42, status: "pending" }], 200),
			todowriteMessage([{ content: "kept", status: "pending" }], 100),
		]
		expect(todosFromMessages(messages)?.map((t) => t.content)).toEqual(["kept"])
	})
})
