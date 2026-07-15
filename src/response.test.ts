import { expect, test } from 'bun:test'

import { collectAnthropicResponse } from './response.ts'
import type { ResponsesEvent } from './protocol.ts'

function responseBody(events: readonly ResponsesEvent[]): ReadableStream<Uint8Array> {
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
	expect(result.value.content).toEqual([{ text: 'Hello world', type: 'text' }])
	expect(result.value.usage).toEqual({ input_tokens: 7, output_tokens: 3 })
	expect(result.value.stop_reason).toBe('end_turn')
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
		{ id: 'call_1', input: { city: 'Paris' }, name: 'get_weather', type: 'tool_use' },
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
				type: 'response.output_item.done',
			},
			{ response: { status: 'completed' }, type: 'response.completed' },
		]),
		'gpt-5.6-luna',
	)

	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.status).toBe(502)
})
