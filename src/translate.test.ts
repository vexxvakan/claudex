import { describe, expect, test } from 'bun:test'

import { parseAnthropicRequest, parseTokenCountRequest } from './anthropic.ts'
import { encodeDiscardedReasoning, encodeReasoning, translateRequest } from './translate.ts'

function translate(value: unknown) {
	const request = parseAnthropicRequest(value)
	if (!request.ok) throw new Error(request.error.message)
	const translated = translateRequest(request.value)
	if (!translated.ok) throw new Error(translated.error.message)
	return translated.value
}

test('parses token-count requests without requiring generation fields', () => {
	expect(
		parseTokenCountRequest({
			messages: [{ content: 'Count this.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
		}),
	).toEqual({
		ok: true,
		value: {
			messages: [{ content: 'Count this.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
		},
	})
	expect(parseTokenCountRequest({ messages: [], model: 'claude-gpt-5.6-luna' })).toEqual(
		expect.objectContaining({ ok: false }),
	)
})

describe('Anthropic request translation', () => {
	test('maps text, system instructions, and tool results', () => {
		const translated = translate({
			max_tokens: 512,
			messages: [
				{ content: 'Call the weather tool.', role: 'user' },
				{
					content: [
						{ id: 'tool_1', input: { city: 'Paris' }, name: 'get_weather', type: 'tool_use' },
					],
					role: 'assistant',
				},
				{
					content: [{ content: 'Sunny', tool_use_id: 'tool_1', type: 'tool_result' }],
					role: 'user',
				},
			],
			model: 'claude-gpt-5.6-luna',
			system: 'You are concise.',
		})

		expect(translated.model).toBe('gpt-5.6-luna')
		expect(translated.instructions).toBe('You are concise.')
		expect(translated.input).toEqual([
			{
				content: [{ text: 'Call the weather tool.', type: 'input_text' }],
				role: 'user',
				type: 'message',
			},
			{
				arguments: '{"city":"Paris"}',
				call_id: 'tool_1',
				id: 'fc_tool_1',
				name: 'get_weather',
				type: 'function_call',
			},
			{ call_id: 'tool_1', output: 'Sunny', type: 'function_call_output' },
		])
	})

	test('preserves client tool references in Codex history', () => {
		const result = translateRequest({
			max_tokens: 64,
			messages: [
				{
					content: [
						{
							content: [{ tool_name: 'WebSearch', type: 'tool_reference' }],
							tool_use_id: 'call-search',
							type: 'tool_result',
						},
					],
					role: 'user',
				},
			],
			model: 'claude-gpt-5.6-luna',
		})
		expect(result.ok).toBe(true)
		if (result.ok)
			expect(JSON.stringify(result.value.input)).toContain('[tool_reference:WebSearch]')
	})

	test('promotes Claude Code system-role messages into Responses instructions', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [
				{ content: 'System prompt from the message list.', role: 'system' },
				{ content: 'Hello', role: 'user' },
			],
			model: 'claude-gpt-5.6-luna',
		})

		expect(translated.instructions).toBe('System prompt from the message list.')
		expect(translated.input).toEqual([
			{ content: [{ text: 'Hello', type: 'input_text' }], role: 'user', type: 'message' },
		])
	})

	test('uses Responses output_text for assistant history', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [
				{ content: 'Previous answer.', role: 'assistant' },
				{ content: 'Continue.', role: 'user' },
			],
			model: 'claude-gpt-5.6-luna',
		})

		expect(translated.input[0]).toEqual({
			content: [{ annotations: [], text: 'Previous answer.', type: 'output_text' }],
			id: expect.any(String),
			role: 'assistant',
			status: 'completed',
			type: 'message',
		})
	})

	test('maps Anthropic effort names to Responses effort names', () => {
		const request = {
			max_tokens: 512,
			messages: [{ content: 'Think carefully.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
			output_config: { effort: 'max' },
		}
		const translated = translate(request)
		expect(translated.effort).toBe('xhigh')
	})

	test('accepts Claude Code user metadata without forwarding it to Codex', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Restarted session.', role: 'user' }],
			metadata: { user_id: 'claude-code-user' },
			model: 'claude-gpt-5.6-luna',
		})

		expect(translated).not.toHaveProperty('metadata')
	})

	test('ignores system cache breakpoints without changing instructions', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Restarted session.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
			system: [
				{ text: 'Cached setup.', type: 'text' },
				{ cache_control: { type: 'ephemeral' }, text: 'Cached instructions.', type: 'text' },
			],
		})

		expect(translated.instructions).toBe('Cached setup.\n\nCached instructions.')
	})

	test('maps adaptive and disabled thinking modes', () => {
		const adaptive = translate({
			max_tokens: 512,
			messages: [{ content: 'Think adaptively.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
			thinking: { type: 'adaptive' },
		})
		const disabled = translate({
			max_tokens: 512,
			messages: [{ content: 'Do not think.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
			thinking: { type: 'disabled' },
		})
		expect(adaptive.effort).toBe('medium')
		expect(disabled.effort).toBe('none')
	})

	test('preserves the Claude Code xhigh effort extension', () => {
		const translated = translate({
			max_tokens: 512,
			messages: [{ content: 'Use deep reasoning.', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
			output_config: { effort: 'xhigh' },
		})
		expect(translated.effort).toBe('xhigh')
	})

	test('keeps canonical gateway model ids', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Use the selected picker model.', role: 'user' }],
			model: 'claude-gpt-5.6-sol',
		})

		expect(translated.model).toBe('gpt-5.6-sol')
	})

	test('does not alias removed long-context model ids', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Use the removed model id.', role: 'user' }],
			model: 'claude-gpt-5.6-luna-1m',
		})

		expect(translated.model).toBe('claude-gpt-5.6-luna-1m')
	})

	test('accepts common image input and rejects unsupported content blocks', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [
				{
					content: [
						{
							source: { type: 'url', url: 'https://example.test/image.png' },
							type: 'image',
						},
					],
					role: 'user',
				},
			],
			model: 'claude-gpt-5.6-luna',
		})
		expect(translated.input[0]).toEqual({
			content: [
				{ detail: 'auto', image_url: 'https://example.test/image.png', type: 'input_image' },
			],
			role: 'user',
			type: 'message',
		})

		const parsed = parseAnthropicRequest({
			max_tokens: 128,
			messages: [{ content: [{ type: 'document' }], role: 'user' }],
			model: 'claude-gpt-5.6-luna',
		})
		expect(parsed.ok).toBe(true)
		if (!parsed.ok) return
		const invalid = translateRequest(parsed.value)
		expect(invalid.ok).toBe(false)
		if (!invalid.ok) expect(invalid.error.message).toContain('messages[0].content[0]')
	})

	test('maps documents while accepting structured output', () => {
		const translated = translate({
			max_tokens: 256,
			messages: [
				{
					content: [
						{
							source: { data: 'SGVsbG8=', media_type: 'text/plain', type: 'text' },
							title: 'notes',
							type: 'document',
						},
					],
					role: 'user',
				},
			],
			model: 'claude-gpt-5.6-luna',
			output_config: {
				format: {
					schema: {
						additionalProperties: false,
						properties: { answer: { type: 'string' } },
						required: ['answer'],
						type: 'object',
					},
					type: 'json_schema',
				},
			},
		})

		expect(translated.input[0]).toEqual({
			content: [
				{
					file_data: 'data:text/plain;base64,U0dWc2JHOD0=',
					filename: 'notes.txt',
					type: 'input_file',
				},
			],
			role: 'user',
			type: 'message',
		})
	})

	test('round-trips opaque reasoning signatures into Responses history items', () => {
		const reasoning = {
			encrypted_content: 'opaque-upstream-lineage',
			id: 'rs_1',
			status: 'completed' as const,
			summary: [{ text: 'Checked it.', type: 'summary_text' as const }],
			type: 'reasoning' as const,
		}
		const translated = translate({
			max_tokens: 128,
			messages: [
				{
					content: [
						{
							signature: encodeDiscardedReasoning(),
							thinking: 'Abandoned transport attempt.',
							type: 'thinking',
						},
						{
							signature: encodeReasoning(reasoning),
							thinking: 'Checked it.',
							type: 'thinking',
						},
						{ text: 'The answer is 42.', type: 'text' },
					],
					role: 'assistant',
				},
				{ content: 'Continue.', role: 'user' },
			],
			model: 'claude-gpt-5.6-luna',
		})

		expect(translated.input[0]).toEqual(reasoning)
		expect(translated.input[1]).toMatchObject({
			role: 'assistant',
			type: 'message',
		})
	})

	test('round-trips native compaction blocks as opaque Responses history items', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [
				{
					content: [
						{
							content: 'Earlier conversation context was compacted by Codex.',
							encrypted_content: 'opaque-codex-compaction',
							type: 'compaction',
						},
					],
					role: 'assistant',
				},
				{ content: 'Continue.', role: 'user' },
			],
			model: 'claude-gpt-5.6-luna',
		})

		expect(translated.input[0]).toEqual({
			encrypted_content: 'opaque-codex-compaction',
			type: 'compaction',
		})
	})

	test('returns stable path-aware capability errors for unsupported semantics', () => {
		for (const [field, value] of [
			['temperature', 0.2],
			['top_p', 0.9],
			['top_k', 10],
			['stop_sequences', ['STOP']],
			['inference_geo', 'us'],
		] as const) {
			const parsed = parseAnthropicRequest({
				[field]: value,
				max_tokens: 128,
				messages: [{ content: 'Hello', role: 'user' }],
				model: 'claude-gpt-5.6-luna',
			})
			expect(parsed.ok).toBe(true)
			if (!parsed.ok) continue
			const translated = translateRequest(parsed.value)
			expect(translated.ok).toBe(false)
			if (!translated.ok) expect(translated.error.message.startsWith(field)).toBe(true)
		}
	})
})
