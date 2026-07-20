import { expect, test } from 'bun:test'

import {
	type ServerOptions,
	claudeWebSearchHeaders,
	claudeWebSearchRequest,
	createServer,
	messageProvider,
	modelList,
	roughEstimateResponse,
	toolLogFields,
} from './server.ts'

const testPort = (): number =>
	10_000 + (Number.parseInt(crypto.randomUUID().slice(0, 4), 16) % 40_000)

const emptyUsage = () => ({
	cache_read_input_tokens: 0,
	estimated_cost_usd: 0,
	input_tokens: 0,
	models: [],
	output_tokens: 0,
	started_at: '1970-01-01T00:00:00.000Z',
	total_input_tokens: 0,
	turns: 0,
	updated_at: null,
})

const unusedClaudeClient: ServerOptions['claudeClient'] = {
	createMessage: () => Promise.resolve({ ok: true, value: Response.json({}) }),
}

const unusedCodexBridge: ServerOptions['codexBridge'] = {
	createMessage: () => Promise.resolve({ ok: true, value: Response.json({}) }),
	getWebSearchMode: () => 'live',
	usageSnapshot: emptyUsage,
}

test('summarizes tool routing capabilities without logging tool definitions', () => {
	expect(
		toolLogFields([
			{ input_schema: {}, name: 'ToolSearch' },
			{ defer_loading: true, input_schema: {}, name: 'WebSearch' },
			{ name: 'tool_search', type: 'tool_search_tool_bm25_20251119' },
			{ name: 'web_search', type: 'web_search_20250305' },
		]),
	).toEqual({
		client_tool_search: true,
		client_tool_search_deferred: false,
		client_web_search: true,
		deferred_tool_count: 1,
		hosted_tool_count: 2,
		hosted_tool_search_count: 1,
		hosted_web_search_count: 1,
	})
})

test('advertises exactly the three canonical GPT models', () => {
	const result = modelList() as {
		data: {
			capabilities: {
				context_management: {
					compact_20260112: { supported: boolean }
					supported: boolean
				}
			}
			id: string
			max_input_tokens: number
			max_tokens: number
			type: string
		}[]
		has_more: boolean
	}
	expect(result.has_more).toBe(false)
	expect(result.data).toHaveLength(3)
	expect(result.data.every((model) => model.id.startsWith('claude-gpt-'))).toBe(true)
	expect(result.data.some((model) => model.id.startsWith('anthropic-'))).toBe(false)
	expect(result.data.some((model) => model.id.endsWith('-1m'))).toBe(false)
	expect(result.data.some((model) => model.id.includes('[1m]'))).toBe(false)
	expect(
		result.data.every(
			(model) =>
				model.capabilities.context_management.supported &&
				model.capabilities.context_management.compact_20260112.supported,
		),
	).toBe(true)
	expect(result.data.find((model) => model.id === 'claude-gpt-5.6-luna')).toEqual(
		expect.objectContaining({ max_input_tokens: 272_000, max_tokens: 128_000, type: 'model' }),
	)
})

test('routes hosted web search to the configured provider', () => {
	const webSearch = {
		max_tokens: 256,
		messages: [{ content: 'Search.', role: 'user' as const }],
		model: 'claude-gpt-5.6-luna',
		tools: [{ max_uses: 8, name: 'web_search', type: 'web_search_20250305' as const }],
	}
	expect(messageProvider(webSearch, 'disabled')).toBe('claude-web-search')
	expect(messageProvider(webSearch, undefined)).toBe('claude-web-search')
	for (const mode of ['cached', 'indexed', 'live'] as const) {
		expect(messageProvider(webSearch, mode)).toBe('codex')
	}
	expect(messageProvider({ model: webSearch.model }, 'disabled')).toBe('codex')
	expect(messageProvider({ model: 'claude-gpt-unknown' }, 'disabled')).toBe('codex')
	for (const model of ['haiku', 'sonnet', 'opus', 'fable', 'claude-fable-5']) {
		expect(messageProvider({ ...webSearch, model }, 'disabled')).toBe('claude')
	}
})

test('removes GPT-specific beta headers from the Claude web-search fallback', () => {
	const headers = claudeWebSearchHeaders(
		new Headers({
			'anthropic-beta': 'context-1m,tool-search-tool-2025-10-19',
			'anthropic-version': '2023-06-01',
			authorization: 'Bearer local',
		}),
	)
	expect([...headers]).toEqual([['anthropic-version', '2023-06-01']])
})

test('removes GPT effort and selects Haiku for the Claude web-search fallback', () => {
	expect(
		claudeWebSearchRequest({
			max_tokens: 256,
			model: 'claude-gpt-5.6-luna',
			output_config: { effort: 'max' },
		}),
	).toEqual({ max_tokens: 256, model: 'haiku' })
})

test('marks local token counts as rough estimates', async () => {
	const response = roughEstimateResponse({ input_tokens: 42 })
	expect(response.headers.get('x-claudex-token-count')).toBe('rough-estimate')
	expect(await response.json()).toEqual({ input_tokens: 42 })
})

test('requires bearer or API-key authentication and returns an Anthropic JSON error', async () => {
	const server = createServer({
		authToken: 'gateway-token',
		claudeClient: unusedClaudeClient,
		codexBridge: unusedCodexBridge,
		port: testPort(),
	})
	try {
		const unauthorized = await fetch(new Request(new URL('/v1/models', server.url).href))
		expect(unauthorized.status).toBe(401)
		expect(unauthorized.headers.get('content-type')).toBe('application/json')
		expect(await unauthorized.json()).toEqual({
			error: { message: 'Unauthorized', type: 'invalid_request_error' },
			type: 'error',
		})

		const apiKeyAuthorized = await fetch(
			new Request(new URL('/v1/models', server.url).href, {
				headers: { 'x-api-key': 'gateway-token' },
			}),
		)
		expect(apiKeyAuthorized.status).toBe(200)

		const bearerAuthorized = await fetch(
			new Request(new URL('/v1/models', server.url).href, {
				headers: { authorization: 'Bearer gateway-token' },
			}),
		)
		expect(bearerAuthorized.status).toBe(200)
	} finally {
		await server.stop(true)
	}
})

test('applies authenticated plugin controls to the matching Claude Code session', async () => {
	const sessionId = '22b6b315-b375-4ca4-84c5-3f1f34d84c6b'
	const turns: unknown[] = []
	const codexBridge: ServerOptions['codexBridge'] = {
		createMessage: (_request, controls) => {
			turns.push(controls)
			return Promise.resolve({ ok: true, value: Response.json({ ok: true }) })
		},
		getWebSearchMode: () => 'live',
		usageSnapshot: emptyUsage,
	}
	const server = createServer({
		authToken: 'gateway-token',
		claudeClient: unusedClaudeClient,
		codexBridge,
		logger: () => undefined,
		port: testPort(),
	})
	const request = (path: string, body: unknown, headers: Record<string, string> = {}) =>
		fetch(
			new Request(new URL(path, server.url).href, {
				body: JSON.stringify(body),
				headers: {
					authorization: 'Bearer gateway-token',
					'content-type': 'application/json',
					...headers,
				},
				method: 'POST',
			}),
		)
	try {
		const fastWarning = await request('/v1/claudex/session-control', {
			argument: '',
			command: 'fast',
			session_id: sessionId,
		})
		expect(fastWarning.status).toBe(200)
		expect(await fastWarning.json()).toEqual(
			expect.objectContaining({
				message: expect.stringContaining('Run /claudex:fast again'),
				settings: { compaction: 'claude', contextWindow: 'auto', fast: false },
			}),
		)
		const fast = await request('/v1/claudex/session-control', {
			argument: '',
			command: 'fast',
			session_id: sessionId,
		})
		expect(fast.status).toBe(200)
		expect(await fast.json()).toEqual(
			expect.objectContaining({
				settings: { compaction: 'claude', contextWindow: 'auto', fast: true },
			}),
		)
		const contextWarning = await request('/v1/claudex/session-control', {
			argument: '252k',
			command: 'contextwindow',
			session_id: sessionId,
		})
		expect(contextWarning.status).toBe(200)
		expect(await contextWarning.json()).toEqual(
			expect.objectContaining({
				message: expect.stringContaining('compacts at 244,800'),
				settings: { compaction: 'claude', contextWindow: 'auto', fast: true },
			}),
		)
		const context = await request('/v1/claudex/session-control', {
			argument: '252k',
			command: 'contextwindow',
			session_id: sessionId,
		})
		expect(context.status).toBe(200)
		expect(await context.json()).toEqual(
			expect.objectContaining({
				message: expect.stringContaining('Context set to 252K'),
				settings: { compaction: 'claude', contextWindow: 'standard', fast: true },
			}),
		)
		const compaction = await request('/v1/claudex/session-control', {
			argument: 'codex',
			command: 'compaction',
			session_id: sessionId,
		})
		expect(compaction.status).toBe(200)
		expect(await compaction.json()).toEqual(
			expect.objectContaining({
				message: expect.stringContaining('next built-in /compact'),
				settings: { compaction: 'codex', contextWindow: 'standard', fast: true },
			}),
		)
		const message = await request(
			'/v1/messages',
			{
				max_tokens: 64,
				messages: [{ content: 'Hello', role: 'user' }],
				model: 'claude-gpt-5.6-luna',
			},
			{ 'x-claude-code-session-id': sessionId },
		)
		expect(message.status).toBe(200)
		expect(turns).toHaveLength(1)
		expect(turns[0]).toEqual(
			expect.objectContaining({
				compaction: 'codex',
				contextWindow: 'standard',
				fast: true,
				sessionId,
			}),
		)
		expect((turns[0] as { readonly signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal)
	} finally {
		await server.stop(true)
	}
})

test('preserves Claude SSE terminal order while filtering hop-by-hop response headers', async () => {
	const upstreamBody = [
		'event: message_delta',
		'data: {"type":"message_delta"}',
		'',
		'event: message_stop',
		'data: {"type":"message_stop"}',
		'',
		'',
	].join('\n')
	const claudeClient: ServerOptions['claudeClient'] = {
		createMessage: () =>
			Promise.resolve({
				ok: true,
				value: new Response(upstreamBody, {
					headers: {
						connection: 'keep-alive',
						'content-encoding': 'identity',
						'content-length': '999',
						'content-type': 'text/event-stream',
						'x-upstream-request-id': 'request-1',
					},
					status: 206,
					statusText: 'Partial Content',
				}),
			}),
	}
	const server = createServer({
		authToken: 'gateway-token',
		claudeClient,
		codexBridge: unusedCodexBridge,
		logger: () => undefined,
		port: testPort(),
	})
	try {
		const response = await fetch(
			new Request(new URL('/v1/messages', server.url).href, {
				body: JSON.stringify({
					max_tokens: 64,
					messages: [{ content: 'Hello', role: 'user' }],
					model: 'haiku',
					stream: true,
				}),
				headers: {
					authorization: 'Bearer gateway-token',
					'content-type': 'application/json',
				},
				method: 'POST',
			}),
		)
		expect(response.status).toBe(206)
		expect(response.statusText).toBe('Partial Content')
		expect(response.headers.get('content-encoding')).toBeNull()
		expect(response.headers.get('content-length')).not.toBe('999')
		expect(response.headers.get('x-upstream-request-id')).toBe('request-1')
		expect(await response.text()).toBe(upstreamBody)
	} finally {
		await server.stop(true)
	}
})
