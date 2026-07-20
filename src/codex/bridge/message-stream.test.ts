import { expect, test } from 'bun:test'

import { createMessageStream } from './message-stream.ts'

const eventNames = (body: string): string[] =>
	body
		.split('\n')
		.filter((line) => line.startsWith('event: '))
		.map((line) => line.slice('event: '.length))

test('streams thinking and text in order and resolves the Anthropic message', async () => {
	const stream = createMessageStream('claude-gpt-5.6-luna', () => undefined)
	stream.thinking('considering')
	stream.text('answer')
	stream.setUsage({ cachedInputTokens: 4, inputTokens: 10, outputTokens: 2 })
	stream.finish('end_turn')

	const [body, message] = await Promise.all([stream.response.text(), stream.completed])
	expect(eventNames(body)).toEqual([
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
	expect(message.content).toEqual([
		expect.objectContaining({ thinking: 'considering', type: 'thinking' }),
		{ citations: null, text: 'answer', type: 'text' },
	])
	expect(message.usage).toEqual(
		expect.objectContaining({ cache_read_input_tokens: 4, input_tokens: 6, output_tokens: 2 }),
	)
})

test('streams a native compaction block with opaque Codex context', async () => {
	const stream = createMessageStream('claude-gpt-5.6-luna', () => undefined)
	stream.compaction('opaque-codex-compaction')
	stream.text('continued')
	stream.finish('end_turn')

	const [body, message] = await Promise.all([stream.response.text(), stream.completed])
	expect(eventNames(body)).toEqual([
		'message_start',
		'content_block_start',
		'content_block_delta',
		'content_block_stop',
		'content_block_start',
		'content_block_delta',
		'content_block_stop',
		'message_delta',
		'message_stop',
	])
	expect(body).toContain('"type":"compaction_delta"')
	expect(message.content[0] as unknown).toEqual({
		content: 'Earlier conversation context was compacted by Codex.',
		encrypted_content: 'opaque-codex-compaction',
		type: 'compaction',
	})
})

test('cancels the active turn once when the response consumer disconnects', async () => {
	let cancellations = 0
	const stream = createMessageStream('claude-gpt-5.6-luna', () => {
		cancellations += 1
	})
	const reader = stream.response.body?.getReader()
	expect(reader).toBeDefined()
	await reader?.cancel()
	await reader?.cancel()
	expect(cancellations).toBe(1)
})
