import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'

import {
	CLIENT_TOOL_NAME,
	DynamicToolBridge,
	CLIENT_TOOL_NAMESPACE,
	PARALLEL_TOOL_NAME,
	dynamicToolSpecs,
	dynamicToolNames,
	hasDeferredTools,
	toolInstructions,
} from './dynamic-tools.ts'

const tools: Anthropic.MessageCreateParams['tools'] = [
	{
		description: 'Read one file',
		input_schema: {
			properties: { path: { type: 'string' } },
			required: ['path'],
			type: 'object',
		},
		name: 'read_file',
	},
	{
		description: 'List files',
		input_schema: { properties: {}, type: 'object' },
		name: 'list_files',
	},
]

test('registers client tools plus the structured parallel aggregate', () => {
	const result = dynamicToolSpecs(tools)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.map((tool) => tool.name)).toEqual([
		'read_file',
		'list_files',
		'claude_tool',
		PARALLEL_TOOL_NAME,
	])
	expect(
		toolInstructions({
			clientToolSearch: false,
			codexWebSearchDisabled: false,
			codexWebSearchEnabled: false,
			deferredToolsAvailable: false,
		}),
	).toContain('exactly once')
})

test('expands one app-server batch into parallel Claude tool uses and aggregates results', async () => {
	const bridge = new DynamicToolBridge()
	const suspended = bridge.suspend(
		{
			arguments: {
				calls: [
					{ arguments: { path: 'a.ts' }, name: 'read_file' },
					{ arguments: {}, name: 'list_files' },
				],
			},
			callId: 'call-1',
			threadId: 'thread-1',
			tool: PARALLEL_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['read_file', 'list_files']),
	)
	expect(suspended.ok).toBe(true)
	if (!suspended.ok) return
	expect(suspended.value.toolUses).toHaveLength(2)
	expect(bridge.pendingCount).toBe(1)
	const [first, second] = suspended.value.toolUses
	const resumed = bridge.resume([
		{
			content: [
				{
					content: 'alpha',
					tool_use_id: first?.id ?? '',
					type: 'tool_result',
				},
				{
					content: [{ text: 'beta', type: 'text' }],
					tool_use_id: second?.id ?? '',
					type: 'tool_result',
				},
			],
			role: 'user',
		},
	])
	expect(resumed).toEqual({ ok: true, value: true })
	expect(await suspended.value.output).toEqual({
		contentItems: [
			{ text: '[1:read_file:success]', type: 'inputText' },
			{ text: 'alpha', type: 'inputText' },
			{ text: '[2:list_files:success]', type: 'inputText' },
			{ text: 'beta', type: 'inputText' },
		],
		success: true,
	})
	expect(bridge.pendingCount).toBe(0)
})

test('routes a client-discovered tool through the stable dispatcher', async () => {
	const bridge = new DynamicToolBridge()
	const search = bridge.suspend(
		{
			arguments: { query: 'web search' },
			callId: 'call-search',
			threadId: 'thread-1',
			tool: 'ToolSearch',
			turnId: 'turn-1',
		},
		new Set(['ToolSearch']),
	)
	expect(search.ok).toBe(true)
	if (!search.ok) return
	const searchId = search.value.toolUses[0]?.id ?? ''
	const messages: Anthropic.MessageCreateParams['messages'] = [
		{
			content: [
				{
					content: [{ tool_name: 'WebSearch', type: 'tool_reference' }],
					tool_use_id: searchId,
					type: 'tool_result',
				},
			],
			role: 'user',
		},
	]
	expect(bridge.discoveredTools(messages)).toEqual(new Set(['WebSearch']))
	expect(bridge.resume(messages)).toEqual({ ok: true, value: true })
	expect(await search.value.output).toEqual({
		contentItems: [
			{ text: '[1:ToolSearch:success]', type: 'inputText' },
			{ text: '[tool_reference:WebSearch]', type: 'inputText' },
		],
		success: true,
	})
	const dispatched = bridge.suspend(
		{
			arguments: { arguments: { query: 'UTC date' }, name: 'WebSearch' },
			callId: 'call-web',
			threadId: 'thread-1',
			tool: CLIENT_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['ToolSearch', 'WebSearch']),
	)
	expect(dispatched.ok).toBe(true)
	if (dispatched.ok) expect(dispatched.value.toolUses[0]?.name).toBe('WebSearch')
})

test('does not resume a parallel batch until every result arrives', () => {
	const bridge = new DynamicToolBridge()
	const suspended = bridge.suspend(
		{
			arguments: {
				calls: [
					{ arguments: {}, name: 'read_file' },
					{ arguments: {}, name: 'list_files' },
				],
			},
			callId: 'call-1',
			threadId: 'thread-1',
			tool: PARALLEL_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['read_file', 'list_files']),
	)
	expect(suspended.ok).toBe(true)
	if (!suspended.ok) return
	const resumed = bridge.resume([
		{
			content: [
				{
					content: 'only one',
					tool_use_id: suspended.value.toolUses[0]?.id ?? '',
					type: 'tool_result',
				},
			],
			role: 'user',
		},
	])
	expect(resumed.ok).toBe(false)
	if (!resumed.ok) expect(resumed.error.message).toBe('parallel tool response is incomplete')
})

test('expires unresolved calls with a failed app-server result', async () => {
	const bridge = new DynamicToolBridge()
	const suspended = bridge.suspend(
		{
			arguments: {},
			callId: 'call-1',
			threadId: 'thread-1',
			tool: 'read_file',
			turnId: 'turn-1',
		},
		new Set(['read_file']),
	)
	expect(suspended.ok).toBe(true)
	if (!suspended.ok) return
	bridge.expire()
	expect(await suspended.value.output).toEqual({
		contentItems: [{ text: 'Claude client tool results timed out.', type: 'inputText' }],
		success: false,
	})
	expect(bridge.pendingCount).toBe(0)
})

test('rejects tool semantics without an app-server mapping', () => {
	const result = dynamicToolSpecs([
		{ name: 'web_search', type: 'web_search_20250305' },
	] as Anthropic.MessageCreateParams['tools'])
	expect(result.ok).toBe(false)
	if (!result.ok) {
		expect(result.error.message).toBe(
			'hosted tool web_search_20250305 is unsupported by Codex app-server',
		)
	}
	for (const tool of [
		{ eager_input_streaming: true, input_schema: { type: 'object' as const }, name: 'custom' },
		{ input_examples: [{}], input_schema: { type: 'object' as const }, name: 'custom' },
	]) {
		expect(dynamicToolSpecs([tool]).ok).toBe(false)
	}
})

test('registers deferred client tools in a searchable namespace for BM25 tool search', () => {
	const result = dynamicToolSpecs([
		{
			defer_loading: true,
			description: 'Read one file',
			input_schema: { properties: { path: { type: 'string' } }, type: 'object' },
			name: 'read_file',
		},
		{
			input_schema: { properties: {}, type: 'object' },
			name: 'list_files',
		},
		{ name: 'tool_search', type: 'tool_search_tool_bm25_20251119' },
	] as Anthropic.MessageCreateParams['tools'])
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value).toEqual([
		expect.objectContaining({ name: 'list_files', type: 'function' }),
		expect.objectContaining({ name: 'claude_tool', type: 'function' }),
		expect.objectContaining({ name: PARALLEL_TOOL_NAME, type: 'function' }),
		{
			description: 'Claude Code client tools available through hosted tool discovery.',
			name: CLIENT_TOOL_NAMESPACE,
			tools: [
				expect.objectContaining({
					deferLoading: true,
					name: 'read_file',
					type: 'function',
				}),
			],
			type: 'namespace',
		},
	])
	expect(dynamicToolNames(result.value)).toEqual(new Set(['list_files', 'read_file']))
	expect(hasDeferredTools(result.value)).toBe(true)
	expect(
		toolInstructions({
			clientToolSearch: false,
			codexWebSearchDisabled: false,
			codexWebSearchEnabled: false,
			deferredToolsAvailable: true,
		}),
	).toContain('Use tool_search')
})

test('rejects deferred client tools without BM25 discovery', () => {
	const result = dynamicToolSpecs([
		{
			defer_loading: true,
			input_schema: { properties: {}, type: 'object' },
			name: 'read_file',
		},
	] as Anthropic.MessageCreateParams['tools'])
	expect(result.ok).toBe(false)
	if (!result.ok) {
		expect(result.error.message).toBe('deferred client tools require a ToolSearch declaration')
	}
})

test('accepts Claude Code client ToolSearch with deferred tools', () => {
	const result = dynamicToolSpecs([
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
	] as Anthropic.MessageCreateParams['tools'])
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(hasDeferredTools(result.value)).toBe(false)
	expect(result.value.map((tool) => tool.name)).toEqual([
		'ToolSearch',
		'claude_tool',
		'claude_parallel',
	])
})

test('rejects regex tool search instead of changing its semantics to BM25', () => {
	const result = dynamicToolSpecs([
		{ name: 'tool_search', type: 'tool_search_tool_regex_20251119' },
	] as Anthropic.MessageCreateParams['tools'])
	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.message).toContain('requires regex discovery')
})
