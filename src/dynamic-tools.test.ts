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
		description: 'Find files',
		input_schema: {
			properties: { pattern: { type: 'string' } },
			required: ['pattern'],
			type: 'object',
		},
		name: 'Glob',
	},
	{
		description: 'Search files',
		input_schema: {
			properties: { path: { type: 'string' }, pattern: { type: 'string' } },
			required: ['pattern'],
			type: 'object',
		},
		name: 'Grep',
	},
]

test('registers client tools plus the structured parallel aggregate', () => {
	const result = dynamicToolSpecs(tools)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.map((tool) => tool.name)).toEqual([
		'Glob',
		'Grep',
		'claude_tool',
		PARALLEL_TOOL_NAME,
	])
	const instructions = toolInstructions({
		clientToolSearch: false,
		codexWebSearchDisabled: false,
		codexWebSearchEnabled: false,
		deferredToolsAvailable: false,
	})
	expect(instructions).toContain('exactly once')
	expect(instructions).toContain('Pipe output through head, tail, or grep to reduce result size.')
	expect(instructions).toContain(
		'Use offset and limit parameters to read only the sections you need.',
	)
	for (const [call, reason] of [
		[
			{
				arguments: { pattern: 'src/*.ts' },
				callId: 'call-namespace',
				namespace: 'other',
				threadId: 'thread-1',
				tool: 'Glob',
				turnId: 'turn-1',
			},
			'unknown_namespace',
		],
		[
			{
				arguments: { calls: [] as [] },
				callId: 'call-invalid',
				namespace: null,
				threadId: 'thread-1',
				tool: PARALLEL_TOOL_NAME,
				turnId: 'turn-1',
			},
			'invalid_dispatch',
		],
	] as const) {
		const rejected = new DynamicToolBridge().suspend(call, new Set(['Glob', 'Grep']))
		expect(rejected.ok).toBe(false)
		if (!rejected.ok) expect(rejected.error.reason).toBe(reason)
	}
})

test('expands one app-server batch into parallel Claude tool uses and aggregates results', async () => {
	const bridge = new DynamicToolBridge()
	const suspended = bridge.suspend(
		{
			arguments: {
				calls: [
					{ arguments: { pattern: 'src/*.ts' }, name: 'Glob' },
					{ arguments: { path: 'src', pattern: 'Bun.serve' }, name: 'Grep' },
				],
			},
			callId: 'call-1',
			namespace: null,
			threadId: 'thread-1',
			tool: PARALLEL_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['Glob', 'Grep']),
	)
	expect(suspended.ok).toBe(true)
	if (!suspended.ok) return
	expect(suspended.value.toolUses).toHaveLength(2)
	expect(bridge.pendingCount).toBe(1)
	const [first, second] = suspended.value.toolUses
	expect(first?.id).toStartWith('toolu_')
	expect(second?.id).toStartWith('toolu_')
	expect(first?.id).not.toBe(second?.id)
	expect(
		bridge.resume([
			{
				content: [{ content: 'unrelated', tool_use_id: 'toolu_unrelated', type: 'tool_result' }],
				role: 'user',
			},
		]),
	).toEqual({ ok: true, value: false })
	expect(bridge.pendingCount).toBe(1)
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
			{ text: '[1:Glob:success]', type: 'inputText' },
			{ text: 'alpha', type: 'inputText' },
			{ text: '[2:Grep:success]', type: 'inputText' },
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
			namespace: null,
			threadId: 'thread-1',
			tool: 'ToolSearch',
			turnId: 'turn-1',
		},
		new Set(['ToolSearch']),
	)
	expect(search.ok).toBe(true)
	if (!search.ok) return
	const searchId = search.value.toolUses[0]?.id ?? ''
	expect(
		bridge.discoveredTools([
			{
				content: [{ content: 'no reference', tool_use_id: searchId, type: 'tool_result' }],
				role: 'user',
			},
		]),
	).toEqual(new Set())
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
			namespace: null,
			threadId: 'thread-1',
			tool: CLIENT_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['ToolSearch', 'WebSearch']),
	)
	expect(dispatched.ok).toBe(true)
	if (dispatched.ok) expect(dispatched.value.toolUses[0]?.name).toBe('WebSearch')
	const undiscovered = bridge.suspend(
		{
			arguments: { arguments: { query: 'UTC date' }, name: 'WebSearch' },
			callId: 'call-undiscovered',
			namespace: null,
			threadId: 'thread-1',
			tool: CLIENT_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['ToolSearch']),
	)
	expect(undiscovered.ok).toBe(false)
	if (!undiscovered.ok) expect(undiscovered.error.reason).toBe('unregistered_tool')
})

test('does not resume a parallel batch until every result arrives', () => {
	const bridge = new DynamicToolBridge()
	const suspended = bridge.suspend(
		{
			arguments: {
				calls: [
					{ arguments: { pattern: 'src/*.ts' }, name: 'Glob' },
					{ arguments: { path: 'src', pattern: 'Bun.serve' }, name: 'Grep' },
				],
			},
			callId: 'call-1',
			namespace: null,
			threadId: 'thread-1',
			tool: PARALLEL_TOOL_NAME,
			turnId: 'turn-1',
		},
		new Set(['Glob', 'Grep']),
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
	if (!resumed.ok) expect(resumed.error.reason).toBe('incomplete_batch')
	const other = bridge.suspend(
		{
			arguments: { pattern: 'src/*.ts' },
			callId: 'call-2',
			namespace: null,
			threadId: 'thread-2',
			tool: 'Glob',
			turnId: 'turn-2',
		},
		new Set(['Glob']),
	)
	expect(other.ok).toBe(true)
	if (!other.ok) return
	const crossed = bridge.resume([
		{
			content: [
				{
					content: 'first batch',
					tool_use_id: suspended.value.toolUses[0]?.id ?? '',
					type: 'tool_result',
				},
				{
					content: 'second batch',
					tool_use_id: other.value.toolUses[0]?.id ?? '',
					type: 'tool_result',
				},
			],
			role: 'user',
		},
	])
	expect(crossed.ok).toBe(false)
	if (!crossed.ok) expect(crossed.error.reason).toBe('cross_batch_result')
	bridge.expire()
})

test('expires unresolved calls with a failed app-server result', async () => {
	const bridge = new DynamicToolBridge()
	const suspended = bridge.suspend(
		{
			arguments: { path: 'src', pattern: 'Bun.serve' },
			callId: 'call-1',
			namespace: null,
			threadId: 'thread-1',
			tool: 'Grep',
			turnId: 'turn-1',
		},
		new Set(['Grep']),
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
