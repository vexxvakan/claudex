import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from '../../../generated/app-server/serde_json/JsonValue.ts'

import type { AppServerClient } from '../app-server/client.ts'
import type {
	ClientRequestInput,
	Decoder,
	NotificationFor,
	ServerRequestFor,
} from '../app-server/connection.ts'
import type { AppServerConfigProjection, WebSearchMode } from '../app-server/config.ts'
import { createCodexBridge, type CodexBridge } from './bridge.ts'
import { dynamicToolSpecs, toolInstructions } from '../../dynamic-tools.ts'
import { LineageRegistry } from '../../lineage.ts'
import type { RuntimeLogger } from '../../runtime/log.ts'
import { translateRequest } from '../../translate.ts'

interface FakeApp extends AppServerClient {
	readonly notifications: Map<string, (params: unknown) => void>
	readonly requests: { method: string; params: unknown }[]
	readonly threadIsolation: {
		readonly mcpServers: { readonly standalone: { readonly enabled: false } }
		readonly plugins: { readonly 'example@example': { readonly enabled: false } }
	}
	requestHandler: ((params: unknown) => unknown | Promise<unknown>) | undefined
	turnStart: Promise<unknown> | undefined
	webSearchMode: WebSearchMode
}

type FakeResponse = (message: ClientRequestInput, app: FakeApp) => unknown | Promise<unknown>

const defaultFakeResponse: FakeResponse = (message, app) => {
	if (message.method === 'thread/start') return { thread: { id: 'thread-1' } }
	if (message.method === 'thread/resume') return { thread: { id: 'thread-1', path: null } }
	if (message.method === 'thread/read') return { thread: { id: 'thread-1', path: null } }
	if (message.method === 'turn/start') {
		return app.turnStart ?? Promise.resolve({ turn: { id: 'turn-1' } })
	}
	return {}
}

const createFakeApp = (response: FakeResponse = defaultFakeResponse): FakeApp => {
	const notifications = new Map<string, (params: unknown) => void>()
	const requests: { method: string; params: unknown }[] = []
	const threadIsolation = {
		mcpServers: { standalone: { enabled: false as const } },
		plugins: { 'example@example': { enabled: false as const } },
	}
	const app: FakeApp = {
		exited: new Promise<number>(() => undefined),
		notifications,
		requestHandler: undefined,
		requests,
		threadIsolation,
		turnStart: undefined,
		webSearchMode: 'live',
		close: () => Promise.resolve(),
		notify: () => undefined,
		getConfig: (): AppServerConfigProjection => ({
			threadIsolation,
			webSearchMode: app.webSearchMode,
		}),
		refreshConfig: () => Promise.resolve(),
		onNotification: <M extends Parameters<AppServerClient['onNotification']>[0]>(
			method: M,
			handler: (message: NotificationFor<M>) => void,
		): (() => void) => {
			notifications.set(method, (params) => handler({ method, params } as NotificationFor<M>))
			return () => notifications.delete(method)
		},
		onRequest: <M extends Parameters<AppServerClient['onRequest']>[0]>(
			method: M,
			handler: (message: ServerRequestFor<M>) => JsonValue | Promise<JsonValue>,
		): (() => void) => {
			app.requestHandler = (params) => handler({ id: 1, method, params } as ServerRequestFor<M>)
			return () => {
				app.requestHandler = undefined
			}
		},
		request: async <T>(message: ClientRequestInput, decode: Decoder<T>): Promise<T> => {
			const params = 'params' in message ? message.params : undefined
			requests.push({ method: message.method, params })
			return decode(await response(message, app))
		},
	}
	return app
}

const baseRequest: Anthropic.MessageCreateParams = {
	max_tokens: 32_000,
	messages: [{ content: 'Inspect both files', role: 'user' }],
	model: 'claude-gpt-5.6-luna',
	output_config: { format: { schema: { type: 'object' }, type: 'json_schema' } },
	stream: true,
	tools: [
		{
			input_schema: { properties: { pattern: { type: 'string' } }, type: 'object' },
			name: 'Glob',
		},
		{
			input_schema: {
				properties: { path: { type: 'string' }, pattern: { type: 'string' } },
				type: 'object',
			},
			name: 'Grep',
		},
	],
}

const TITLE_PROMPT = `<session>
user: explain the cache
assistant: found the stale entry
</session>

Write the title in the predominant language of the session — a stray word or code token in another language doesn't change it. Ignore the language of the examples above.`

const compactCommand = (): Anthropic.MessageParam => ({
	content: [
		{ text: '<command-name>/compact</command-name>', type: 'text' },
		{
			text: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Return an <summary> block.',
			type: 'text',
		},
	],
	role: 'user',
})

const numberedThreads = (): FakeResponse => {
	let thread = 0
	let turn = 0
	return (message, app) => {
		if (message.method === 'thread/start') {
			thread += 1
			return { thread: { id: `thread-${thread}` } }
		}
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		return defaultFakeResponse(message, app)
	}
}

const events = async (response: Response): Promise<unknown[]> => {
	const body = await response.text()
	return body
		.split('\n')
		.filter((line) => line.startsWith('data: '))
		.map((line) => JSON.parse(line.slice(6)))
}

test('uses an ephemeral thread for the exact Claude Code title request', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(
		{ ...baseRequest, messages: [{ content: TITLE_PROMPT, role: 'user' }] },
		{ sessionId: 'claude-session-1' },
	)
	expect(result.ok).toBe(true)
	expect(app.requests.find((value) => value.method === 'thread/start')?.params).toEqual(
		expect.objectContaining({ ephemeral: true }),
	)
})

test('moves the current reminder into application context', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				{
					content: '<system-reminder>date</system-reminder>\n\nVisible',
					role: 'user',
				},
			],
		},
		{ sessionId: 'claude-session-1' },
	)
	expect(app.requests.find((value) => value.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({
			additionalContext: {
				claude_code_system_reminder_0: {
					kind: 'application',
					value: '<system-reminder>date</system-reminder>',
				},
			},
			input: [{ text: 'Visible', text_elements: [], type: 'text' }],
		}),
	)
})

test('does not normalize a request without a Claude Code session ID', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	await bridge.createMessage({
		...baseRequest,
		messages: [{ content: '<system-reminder>visible</system-reminder>\n\nQuestion', role: 'user' }],
	})
	const start = app.requests.find((value) => value.method === 'thread/start')
	const turn = app.requests.find((value) => value.method === 'turn/start')
	expect(start?.params).not.toEqual(expect.objectContaining({ ephemeral: true }))
	expect(turn?.params).not.toEqual(
		expect.objectContaining({ additionalContext: expect.anything() }),
	)
	expect(JSON.stringify(turn?.params)).toContain('<system-reminder>visible</system-reminder>')
})

test('does not persist or reuse completed title threads', async () => {
	const registry = LineageRegistry.ephemeral()
	const app = createFakeApp(numberedThreads())
	const bridge = createCodexBridge(app, { registry })
	for (const index of [1, 2]) {
		// Completion must retire the first ephemeral record before the second request starts.
		// oxlint-disable-next-line no-await-in-loop
		const result = await bridge.createMessage(
			{ ...baseRequest, messages: [{ content: TITLE_PROMPT, role: 'user' }] },
			{ sessionId: 'claude-session-1' },
		)
		expect(result.ok).toBe(true)
		app.notifications.get('turn/completed')?.({
			threadId: `thread-${index}`,
			turn: { id: `turn-${index}`, status: 'completed' },
		})
	}
	expect(app.requests.filter((value) => value.method === 'thread/start')).toHaveLength(2)
	expect(registry.records).toEqual([])
})

test('does not let a title thread become a normal reusable record', async () => {
	const app = createFakeApp(numberedThreads())
	const bridge = createCodexBridge(app)
	const title = await bridge.createMessage(
		{ ...baseRequest, messages: [{ content: TITLE_PROMPT, role: 'user' }] },
		{ sessionId: 'claude-session-1' },
	)
	expect(title.ok).toBe(true)
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	const normal = await bridge.createMessage({
		...baseRequest,
		messages: [{ content: TITLE_PROMPT, role: 'user' }],
	})
	expect(normal.ok).toBe(true)
	expect(app.requests.filter((value) => value.method === 'thread/start')).toHaveLength(2)
})

test('seeds historical reminders as developer messages before visible history', async () => {
	const reminder = '<system-reminder>historical context</system-reminder>'
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				{ content: `${reminder}\n\nEarlier`, role: 'user' },
				{ content: 'Answer', role: 'assistant' },
				{ content: 'Continue', role: 'user' },
			],
		},
		{ sessionId: 'claude-session-1' },
	)
	const injected = app.requests.find((value) => value.method === 'thread/inject_items')
	expect(injected?.params).toEqual(
		expect.objectContaining({
			items: expect.arrayContaining([
				expect.objectContaining({ role: 'developer', type: 'message' }),
			]),
		}),
	)
	const items =
		injected?.params !== null &&
		typeof injected?.params === 'object' &&
		'items' in injected.params &&
		Array.isArray(injected.params.items)
			? injected.params.items
			: []
	expect(JSON.stringify(items.filter((item) => item.role === 'user'))).not.toContain(reminder)
	expect(JSON.stringify(items[0])).toContain(reminder)
})

test('uses only application context for a reminder-only current turn', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	await bridge.createMessage(
		{
			...baseRequest,
			messages: [{ content: '<system-reminder>context only</system-reminder>', role: 'user' }],
		},
		{ sessionId: 'claude-session-1' },
	)
	expect(app.requests.find((value) => value.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({
			additionalContext: expect.anything(),
			input: [],
		}),
	)
})

test('hashes original reminder bytes rather than normalized visible messages', async () => {
	const registry = LineageRegistry.ephemeral()
	const app = createFakeApp(numberedThreads())
	const bridge = createCodexBridge(app, { registry })
	for (const [index, reminder] of ['first', 'second'].entries()) {
		// Sequential completion preserves both independently persisted lineage records.
		// oxlint-disable-next-line no-await-in-loop
		const result = await bridge.createMessage(
			{
				...baseRequest,
				messages: [
					{
						content: `<system-reminder>${reminder}</system-reminder>\n\nVisible`,
						role: 'user',
					},
				],
			},
			{ sessionId: `claude-session-${index}` },
		)
		expect(result.ok).toBe(true)
		app.notifications.get('turn/completed')?.({
			threadId: `thread-${index + 1}`,
			turn: { id: `turn-${index + 1}`, status: 'completed' },
		})
	}
	expect(registry.records).toHaveLength(2)
	expect(registry.records[0]?.messageHashes[0]).not.toBe(registry.records[1]?.messageHashes[0])
})

test('unsubscribes a cancelled title turn without deleting it', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(
		{ ...baseRequest, messages: [{ content: TITLE_PROMPT, role: 'user' }] },
		{ sessionId: 'claude-session-1' },
	)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	await result.value.body?.getReader().cancel()
	await Bun.sleep(0)
	expect(app.requests.some((value) => value.method === 'turn/interrupt')).toBe(true)
	expect(app.requests.some((value) => value.method === 'thread/unsubscribe')).toBe(true)
	expect(app.requests.some((value) => value.method === 'thread/delete')).toBe(false)
})

test('starts one persistent app-server thread with client and parallel tools', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	const start = app.requests.find((request) => request.method === 'thread/start')
	const startJson = JSON.stringify(start?.params)
	expect(start).toBeDefined()
	for (const name of ['Glob', 'Grep', 'claude_parallel']) {
		expect(startJson).toContain(`"name":"${name}"`)
	}
	expect(startJson).toContain('"code_mode":{"enabled":true}')
	expect(start?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				features: expect.objectContaining({
					apps: false,
					multi_agent: false,
					multi_agent_v2: false,
					plugins: false,
					remote_plugin: false,
				}),
				mcp_servers: { standalone: { enabled: false } },
				model_auto_compact_token_limit: 244_800,
				model_context_window: 272_000,
				plugins: { 'example@example': { enabled: false } },
			}),
		}),
	)
	expect(startJson).toContain('Codex hosted web search is enabled')
	expect(startJson).not.toContain('"web_search"')
	expect(app.requests.map((request) => request.method)).toEqual(['thread/start', 'turn/start'])
	expect(app.requests.find((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({
			effort: 'medium',
			outputSchema: { type: 'object' },
			summary: 'concise',
		}),
	)
	expect(
		JSON.stringify(app.requests.find((request) => request.method === 'turn/start')?.params),
	).not.toContain('maxOutputTokens')
	if (!result.ok) return
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'done',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	const output = await events(result.value)
	expect(output.some((event) => JSON.stringify(event).includes('"text":"done"'))).toBe(true)
})

test('appends Claudex progress guidance to the complete Claude Code base instructions', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const claudeCodeInstructions = 'Claude Code system prompt.\n\nKeep this section unchanged.'
	const result = await bridge.createMessage({
		...baseRequest,
		system: claudeCodeInstructions,
	})
	expect(result.ok).toBe(true)
	const start = app.requests.find((request) => request.method === 'thread/start')
	expect(start?.params).toEqual(
		expect.objectContaining({
			baseInstructions: expect.stringMatching(
				/^Claude Code system prompt\.\n\nKeep this section unchanged\.\n\n/,
			),
		}),
	)
	const baseInstructions =
		start?.params !== null &&
		typeof start?.params === 'object' &&
		'baseInstructions' in start.params &&
		typeof start.params.baseInstructions === 'string'
			? start.params.baseInstructions
			: ''
	expect(baseInstructions).toContain(
		'You have two channels for staying in conversation with the user:',
	)
	expect(baseInstructions).toContain(
		"If the user's request requires calling tools, start with a message in the `commentary` channel.",
	)
	expect(start?.params).not.toEqual(
		expect.objectContaining({ developerInstructions: expect.anything() }),
	)
})

test('uses the selectable 1M profile without changing the model identity', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(baseRequest, { contextWindow: 'long' })
	expect(result.ok).toBe(true)
	expect(app.requests.find((request) => request.method === 'thread/start')?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				model_auto_compact_token_limit: 945_000,
				model_context_window: 1_050_000,
			}),
			model: 'gpt-5.6-luna',
		}),
	)
})

test('maps session controls to Codex priority and context settings', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(baseRequest, { contextWindow: 'long', fast: true })
	expect(result.ok).toBe(true)
	expect(app.requests.find((request) => request.method === 'thread/start')?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				model_auto_compact_token_limit: 945_000,
				model_context_window: 1_050_000,
			}),
		}),
	)
	expect(app.requests.find((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({ serviceTier: 'priority' }),
	)

	const standardApp = createFakeApp()
	const standardBridge = createCodexBridge(standardApp)
	await standardBridge.createMessage(baseRequest, { fast: false })
	expect(standardApp.requests.find((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({ serviceTier: null }),
	)
})

test('changes fast mode on the existing Codex thread', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const sessionId = '22b6b315-b375-4ca4-84c5-3f1f34d84c6b'
	const first = await bridge.createMessage(baseRequest, { fast: false, sessionId })
	expect(first.ok).toBe(true)
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'first response',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)

	const second = await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				...baseRequest.messages,
				{ content: 'first response', role: 'assistant' },
				{ content: 'Continue in fast mode.', role: 'user' },
			],
		},
		{ fast: true, sessionId },
	)
	expect(second.ok).toBe(true)
	expect(app.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1)
	expect(app.requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1)
	expect(app.requests.findLast((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({ serviceTier: 'priority', threadId: 'thread-1' }),
	)
})

test('starts a fully seeded thread when a context switch returns to an older scope', async () => {
	let thread = 0
	const app = createFakeApp((message, fake) => {
		if (message.method !== 'thread/start') return defaultFakeResponse(message, fake)
		thread += 1
		return { thread: { id: `thread-${thread}` } }
	})
	const bridge = createCodexBridge(app)
	const complete = async (
		result: Awaited<ReturnType<CodexBridge['createMessage']>>,
		threadId: string,
		text: string,
	): Promise<void> => {
		app.notifications.get('item/agentMessage/delta')?.({
			delta: text,
			itemId: `item-${threadId}`,
			threadId,
			turnId: 'turn-1',
		})
		app.notifications.get('turn/completed')?.({
			threadId,
			turn: { id: 'turn-1', status: 'completed' },
		})
		if (result.ok) await result.value.text()
		await Bun.sleep(0)
	}

	const first = await bridge.createMessage(baseRequest, { contextWindow: 'standard' })
	await complete(first, 'thread-1', 'standard response')

	const longMessages: Anthropic.MessageCreateParams['messages'] = [
		...baseRequest.messages,
		{ content: 'standard response', role: 'assistant' },
		{ content: 'Continue with long context.', role: 'user' },
	]
	const second = await bridge.createMessage(
		{ ...baseRequest, messages: longMessages },
		{ contextWindow: 'long' },
	)
	await complete(second, 'thread-2', 'long response')

	const third = await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				...longMessages,
				{ content: 'long response', role: 'assistant' },
				{ content: 'Return to standard context.', role: 'user' },
			],
		},
		{ contextWindow: 'standard' },
	)
	expect(third.ok).toBe(true)
	expect(app.requests.filter((request) => request.method === 'thread/start')).toHaveLength(3)
	expect(app.requests.at(-3)?.method).toBe('thread/start')
	expect(app.requests.at(-2)?.method).toBe('thread/inject_items')
	expect(JSON.stringify(app.requests.at(-2)?.params)).toContain('long response')
	expect(app.requests.at(-1)?.method).toBe('turn/start')
})

test('compacts oversized history under 1M before resuming a fresh standard thread', async () => {
	let thread = 0
	let fallbackDelivered = false
	let fallback: ReturnType<typeof setTimeout> | undefined
	const app = createFakeApp((message, fake) => {
		if (message.method === 'thread/start') {
			thread += 1
			return { thread: { id: `thread-${thread}` } }
		}
		if (message.method === 'thread/compact/start') {
			const threadId = message.params.threadId
			queueMicrotask(() => {
				fake.notifications.get('item/completed')?.({
					completedAtMs: Date.now(),
					item: { id: 'compact-item', type: 'contextCompaction' },
					threadId,
					turnId: 'compact-turn',
				})
				fake.notifications.get('rawResponseItem/completed')?.({
					item: {
						encrypted_content: 'opaque-codex-compaction',
						id: 'compact-item',
						type: 'compaction',
					},
					threadId,
					turnId: 'compact-turn',
				})
			})
			fallback = setTimeout(() => {
				fallbackDelivered = true
				fake.notifications.get('turn/completed')?.({
					threadId,
					turn: { id: 'compact-turn', status: 'completed' },
				})
			}, 25)
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app)
	const sessionId = '22b6b315-b375-4ca4-84c5-3f1f34d84c6b'
	const first = await bridge.createMessage(baseRequest, {
		contextWindow: 'long',
		sessionId,
	})
	expect(first.ok).toBe(true)
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'long response',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('thread/tokenUsage/updated')?.({
		threadId: 'thread-1',
		tokenUsage: {
			last: { cachedInputTokens: 0, inputTokens: 250_000, outputTokens: 100 },
			total: { cachedInputTokens: 0, inputTokens: 250_000, outputTokens: 100 },
		},
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)

	const second = await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				...baseRequest.messages,
				{ content: 'long response', role: 'assistant' },
				{ content: 'Return to standard context.', role: 'user' },
			],
		},
		{ contextWindow: 'standard', sessionId },
	)
	if (fallback !== undefined) clearTimeout(fallback)
	expect(second.ok).toBe(true)
	expect(fallbackDelivered).toBe(false)
	const starts = app.requests.filter((request) => request.method === 'thread/start')
	expect(starts).toHaveLength(2)
	expect(starts[1]?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				model_auto_compact_token_limit: 945_000,
				model_context_window: 1_050_000,
			}),
		}),
	)
	expect(app.requests.some((request) => request.method === 'thread/compact/start')).toBe(true)
	expect(app.requests.findLast((request) => request.method === 'thread/resume')?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				model_auto_compact_token_limit: 244_800,
				model_context_window: 272_000,
			}),
			threadId: 'thread-2',
		}),
	)
	expect(
		JSON.stringify(app.requests.findLast((request) => request.method === 'thread/inject_items')),
	).toContain('long response')
	if (second.ok) {
		app.notifications.get('turn/completed')?.({
			threadId: 'thread-2',
			turn: { id: 'turn-1', status: 'completed' },
		})
		const body = await second.value.text()
		expect(body).toContain('"type":"compaction_delta"')
		expect(body).toContain('opaque-codex-compaction')
	}
})

test('uses deprecated thread compacted notifications as a compaction lifecycle fallback', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	app.notifications.get('thread/compacted')?.({ threadId: 'thread-1', turnId: 'turn-1' })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	const body = await result.value.text()
	expect(body).toContain('"type":"compaction_delta"')
})

test('compacts and retries once when Codex rejects a seeded turn for context size', async () => {
	let turn = 0
	const logs: string[] = []
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('item/completed')?.({
					completedAtMs: Date.now(),
					item: { id: 'compact-item', type: 'contextCompaction' },
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app, { logger: (event) => logs.push(event) })
	const result = await bridge.createMessage(baseRequest, { contextWindow: 'long' })
	expect(result.ok).toBe(true)
	if (!result.ok) return

	const contextError = {
		additionalDetails: null,
		codexErrorInfo: 'contextWindowExceeded',
		message: "Codex ran out of room in the model's context window.",
	}
	app.notifications.get('error')?.({
		error: contextError,
		threadId: 'thread-1',
		turnId: 'turn-1',
		willRetry: false,
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { error: contextError, id: 'turn-1', status: 'failed' },
	})
	await Bun.sleep(25)

	expect(app.requests.map((request) => request.method)).toEqual([
		'thread/start',
		'turn/start',
		'thread/compact/start',
		'turn/start',
	])
	const starts = app.requests.filter((request) => request.method === 'turn/start')
	expect(starts[1]?.params).toEqual(starts[0]?.params)
	expect(logs).toContain('codex.turn.recovered')
	expect(logs).not.toContain('codex.turn.error')
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'compacted answer',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-2',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-2', status: 'completed' },
	})
	const body = await result.value.text()
	expect(body).toContain('compacted answer')
	expect(body).toContain('"type":"compaction_delta"')
})

test('prepares Claude Code manual compact as a bounded tool-free summary turn', async () => {
	const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = []
	const app = createFakeApp()
	const bridge = createCodexBridge(app, {
		logger: (event, fields) => logs.push({ event, fields }),
	})
	const result = await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				{
					content: [{ id: 'skill-1', input: {}, name: 'Skill', type: 'tool_use' }],
					role: 'assistant',
				},
				{
					content: [
						{ content: 'loaded', tool_use_id: 'skill-1', type: 'tool_result' },
						{
							text: `Base directory for this skill: /tmp/skill\n${'large '.repeat(300_000)}`,
							type: 'text',
						},
					],
					role: 'user',
				},
				{
					content: [
						{ text: '<command-name>/compact</command-name>', type: 'text' },
						{
							text: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Return an <summary> block.',
							type: 'text',
						},
					],
					role: 'user',
				},
			],
			tools: [
				{
					input_schema: { properties: {}, type: 'object' },
					name: 'Read',
				},
			],
		},
		{ contextWindow: 'long', sessionId: 'claude-session-1' },
	)
	expect(result.ok).toBe(true)
	expect(app.requests.find((request) => request.method === 'thread/start')?.params).toEqual(
		expect.objectContaining({ dynamicTools: [] }),
	)
	expect(app.requests.find((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({ effort: 'medium' }),
	)
	expect(
		JSON.stringify(app.requests.find((request) => request.method === 'thread/inject_items')),
	).not.toContain('large large')
	expect(logs.map(({ event }) => event)).toContain('codex.compact.prepare')

	const contextError = {
		codexErrorInfo: 'contextWindowExceeded',
		message: "Codex ran out of room in the model's context window.",
	}
	app.notifications.get('error')?.({
		error: contextError,
		threadId: 'thread-1',
		turnId: 'turn-1',
		willRetry: false,
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { error: contextError, id: 'turn-1', status: 'failed' },
	})
	await Bun.sleep(0)
	expect(app.requests.some((request) => request.method === 'thread/compact/start')).toBe(false)
	if (result.ok) {
		expect(await events(result.value)).toContainEqual({
			error: { message: contextError.message, type: 'api_error' },
			type: 'error',
		})
	}
})

test('rejects Codex manual compact without an existing session thread', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage(
		{ ...baseRequest, messages: [compactCommand()] },
		{ compaction: 'codex', sessionId: 'claude-session-1' },
	)
	expect(result).toEqual(
		expect.objectContaining({
			error: expect.objectContaining({
				message: expect.stringContaining('Complete a normal Codex turn'),
				status: 409,
			}),
			ok: false,
		}),
	)
	expect(app.requests.some((request) => request.method === 'thread/start')).toBe(false)
})

test('uses one native compaction block then continues the same session thread', async () => {
	let turn = 0
	const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = []
	const registry = LineageRegistry.ephemeral()
	const app = createFakeApp((message, fake) => {
		if (message.method === 'thread/start') return { thread: { id: 'thread-1' } }
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('turn/started')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'inProgress' },
				})
				fake.notifications.get('rawResponseItem/completed')?.({
					item: {
						encrypted_content: 'opaque-native-compaction',
						id: 'compact-item',
						type: 'compaction',
					},
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('item/completed')?.({
					item: { id: 'compact-item', type: 'contextCompaction' },
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('turn/completed')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'completed' },
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app, {
		logger: (event, fields) => logs.push({ event, fields }),
		registry,
	})
	const sessionId = 'claude-session-1'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	expect(first.ok).toBe(true)
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'Seed answer',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)

	const compact = await bridge.createMessage(
		{
			...baseRequest,
			messages: [
				...baseRequest.messages,
				{ content: 'Seed answer', role: 'assistant' },
				compactCommand(),
			],
		},
		{ compaction: 'codex', sessionId },
	)
	expect(compact.ok).toBe(true)
	await Bun.sleep(0)
	expect(app.requests.filter((request) => request.method === 'thread/compact/start')).toHaveLength(
		1,
	)
	expect(app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2)
	app.notifications.get('item/agentMessage/delta')?.({
		delta: '<summary>Native summary lineage</summary>',
		itemId: 'summary-item',
		threadId: 'thread-1',
		turnId: 'turn-2',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-2', status: 'completed' },
	})
	if (!compact.ok) return
	const body = await compact.value.text()
	expect(body).toContain('opaque-native-compaction')
	expect(body).toContain('<summary>Native summary lineage</summary>')
	expect(body.indexOf('compaction_delta')).toBeLessThan(body.indexOf('Native summary lineage'))

	await Bun.sleep(0)
	const restartedBridge = createCodexBridge(app, {
		logger: (event, fields) => logs.push({ event, fields }),
		registry,
	})
	const continued = await restartedBridge.createMessage(
		{
			...baseRequest,
			messages: [
				{
					content: [
						'This session is being continued from a previous conversation. Summary:',
						'Native summary lineage',
						'',
						'Claude Code continuation metadata line one.',
						'Claude Code continuation metadata line two.',
					].join('\n'),
					role: 'user',
				},
				{ content: 'Continue normally.', role: 'user' },
			],
		},
		{ compaction: 'codex', sessionId },
	)
	expect(continued.ok).toBe(true)
	expect(app.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1)
	expect(app.requests.findLast((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({ threadId: 'thread-1' }),
	)
	expect(logs.map(({ event }) => event)).toEqual(
		expect.arrayContaining(['codex.compact.start', 'codex.compact.block', 'codex.compact.rebind']),
	)
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-3', status: 'completed' },
	})
	if (continued.ok) await continued.value.text()
})

test('reads encrypted native compaction from the app-server rollout', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'claudex-compaction-'))
	const rolloutPath = join(directory, 'rollout.jsonl')
	await writeFile(rolloutPath, '')
	try {
		let turn = 0
		const app = createFakeApp((message, fake) => {
			if (message.method === 'thread/start') {
				return { thread: { id: 'thread-1', path: rolloutPath } }
			}
			if (message.method === 'turn/start') {
				turn += 1
				if (turn === 2) {
					setTimeout(() => {
						fake.notifications.get('item/agentMessage/delta')?.({
							delta: '<summary>Native rollout summary</summary>',
							itemId: 'summary-item',
							threadId: 'thread-1',
							turnId: 'turn-2',
						})
						fake.notifications.get('turn/completed')?.({
							threadId: 'thread-1',
							turn: { id: 'turn-2', status: 'completed' },
						})
					}, 0)
				}
				return { turn: { id: `turn-${turn}` } }
			}
			if (message.method === 'thread/compact/start') {
				return appendFile(
					rolloutPath,
					`${JSON.stringify({
						payload: {
							replacement_history: [
								{
									encrypted_content: 'opaque-rollout-compaction',
									id: 'compact-item',
									type: 'compaction',
								},
							],
						},
						timestamp: new Date().toISOString(),
						type: 'compacted',
					})}\n`,
				).then(() => {
					queueMicrotask(() => {
						fake.notifications.get('item/completed')?.({
							item: { id: 'compact-item', type: 'contextCompaction' },
							threadId: 'thread-1',
							turnId: 'compact-turn',
						})
						fake.notifications.get('turn/completed')?.({
							threadId: 'thread-1',
							turn: { id: 'compact-turn', status: 'completed' },
						})
					})
					return {}
				})
			}
			return defaultFakeResponse(message, fake)
		})
		const bridge = createCodexBridge(app, { compactionTimeoutMs: 25 })
		const sessionId = 'claude-session-rollout'
		const first = await bridge.createMessage(baseRequest, { sessionId })
		app.notifications.get('turn/completed')?.({
			threadId: 'thread-1',
			turn: { id: 'turn-1', status: 'completed' },
		})
		if (first.ok) await first.value.text()
		await Bun.sleep(0)

		const compact = await bridge.createMessage(
			{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
			{ compaction: 'codex', sessionId },
		)
		expect(compact.ok).toBe(true)
		if (!compact.ok) return
		const body = await compact.value.text()
		expect(body).toContain('opaque-rollout-compaction')
		expect(body).toContain('<summary>Native rollout summary</summary>')
		expect(
			app.requests.filter((request) => request.method === 'thread/compact/start'),
		).toHaveLength(1)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('waits for encrypted native compaction content before starting the summary turn', async () => {
	let turn = 0
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('item/completed')?.({
					item: { id: 'compact-item', type: 'contextCompaction' },
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('turn/completed')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'completed' },
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app)
	const sessionId = 'claude-session-1'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)
	const compact = await bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
		{ compaction: 'codex', sessionId },
	)
	expect(compact.ok).toBe(true)
	await Bun.sleep(0)
	expect(app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1)
	const overlap = await bridge.createMessage(baseRequest, { sessionId })
	expect(overlap).toEqual(
		expect.objectContaining({
			error: expect.objectContaining({ status: 409 }),
			ok: false,
		}),
	)
	if (compact.ok) await compact.value.body?.getReader().cancel()
	await Bun.sleep(0)
	expect(app.requests.some((request) => request.method === 'turn/interrupt')).toBe(true)
})

test('falls back to a generic summary after native commit when summary generation fails', async () => {
	let turn = 0
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('rawResponseItem/completed')?.({
					item: {
						encrypted_content: 'opaque-native-compaction',
						id: 'compact-item',
						type: 'compaction',
					},
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('item/completed')?.({
					item: { id: 'compact-item', type: 'contextCompaction' },
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('turn/completed')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'completed' },
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app)
	const sessionId = 'claude-session-1'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)
	const compact = await bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
		{ compaction: 'codex', sessionId },
	)
	await Bun.sleep(0)
	app.notifications.get('error')?.({
		error: { message: 'summary failed' },
		threadId: 'thread-1',
		turnId: 'turn-2',
		willRetry: false,
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { error: { message: 'summary failed' }, id: 'turn-2', status: 'failed' },
	})
	expect(compact.ok).toBe(true)
	if (!compact.ok) return
	const body = await compact.value.text()
	expect(body).toContain('opaque-native-compaction')
	expect(body).toContain('Codex app-server compaction completed')
	expect(body).not.toContain('summary failed')
})

test('interrupts a native compaction when its watchdog expires', async () => {
	let turn = 0
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('turn/started')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'inProgress' },
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app, { compactionTimeoutMs: 5 })
	const sessionId = 'claude-session-1'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)
	const compact = await bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
		{ compaction: 'codex', sessionId },
	)
	expect(compact.ok).toBe(true)
	if (!compact.ok) return
	const body = await compact.value.text()
	expect(body).toContain('Codex history compaction timed out')
	expect(app.requests).toContainEqual({
		method: 'turn/interrupt',
		params: { threadId: 'thread-1', turnId: 'compact-turn' },
	})
})

test('auto-reconciles a cancelled post-commit summary onto the same thread', async () => {
	let turn = 0
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('rawResponseItem/completed')?.({
					item: {
						encrypted_content: 'opaque-native-compaction',
						id: 'compact-item',
						type: 'compaction',
					},
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('item/completed')?.({
					item: { id: 'compact-item', type: 'contextCompaction' },
					threadId: 'thread-1',
					turnId: 'compact-turn',
				})
				fake.notifications.get('turn/completed')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'completed' },
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app)
	const sessionId = 'claude-session-1'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)
	const compact = await bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
		{ compaction: 'codex', sessionId },
	)
	expect(compact.ok).toBe(true)
	await Bun.sleep(0)
	if (compact.ok) await compact.value.body?.getReader().cancel()
	await Bun.sleep(0)
	const continued = await bridge.createMessage(
		{ ...baseRequest, messages: [{ content: 'Queued after cancel', role: 'user' }] },
		{ compaction: 'codex', sessionId },
	)
	expect(continued.ok).toBe(true)
	expect(app.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1)
	expect(app.requests.findLast((request) => request.method === 'turn/start')?.params).toEqual(
		expect.objectContaining({ threadId: 'thread-1' }),
	)
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-3', status: 'completed' },
	})
	if (continued.ok) await continued.value.text()
})

test('does not run native compaction again after a committed response is cancelled', async () => {
	let compactStarts = 0
	let turn = 0
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			compactStarts += 1
			if (compactStarts === 1) {
				queueMicrotask(() => {
					fake.notifications.get('rawResponseItem/completed')?.({
						item: {
							encrypted_content: 'opaque-native-compaction',
							id: 'compact-item',
							type: 'compaction',
						},
						threadId: 'thread-1',
						turnId: 'compact-turn',
					})
					fake.notifications.get('item/completed')?.({
						item: { id: 'compact-item', type: 'contextCompaction' },
						threadId: 'thread-1',
						turnId: 'compact-turn',
					})
					fake.notifications.get('turn/completed')?.({
						threadId: 'thread-1',
						turn: { id: 'compact-turn', status: 'completed' },
					})
				})
			}
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app)
	const sessionId = 'claude-session-no-retry'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)

	const compact = await bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
		{ compaction: 'codex', sessionId },
	)
	await Bun.sleep(0)
	if (compact.ok) await compact.value.body?.getReader().cancel()
	await Bun.sleep(0)

	const repeated = await bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()] },
		{ compaction: 'codex', sessionId },
	)
	if (repeated.ok) await repeated.value.body?.getReader().cancel()
	expect(repeated).toEqual(
		expect.objectContaining({
			error: expect.objectContaining({ status: 409 }),
			ok: false,
		}),
	)
	expect(compactStarts).toBe(1)
})

test('cancels native compaction when the incoming request signal aborts', async () => {
	let turn = 0
	const app = createFakeApp((message, fake) => {
		if (message.method === 'turn/start') {
			turn += 1
			return { turn: { id: `turn-${turn}` } }
		}
		if (message.method === 'thread/compact/start') {
			queueMicrotask(() => {
				fake.notifications.get('turn/started')?.({
					threadId: 'thread-1',
					turn: { id: 'compact-turn', status: 'inProgress' },
				})
			})
			return {}
		}
		return defaultFakeResponse(message, fake)
	})
	const bridge = createCodexBridge(app)
	const sessionId = 'claude-session-abort'
	const first = await bridge.createMessage(baseRequest, { sessionId })
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()
	await Bun.sleep(0)

	const controller = new AbortController()
	const turnOptions = { compaction: 'codex' as const, sessionId, signal: controller.signal }
	const compact = bridge.createMessage(
		{ ...baseRequest, messages: [...baseRequest.messages, compactCommand()], stream: false },
		turnOptions,
	)
	await Bun.sleep(0)
	controller.abort()
	await Bun.sleep(0)
	const result = await compact
	const interruptCount = app.requests.filter(
		(request) => request.method === 'turn/interrupt',
	).length
	expect(result).toEqual(expect.objectContaining({ ok: false }))
	expect(interruptCount).toBe(1)
})

test('does not start Codex work for an already-aborted request', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const controller = new AbortController()
	controller.abort()
	const result = await bridge.createMessage(baseRequest, { signal: controller.signal })
	expect(result).toEqual(
		expect.objectContaining({ error: expect.objectContaining({ status: 499 }), ok: false }),
	)
	expect(app.requests).toEqual([])
})

test('preserves agent message boundaries with reasoning and token accounting', async () => {
	const app = createFakeApp()
	const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = []
	const bridge = createCodexBridge(app, {
		logger: (event, fields) => logs.push({ event, fields }),
	})
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	app.notifications.get('item/reasoning/summaryTextDelta')?.({
		delta: 'Checking the relevant files.',
		itemId: 'reasoning-1',
		summaryIndex: 0,
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'Checking the files.',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('item/completed')?.({
		item: { phase: 'commentary', type: 'agentMessage' },
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'done',
		itemId: 'item-2',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('thread/tokenUsage/updated')?.({
		threadId: 'thread-1',
		tokenUsage: {
			last: { cachedInputTokens: 800, inputTokens: 1000, outputTokens: 25 },
			total: { cachedInputTokens: 800, inputTokens: 1000, outputTokens: 25 },
		},
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	const output = await events(result.value)
	expect(output).toContainEqual(
		expect.objectContaining({
			delta: { thinking: 'Checking the relevant files.', type: 'thinking_delta' },
			type: 'content_block_delta',
		}),
	)
	expect(output).toContainEqual(
		expect.objectContaining({
			delta: { signature: 'claudex:discarded:v1', type: 'signature_delta' },
			type: 'content_block_delta',
		}),
	)
	expect(output).toContainEqual({
		delta: { text: 'done', type: 'text_delta' },
		index: 2,
		type: 'content_block_delta',
	})
	expect(output).toContainEqual({
		delta: { stop_reason: 'end_turn', stop_sequence: null },
		type: 'message_delta',
		usage: {
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 800,
			input_tokens: 200,
			output_tokens: 25,
		},
	})
	expect(output.slice(-2).map((event) => (event as { type?: string }).type)).toEqual([
		'message_delta',
		'message_stop',
	])
	expect(bridge.usageSnapshot()).toEqual(
		expect.objectContaining({
			cache_read_input_tokens: 800,
			estimated_cost_usd: 0.00043,
			input_tokens: 200,
			output_tokens: 25,
			total_input_tokens: 1000,
			turns: 1,
		}),
	)
	expect(logs.find((entry) => entry.event === 'codex.turn.complete')?.fields).toEqual(
		expect.objectContaining({
			estimated_cost_usd: 0.00043,
			session_estimated_cost_usd: 0.00043,
		}),
	)
})

test('reports the latest context while accounting for every completion in a tool loop', async () => {
	const app = createFakeApp()
	const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = []
	const bridge = createCodexBridge(app, {
		logger: (event, fields) => logs.push({ event, fields }),
	})
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	app.notifications.get('thread/tokenUsage/updated')?.({
		threadId: 'thread-1',
		tokenUsage: {
			last: { cachedInputTokens: 100, inputTokens: 1000, outputTokens: 20 },
			total: { cachedInputTokens: 100, inputTokens: 1000, outputTokens: 20 },
		},
		turnId: 'turn-1',
	})
	app.notifications.get('thread/tokenUsage/updated')?.({
		threadId: 'thread-1',
		tokenUsage: {
			last: { cachedInputTokens: 900, inputTokens: 1100, outputTokens: 30 },
			total: { cachedInputTokens: 1000, inputTokens: 2100, outputTokens: 50 },
		},
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	const output = await events(result.value)
	expect(output).toContainEqual(
		expect.objectContaining({
			usage: {
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: 900,
				input_tokens: 200,
				output_tokens: 30,
			},
		}),
	)
	expect(bridge.usageSnapshot()).toEqual(
		expect.objectContaining({
			cache_read_input_tokens: 1000,
			input_tokens: 1100,
			output_tokens: 50,
			total_input_tokens: 2100,
			turns: 1,
		}),
	)
	expect(logs.find((entry) => entry.event === 'codex.turn.complete')?.fields).toEqual(
		expect.objectContaining({
			billable_cache_read_input_tokens: 1000,
			billable_input_tokens: 2100,
			cache_read_input_tokens: 900,
			input_tokens: 1100,
			output_tokens: 30,
		}),
	)
})

test('registers Anthropic deferred tools in the Codex discovery namespace', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage({
		...baseRequest,
		tools: [
			{
				defer_loading: true,
				description: 'Read one file',
				input_schema: { properties: { path: { type: 'string' } }, type: 'object' },
				name: 'read_file',
			},
			{ name: 'tool_search', type: 'tool_search_tool_bm25_20251119' },
		] as NonNullable<Anthropic.MessageCreateParams['tools']>,
	})
	expect(result.ok).toBe(true)
	const start = app.requests.find((request) => request.method === 'thread/start')
	expect(start?.params).toEqual(
		expect.objectContaining({
			dynamicTools: expect.arrayContaining([
				expect.objectContaining({
					name: 'claude_tools',
					tools: [
						expect.objectContaining({
							deferLoading: true,
							name: 'read_file',
						}),
					],
					type: 'namespace',
				}),
			]),
		}),
	)
	expect(JSON.stringify(start?.params)).toContain('Use tool_search')
})

test('routes disabled Codex web search through Claude Code discovery instructions', async () => {
	const app = createFakeApp()
	app.webSearchMode = 'disabled'
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage({
		...baseRequest,
		tools: [
			{
				description: 'Search for deferred tools',
				input_schema: { properties: { query: { type: 'string' } }, type: 'object' },
				name: 'ToolSearch',
			},
			{
				defer_loading: true,
				input_schema: { properties: {}, type: 'object' },
				name: 'deferred_tool',
			},
		],
	})
	expect(result.ok).toBe(true)
	const start = app.requests.find((request) => request.method === 'thread/start')
	expect(JSON.stringify(start?.params)).toContain('Codex hosted web search is disabled by the user')
	expect(JSON.stringify(start?.params)).toContain('"name":"claude_tool"')
	expect(JSON.stringify(start?.params)).not.toContain('"name":"claude_tools"')
})

test('resumes parallel tool results under the explicit long-context profile', async () => {
	const app = createFakeApp()
	let startTurn!: (value: unknown) => void
	app.turnStart = new Promise((resolve) => {
		startTurn = resolve
	})
	const bridge = createCodexBridge(app)
	const longContextRequest = { ...baseRequest, model: 'claude-gpt-5.6-luna' }
	const creating = bridge.createMessage(longContextRequest, { contextWindow: 'long' })
	await Bun.sleep(0)
	expect(app.requests.some((request) => request.method === 'turn/start')).toBe(true)
	expect(app.requests.find((request) => request.method === 'thread/start')?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				model_auto_compact_token_limit: 945_000,
				model_context_window: 1_050_000,
			}),
			model: 'gpt-5.6-luna',
		}),
	)
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'old-turn', status: 'completed' },
	})
	const pending = app.requestHandler?.({
		arguments: {
			calls: [
				{ arguments: { pattern: 'src/*.ts' }, name: 'Glob' },
				{ arguments: { path: 'src', pattern: 'Bun.serve' }, name: 'Grep' },
			],
		},
		callId: 'call-1',
		namespace: null,
		threadId: 'thread-1',
		tool: 'claude_parallel',
		turnId: 'turn-1',
	})
	const state = Promise.resolve(pending).then(
		() => 'resolved',
		() => 'rejected',
	)
	expect(await Promise.race([state, Bun.sleep(5).then(() => 'pending')])).toBe('pending')
	startTurn({ turn: { id: 'turn-1' } })
	const first = await creating
	expect(first.ok).toBe(true)
	if (!first.ok) return
	const firstEvents = await events(first.value)
	const toolUses = firstEvents
		.map((event) => event as { content_block?: { id?: string; type?: string } })
		.filter((event) => event.content_block?.type === 'tool_use')
	expect(toolUses).toHaveLength(2)
	const second = await bridge.createMessage(
		{
			...longContextRequest,
			messages: [
				...baseRequest.messages,
				{
					content: toolUses.map((event, index) => ({
						id: event.content_block?.id ?? '',
						input: index === 0 ? { pattern: 'src/*.ts' } : { path: 'src', pattern: 'Bun.serve' },
						name: index === 0 ? 'Glob' : 'Grep',
						type: 'tool_use' as const,
					})),
					role: 'assistant',
				},
				{
					content: toolUses.map((event, index) => ({
						content: `result-${index}`,
						tool_use_id: event.content_block?.id ?? '',
						type: 'tool_result' as const,
					})),
					role: 'user',
				},
			],
		},
		{ contextWindow: 'long' },
	)
	expect(second.ok).toBe(true)
	expect(await pending).toEqual({
		contentItems: [
			{ text: '[1:Glob:success]', type: 'inputText' },
			{ text: 'result-0', type: 'inputText' },
			{ text: '[2:Grep:success]', type: 'inputText' },
			{ text: 'result-1', type: 'inputText' },
		],
		success: true,
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (second.ok) {
		const secondEvents = await events(second.value)
		expect(secondEvents[0]).toEqual(
			expect.objectContaining({
				message: expect.objectContaining({ model: 'claude-gpt-5.6-luna' }),
			}),
		)
	}
})

test('logs a redacted reason when app-server rejects a client tool call', async () => {
	const app = createFakeApp()
	const logs: Parameters<RuntimeLogger>[] = []
	const bridge = createCodexBridge(app, { logger: (...entry) => logs.push(entry) })
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	await Promise.all(
		[
			{},
			{
				arguments: {},
				callId: 'unknown-call',
				threadId: 'unknown-thread',
				tool: 'Glob',
				turnId: 'unknown-turn',
			},
			{
				arguments: {},
				callId: 'private-call',
				threadId: 'thread-1',
				tool: 'missing',
				turnId: 'turn-1',
			},
		].map((params) =>
			expect(Promise.resolve(app.requestHandler?.(params))).resolves.toEqual(
				expect.objectContaining({ success: false }),
			),
		),
	)
	const rejected = logs.filter(([event]) => event === 'codex.tool.reject')
	expect(rejected.map(([, fields]) => fields.reason)).toEqual([
		'invalid_params',
		'unknown_turn',
		'unregistered_tool',
	])
	expect(rejected.every(([, fields, level]) => level === 'error' && !('tool' in fields))).toBe(true)
	expect(rejected.at(-1)?.[1]).toEqual({
		call_id: expect.any(String),
		reason: 'unregistered_tool',
		thread_id: expect.any(String),
		turn_id: expect.any(String),
	})
	expect(JSON.stringify(rejected.at(-1)?.[1])).not.toMatch(/private-call|thread-1|turn-1/)
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (result.ok) await events(result.value)
})

test('fails a pending tool call when its Codex turn completes early', async () => {
	const app = createFakeApp()
	const logs: Parameters<RuntimeLogger>[] = []
	const bridge = createCodexBridge(app, {
		logger: (...entry) => logs.push(entry),
		toolTimeoutMs: 100,
	})
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	const pending = Promise.resolve(
		app.requestHandler?.({
			arguments: { pattern: 'src/*.ts' },
			callId: 'call-1',
			threadId: 'thread-1',
			tool: 'Glob',
			turnId: 'turn-1',
		}),
	)
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	expect(await Promise.race([pending, Bun.sleep(10).then(() => undefined)])).toEqual({
		contentItems: [{ text: 'Claude client tool results timed out.', type: 'inputText' }],
		success: false,
	})
	expect(logs.find(([event]) => event === 'codex.turn.premature')).toEqual([
		'codex.turn.premature',
		expect.objectContaining({ pending_tool_count: 1, reason: 'premature_completion' }),
		'error',
	])
	expect(logs.some(([event]) => event === 'codex.tool.reject')).toBe(false)
	if (!result.ok) return
	const firstEvents = await events(result.value)
	const toolUse = firstEvents.find(
		(event) =>
			(event as { content_block?: { id?: string; type?: string } }).content_block?.type ===
			'tool_use',
	) as { content_block?: { id?: string } } | undefined
	expect(toolUse?.content_block?.id).toBeString()
	const recovered = await bridge.createMessage({
		...baseRequest,
		messages: [
			...baseRequest.messages,
			{
				content: [
					{ id: toolUse?.content_block?.id ?? '', input: {}, name: 'Glob', type: 'tool_use' },
				],
				role: 'assistant',
			},
			{
				content: [
					{
						content: 'expired result',
						tool_use_id: toolUse?.content_block?.id ?? '',
						type: 'tool_result',
					},
				],
				role: 'user',
			},
		],
	})
	expect(recovered.ok).toBe(true)
	if (recovered.ok) {
		app.notifications.get('item/agentMessage/delta')?.({
			delta: 'recovered',
			itemId: 'item-recovered',
			threadId: 'thread-1',
			turnId: 'turn-1',
		})
		app.notifications.get('turn/completed')?.({
			threadId: 'thread-1',
			turn: { id: 'turn-1', status: 'completed' },
		})
		await events(recovered.value)
	}
	expect(logs.some(([event]) => event === 'codex.turn.complete')).toBe(true)
})

test('reports a client tool timeout as an error', async () => {
	const app = createFakeApp()
	const logs: Parameters<RuntimeLogger>[] = []
	const bridge = createCodexBridge(app, {
		logger: (...entry) => logs.push(entry),
		toolTimeoutMs: 1,
	})
	const result = await bridge.createMessage(baseRequest)
	const pending = Promise.resolve(
		app.requestHandler?.({
			arguments: { pattern: 'src/*.ts' },
			callId: 'call-1',
			threadId: 'thread-1',
			tool: 'Glob',
			turnId: 'turn-1',
		}),
	)
	expect(await pending).toEqual(
		expect.objectContaining({
			success: false,
		}),
	)
	expect(logs.find(([event]) => event === 'codex.tool.timeout')).toEqual([
		'codex.tool.timeout',
		expect.objectContaining({ reason: 'timeout' }),
		'error',
	])
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'failed' },
	})
	if (result.ok) await events(result.value)
})

test('returns a non-streaming Anthropic message when streaming is disabled', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const pending = bridge.createMessage({ ...baseRequest, stream: false })
	await Bun.sleep(0)
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'plain response',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('thread/tokenUsage/updated')?.({
		threadId: 'thread-1',
		tokenUsage: {
			last: { cachedInputTokens: 750, inputTokens: 1000, outputTokens: 12 },
			total: { cachedInputTokens: 750, inputTokens: 1000, outputTokens: 12 },
		},
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	const result = await pending
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.headers.get('content-type')).toContain('application/json')
	const message = (await result.value.json()) as Anthropic.Message
	expect(message.content[0]?.type === 'text' ? message.content[0].text : undefined).toBe(
		'plain response',
	)
	expect(message.usage).toEqual(
		expect.objectContaining({
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 750,
			input_tokens: 250,
			output_tokens: 12,
		}),
	)
})

test('keeps the gateway alive and reports the terminal Codex reason', async () => {
	const app = createFakeApp()
	const logs: Parameters<RuntimeLogger>[] = []
	const bridge = createCodexBridge(app, {
		logger: (...entry) => logs.push(entry),
	})
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	app.notifications.get('error')?.({
		error: { message: 'Codex is retrying' },
		threadId: 'thread-1',
		turnId: 'turn-1',
		willRetry: true,
	})
	const message =
		"Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."
	app.notifications.get('error')?.({
		error: { message },
		threadId: 'thread-1',
		turnId: 'turn-1',
		willRetry: false,
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { error: { message }, id: 'turn-1', status: 'failed' },
	})
	expect(await events(result.value)).toContainEqual({
		error: { message, type: 'api_error' },
		type: 'error',
	})
	expect(logs.filter(([event]) => event === 'codex.turn.error')).toEqual([
		['codex.turn.error', expect.objectContaining({ message }), 'error'],
	])
})

test('returns a failed turn completion reason when streaming is disabled', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const pending = bridge.createMessage({ ...baseRequest, stream: false })
	await Bun.sleep(0)
	const message = 'Codex rejected the request'
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { error: { message }, id: 'turn-1', status: 'failed' },
	})
	const result = await pending
	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error).toEqual(expect.objectContaining({ message, status: 502 }))
})

test('preserves Claude Code text prefill after the current user turn', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage({
		...baseRequest,
		messages: [
			{ content: 'Inspect both files', role: 'user' },
			{ content: 'Prefilled answer:', role: 'assistant' },
		],
	})
	expect(result.ok).toBe(true)
	const start = app.requests.find((request) => request.method === 'turn/start')
	expect(JSON.stringify(start?.params)).toContain('client-supplied prefill')
	expect(JSON.stringify(start?.params)).toContain('Prefilled answer:')
})

test('accepts Claude Code system-role instructions after the user turn', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage({
		...baseRequest,
		messages: [
			{ content: 'Inspect both files', role: 'user' },
			{ content: 'Use the requested response format', role: 'system' },
		],
	})
	expect(result.ok).toBe(true)
	const start = app.requests.find((request) => request.method === 'thread/start')
	expect(JSON.stringify(start?.params)).toContain('Use the requested response format')
})

test('continues recovered history when supplied results match the prior tool turn', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage({
		...baseRequest,
		messages: [
			{ content: 'Inspect the repository.', role: 'user' },
			{
				content: [
					{ id: 'toolu_historical', input: {}, name: 'Read', type: 'tool_use' },
					{ id: 'toolu_pending', input: {}, name: 'Grep', type: 'tool_use' },
				],
				role: 'assistant',
			},
			{
				content: [
					{ content: 'historical result', tool_use_id: 'toolu_historical', type: 'tool_result' },
					{ text: 'Continue with the available result.', type: 'text' },
				],
				role: 'user',
			},
		],
	})
	expect(result.ok).toBe(true)
	expect(app.requests.map((request) => request.method)).toEqual([
		'thread/start',
		'thread/inject_items',
		'turn/start',
	])
	const started = app.requests.find((request) => request.method === 'turn/start')
	expect(JSON.stringify(started?.params)).toContain(
		'Continue from the client-supplied conversation history.',
	)
})

test('rejects an unpaired historical tool result', async () => {
	const app = createFakeApp()
	const logs: Parameters<RuntimeLogger>[] = []
	const bridge = createCodexBridge(app, { logger: (...entry) => logs.push(entry) })
	const result = await bridge.createMessage({
		...baseRequest,
		messages: [
			{
				content: [
					{
						content: 'orphan',
						tool_use_id: 'toolu_missing',
						type: 'tool_result',
					},
				],
				role: 'user',
			},
		],
	})
	expect(result.ok).toBe(false)
	if (!result.ok) {
		expect(result.error.message).toBe('tool_result does not match an active Codex tool call')
		expect(result.error.reason).toBe('unmatched_continuation')
	}
	expect(logs.find(([event]) => event === 'codex.tool.reject')?.[1]).toEqual(
		expect.objectContaining({ reason: 'unmatched_continuation' }),
	)
})

test('rejects a stale result paired with a non-adjacent tool call', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const result = await bridge.createMessage({
		...baseRequest,
		messages: [
			{ content: 'Inspect the repository.', role: 'user' },
			{
				content: [
					{
						id: 'toolu_stale',
						input: { file_path: '/tmp/example' },
						name: 'Read',
						type: 'tool_use',
					},
				],
				role: 'assistant',
			},
			{ content: 'Start a different task.', role: 'user' },
			{ content: 'Ready.', role: 'assistant' },
			{
				content: [
					{
						content: 'stale result',
						tool_use_id: 'toolu_stale',
						type: 'tool_result',
					},
				],
				role: 'user',
			},
		],
	})
	expect(result.ok).toBe(false)
	if (!result.ok) {
		expect(result.error.message).toBe('tool_result does not match an active Codex tool call')
	}
})

test('does not resume a persisted thread whose scope omits Claudex base instructions', async () => {
	const app = createFakeApp()
	const registry = LineageRegistry.ephemeral()
	const translated = translateRequest(baseRequest)
	const specs = dynamicToolSpecs(baseRequest.tools)
	expect(translated.ok && specs.ok).toBe(true)
	if (!translated.ok || !specs.ok) return
	registry.touch({
		createdAt: 1,
		lastUsedAt: Date.now(),
		messageHashes: [],
		scopeHash: registry.hash({
			contextWindow: 272_000,
			instructions: translated.value.instructions,
			model: translated.value.model,
			responseModel: 'claude-gpt-5.6-luna',
			tools: specs.value,
			webSearchMode: 'live',
		}),
		threadId: 'legacy-thread',
	})
	const bridge = createCodexBridge(app, { registry })
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	expect(app.requests.at(0)?.method).toBe('thread/start')
})

test('resumes a persisted Codex thread instead of reseeding its transcript', async () => {
	const app = createFakeApp()
	const registry = LineageRegistry.ephemeral()
	const translated = translateRequest(baseRequest)
	const specs = dynamicToolSpecs(baseRequest.tools)
	expect(translated.ok && specs.ok).toBe(true)
	if (!translated.ok || !specs.ok) return
	registry.touch({
		createdAt: 1,
		lastUsedAt: Date.now(),
		messageHashes: [],
		scopeHash: registry.hash({
			contextWindow: 272_000,
			instructions: `${translated.value.instructions}\n\n${toolInstructions({
				clientToolSearch: false,
				codexWebSearchDisabled: false,
				codexWebSearchEnabled: true,
				deferredToolsAvailable: false,
			})}`,
			model: translated.value.model,
			responseModel: 'claude-gpt-5.6-luna',
			tools: specs.value,
			webSearchMode: 'live',
		}),
		threadId: 'thread-1',
	})
	const bridge = createCodexBridge(app, { registry })
	const result = await bridge.createMessage(baseRequest)
	expect(result.ok).toBe(true)
	expect(app.requests.map((request) => request.method)).toEqual(['thread/resume', 'turn/start'])
	const resumed = app.requests.find((request) => request.method === 'thread/resume')
	expect(resumed?.params).toEqual(
		expect.objectContaining({
			config: expect.objectContaining({
				features: expect.objectContaining({
					apps: false,
					multi_agent: false,
					multi_agent_v2: false,
					plugins: false,
				}),
				mcp_servers: { standalone: { enabled: false } },
				model_auto_compact_token_limit: 244_800,
				model_context_window: 272_000,
				plugins: { 'example@example': { enabled: false } },
			}),
		}),
	)
	app.notifications.get('thread/tokenUsage/updated')?.({
		threadId: 'thread-1',
		tokenUsage: {
			last: { cachedInputTokens: 1000, inputTokens: 2000, outputTokens: 20 },
			total: { cachedInputTokens: 5000, inputTokens: 12_000, outputTokens: 120 },
		},
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	expect(bridge.usageSnapshot()).toEqual(
		expect.objectContaining({
			cache_read_input_tokens: 1000,
			input_tokens: 1000,
			output_tokens: 20,
			total_input_tokens: 2000,
		}),
	)
})

test('matches a returned assistant message after a bridge restart', async () => {
	const registry = LineageRegistry.ephemeral()
	const firstApp = createFakeApp()
	const firstBridge = createCodexBridge(firstApp, { registry })
	const first = await firstBridge.createMessage(baseRequest)
	expect(first.ok).toBe(true)
	firstApp.notifications.get('item/agentMessage/delta')?.({
		delta: 'remembered',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	firstApp.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()

	const secondApp = createFakeApp()
	const secondBridge = createCodexBridge(secondApp, { registry })
	const second = await secondBridge.createMessage({
		...baseRequest,
		messages: [
			...baseRequest.messages,
			{ content: [{ text: 'remembered', type: 'text' }], role: 'assistant' },
			{ content: 'What did you remember?', role: 'user' },
		],
	})
	expect(second.ok).toBe(true)
	expect(secondApp.requests.map((request) => request.method)).toEqual([
		'thread/resume',
		'turn/start',
	])
})

test('starts a new thread when replayed assistant history differs from the returned message', async () => {
	const registry = LineageRegistry.ephemeral()
	const firstApp = createFakeApp()
	const firstBridge = createCodexBridge(firstApp, { registry })
	const first = await firstBridge.createMessage(baseRequest)
	expect(first.ok).toBe(true)
	firstApp.notifications.get('item/agentMessage/delta')?.({
		delta: 'remembered',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	firstApp.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	if (first.ok) await first.value.text()

	const secondApp = createFakeApp()
	const secondBridge = createCodexBridge(secondApp, { registry })
	const second = await secondBridge.createMessage({
		...baseRequest,
		messages: [
			...baseRequest.messages,
			{ content: [{ text: 'edited', type: 'text' }], role: 'assistant' },
			{ content: 'What did you remember?', role: 'user' },
		],
	})
	expect(second.ok).toBe(true)
	expect(secondApp.requests.map((request) => request.method)).toEqual([
		'thread/start',
		'thread/inject_items',
		'turn/start',
	])
})

test('unsubscribes a completed thread and resumes it for the next turn', async () => {
	const app = createFakeApp()
	const bridge = createCodexBridge(app)
	const first = await bridge.createMessage(baseRequest)
	expect(first.ok).toBe(true)
	app.notifications.get('item/agentMessage/delta')?.({
		delta: 'remembered',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	app.notifications.get('turn/completed')?.({
		threadId: 'thread-1',
		turn: { id: 'turn-1', status: 'completed' },
	})
	await Bun.sleep(0)
	const second = await bridge.createMessage({
		...baseRequest,
		messages: [
			...baseRequest.messages,
			{ content: [{ text: 'remembered', type: 'text' }], role: 'assistant' },
			{ content: 'Continue.', role: 'user' },
		],
	})
	expect(second.ok).toBe(true)
	expect(app.requests.map((request) => request.method)).toEqual([
		'thread/start',
		'turn/start',
		'thread/unsubscribe',
		'thread/resume',
		'turn/start',
	])
})
