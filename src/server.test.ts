import { expect, test } from 'bun:test'

import {
	claudeWebSearchHeaders,
	claudeWebSearchRequest,
	messageProvider,
	modelList,
	roughEstimateResponse,
	toolLogFields,
} from './server.ts'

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

test('advertises current model limits and canonical 1M identities', () => {
	const result = modelList() as {
		data: {
			id: string
			max_input_tokens: number
			max_tokens: number
			type: string
		}[]
		has_more: boolean
	}
	expect(result.has_more).toBe(false)
	expect(result.data).toHaveLength(6)
	expect(result.data.every((model) => model.id.startsWith('claude-gpt-'))).toBe(true)
	expect(result.data.some((model) => model.id.startsWith('anthropic-'))).toBe(false)
	expect(result.data.find((model) => model.id === 'claude-gpt-5.6-luna')).toEqual(
		expect.objectContaining({ max_input_tokens: 200_000, max_tokens: 128_000, type: 'model' }),
	)
	expect(result.data.find((model) => model.id === 'claude-gpt-5.6-luna-1m[1m]')).toEqual(
		expect.objectContaining({
			max_input_tokens: 1_050_000,
			max_tokens: 128_000,
			type: 'model',
		}),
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
