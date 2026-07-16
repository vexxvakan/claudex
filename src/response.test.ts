import { expect, test } from 'bun:test'

import { collectAnthropicResponse } from './response.ts'

function responseBody(events: readonly unknown[]): ReadableStream<Uint8Array> {
	const payload = events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join('')
	const body = new Response(payload).body
	if (body === null) throw new Error('test response has no body')
	return body
}

test('collects streamed text and usage into an Anthropic response', async () => {
	const result = await collectAnthropicResponse(
		responseBody([
			{ response: { id: 'resp_1', model: 'gpt-5.6-luna' }, type: 'response.created' },
			{ item: { type: 'message' }, type: 'response.output_item.added' },
			{ part: { type: 'output_text' }, type: 'response.content_part.added' },
			{ delta: 'Hello', type: 'response.output_text.delta' },
			{ delta: ' world', type: 'response.output_text.delta' },
			{ text: 'Hello world', type: 'response.output_text.done' },
			{
				item: { content: [{ text: 'Hello world', type: 'output_text' }], type: 'message' },
				type: 'response.output_item.done',
			},
			{
				response: {
					id: 'resp_1',
					model: 'gpt-5.6-luna',
					status: 'completed',
					usage: { input_tokens: 7, output_tokens: 3 },
				},
				type: 'response.completed',
			},
		]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.content).toEqual([{ citations: null, text: 'Hello world', type: 'text' }])
	expect(result.value.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 })
	expect(result.value.stop_reason).toBe('end_turn')
})

test('keeps reasoning summaries as thinking content before text', async () => {
	const result = await collectAnthropicResponse(
		responseBody([
			{
				item: { id: 'rs_1', type: 'reasoning' },
				type: 'response.output_item.added',
			},
			{
				part: { text: '', type: 'summary_text' },
				type: 'response.reasoning_summary_part.added',
			},
			{ delta: 'I am checking the arithmetic.', type: 'response.reasoning_summary_text.delta' },
			{
				text: 'I am checking the arithmetic.',
				type: 'response.reasoning_summary_text.done',
			},
			{
				item: { id: 'rs_1', type: 'reasoning' },
				type: 'response.output_item.done',
			},
			{ item: { type: 'message' }, type: 'response.output_item.added' },
			{ part: { type: 'output_text' }, type: 'response.content_part.added' },
			{ delta: 'The result is 42.', type: 'response.output_text.delta' },
			{
				item: { content: [{ text: 'The result is 42.', type: 'output_text' }], type: 'message' },
				type: 'response.output_item.done',
			},
			{
				response: { status: 'completed', usage: { input_tokens: 7, output_tokens: 12 } },
				type: 'response.completed',
			},
		]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.content).toEqual([
		{
			signature: expect.stringContaining('claudex:v1:'),
			thinking: 'I am checking the arithmetic.',
			type: 'thinking',
		},
		{ citations: null, text: 'The result is 42.', type: 'text' },
	])
})

test('collects function call argument deltas into tool_use input', async () => {
	const result = await collectAnthropicResponse(
		responseBody([
			{
				item: {
					arguments: '',
					call_id: 'call_1',
					id: 'fc_1',
					name: 'get_weather',
					type: 'function_call',
				},
				type: 'response.output_item.added',
			},
			{ delta: '{"city":"', item_id: 'fc_1', type: 'response.function_call_arguments.delta' },
			{ delta: 'Paris"}', item_id: 'fc_1', type: 'response.function_call_arguments.delta' },
			{
				arguments: '{"city":"Paris"}',
				item_id: 'fc_1',
				name: 'get_weather',
				type: 'response.function_call_arguments.done',
			},
			{
				item: {
					arguments: '{"city":"Paris"}',
					call_id: 'call_1',
					id: 'fc_1',
					name: 'get_weather',
					type: 'function_call',
				},
				output_index: 0,
				type: 'response.output_item.done',
			},
			{
				response: { status: 'completed', usage: { input_tokens: 4, output_tokens: 2 } },
				type: 'response.completed',
			},
		]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.stop_reason).toBe('tool_use')
	expect(result.value.content).toEqual([
		{
			caller: { type: 'direct' },
			id: 'call_1',
			input: { city: 'Paris' },
			name: 'get_weather',
			type: 'tool_use',
		},
	])
})

test('rejects incomplete or invalid tool JSON instead of emitting malformed input', async () => {
	const result = await collectAnthropicResponse(
		responseBody([
			{
				item: { call_id: 'call_1', id: 'fc_1', name: 'tool', type: 'function_call' },
				type: 'response.output_item.added',
			},
			{
				item: {
					arguments: '{not-json',
					call_id: 'call_1',
					id: 'fc_1',
					name: 'tool',
					type: 'function_call',
				},
				output_index: 1,
				type: 'response.output_item.done',
			},
			{ response: { status: 'completed' }, type: 'response.completed' },
		]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.status).toBe(502)
})

test('maps web search and tool search output items into Anthropic hosted-tool blocks', async () => {
	const result = await collectAnthropicResponse(
		responseBody([
			{
				item: {
					action: {
						queries: ['current protocol'],
						sources: [{ type: 'url', url: 'https://example.test/source' }],
						type: 'search',
					},
					id: 'ws_1',
					status: 'completed',
					type: 'web_search_call',
				},
				output_index: 0,
				type: 'response.output_item.done',
			},
			{
				item: {
					arguments: { query: 'weather' },
					call_id: 'ts_call_1',
					execution: 'server',
					id: 'ts_1',
					status: 'completed',
					type: 'tool_search_call',
				},
				output_index: 1,
				type: 'response.output_item.done',
			},
			{
				item: {
					call_id: 'ts_call_1',
					execution: 'server',
					id: 'tso_1',
					status: 'completed',
					tools: [
						{
							name: 'get_weather',
							parameters: { type: 'object' },
							strict: true,
							type: 'function',
						},
					],
					type: 'tool_search_output',
				},
				output_index: 2,
				type: 'response.output_item.done',
			},
			{ response: { status: 'completed' }, type: 'response.completed' },
		]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.content.map((block) => block.type)).toEqual([
		'server_tool_use',
		'web_search_tool_result',
		'server_tool_use',
		'tool_search_tool_result',
	])
	expect(result.value.content[3]).toMatchObject({
		content: {
			tool_references: [{ tool_name: 'get_weather', type: 'tool_reference' }],
		},
	})
})

test('returns a terminal error for failed Codex streams', async () => {
	const result = await collectAnthropicResponse(
		responseBody([{ code: 'server_error', message: 'backend failed', param: null, type: 'error' }]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.message).toContain('backend failed')
})
