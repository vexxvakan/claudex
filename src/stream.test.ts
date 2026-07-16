import { expect, test } from 'bun:test'

import { createAnthropicStream } from './stream.ts'

function responseBody(events: readonly unknown[]): ReadableStream<Uint8Array> {
	const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
	const body = new Response(payload).body
	if (body === null) throw new Error('test response has no body')
	return body
}

async function streamEvents(
	body: ReadableStream<Uint8Array>,
): Promise<ReadonlyArray<Record<string, unknown>>> {
	const raw = await new Response(body).text()
	return raw
		.split('\n\n')
		.filter((block) => block.length > 0)
		.map((block) => {
			const data = block
				.split('\n')
				.find((line) => line.startsWith('data:'))
				?.slice(5)
				.trimStart()
			if (data === undefined) throw new Error('test event has no data')
			return JSON.parse(data) as Record<string, unknown>
		})
}

test('streams reasoning summaries as Anthropic thinking deltas before text', async () => {
	const events = await streamEvents(
		createAnthropicStream(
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
					item: { id: 'rs_1', type: 'reasoning' },
					type: 'response.output_item.done',
				},
				{ item: { type: 'message' }, type: 'response.output_item.added' },
				{ part: { type: 'output_text' }, type: 'response.content_part.added' },
				{ delta: 'The result is 42.', type: 'response.output_text.delta' },
				{
					response: { status: 'completed', usage: { input_tokens: 7, output_tokens: 12 } },
					type: 'response.completed',
				},
			]),
			'gpt-5.6-luna',
		),
	)

	expect(events.map((event) => event.type)).toEqual([
		'message_start',
		'content_block_start',
		'content_block_delta',
		'content_block_delta',
		'content_block_stop',
		'content_block_start',
		'content_block_delta',
		'content_block_stop',
		'message_delta',
		'message_stop',
	])
	expect(events[1]?.content_block).toEqual({ signature: '', thinking: '', type: 'thinking' })
	expect(events[2]?.delta).toEqual({
		thinking: 'I am checking the arithmetic.',
		type: 'thinking_delta',
	})
	expect(events[5]?.content_block).toEqual({ citations: null, text: '', type: 'text' })
})
