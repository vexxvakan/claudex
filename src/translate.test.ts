import { describe, expect, test } from 'bun:test'

import { parseAnthropicRequest } from './anthropic.ts'
import { encodeReasoning, toResponsesRequest } from './translate.ts'

function translate(value: unknown) {
	const request = parseAnthropicRequest(value)
	if (!request.ok) throw new Error(request.error.message)
	const translated = toResponsesRequest(request.value)
	if (!translated.ok) throw new Error(translated.error.message)
	return translated.value
}

describe('Anthropic request translation', () => {
	test('maps text, system instructions, tools, and tool results', () => {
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
					content: 'Sunny',
					role: 'user',
				},
			],
			model: 'gpt-5.6-luna',
			system: 'You are concise.',
			tool_choice: { type: 'any' },
			tools: [
				{
					description: 'Return weather.',
					input_schema: { properties: { city: { type: 'string' } }, type: 'object' },
					name: 'get_weather',
				},
			],
		})

		expect(translated.model).toBe('gpt-5.6-luna')
		expect(translated.instructions).toBe('You are concise.')
		expect(translated.tool_choice).toBe('required')
		expect(translated.tools?.[0]).toMatchObject({ name: 'get_weather', type: 'function' })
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
			{ content: [{ text: 'Sunny', type: 'input_text' }], role: 'user', type: 'message' },
		])
	})

	test('promotes Claude Code system-role messages into Responses instructions', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [
				{ content: 'System prompt from the message list.', role: 'system' },
				{ content: 'Hello', role: 'user' },
			],
			model: 'gpt-5.6-luna',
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
			model: 'gpt-5.6-luna',
		})

		expect(Array.isArray(translated.input) ? translated.input[0] : undefined).toEqual({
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
			model: 'gpt-5.6-luna',
			output_config: { effort: 'max' },
		}
		const translated = translate(request)
		expect(translated.reasoning?.effort).toBe('xhigh')
	})

	test('accepts Claude Code user metadata without forwarding it to Codex', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Restarted session.', role: 'user' }],
			metadata: { user_id: 'claude-code-user' },
			model: 'gpt-5.6-luna',
		})

		expect(translated).not.toHaveProperty('metadata')
	})

	test('ignores system cache breakpoints without changing instructions', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Restarted session.', role: 'user' }],
			model: 'gpt-5.6-luna',
			system: [
				{ text: 'Cached setup.', type: 'text' },
				{ cache_control: { type: 'ephemeral' }, text: 'Cached instructions.', type: 'text' },
			],
		})

		expect(translated.instructions).toBe('Cached setup.\n\nCached instructions.')
	})

	test('uses a stable cache key for the same model, instructions, and tools', () => {
		const request = {
			max_tokens: 128,
			messages: [{ content: 'Restarted session.', role: 'user' }],
			model: 'gpt-5.6-luna',
			system: 'Stable setup.',
			tools: [
				{
					description: 'Return weather.',
					input_schema: { properties: { city: { type: 'string' } }, type: 'object' },
					name: 'get_weather',
				},
			],
		}
		const first = translate(request)
		const second = translate(request)

		expect(first.prompt_cache_key).toBe(second.prompt_cache_key)
		expect(first.prompt_cache_key).toMatch(/^claudex:[0-9a-f]{64}$/)
	})

	test('maps adaptive and disabled thinking modes', () => {
		const adaptive = translate({
			max_tokens: 512,
			messages: [{ content: 'Think adaptively.', role: 'user' }],
			model: 'gpt-5.6-luna',
			thinking: { type: 'adaptive' },
		})
		const disabled = translate({
			max_tokens: 512,
			messages: [{ content: 'Do not think.', role: 'user' }],
			model: 'gpt-5.6-luna',
			thinking: { type: 'disabled' },
		})
		expect(adaptive.reasoning?.effort).toBe('medium')
		expect(disabled.reasoning?.effort).toBe('none')
	})

	test('preserves the Claude Code xhigh effort extension', () => {
		const translated = translate({
			max_tokens: 512,
			messages: [{ content: 'Use deep reasoning.', role: 'user' }],
			model: 'gpt-5.6-luna',
			output_config: { effort: 'xhigh' },
		})
		expect(translated.reasoning?.effort).toBe('xhigh')
	})

	test('maps gateway picker aliases to Codex model ids', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Use the selected picker model.', role: 'user' }],
			model: 'anthropic-gpt-5.6-sol',
		})

		expect(translated.model).toBe('gpt-5.6-sol')
	})

	test('strips Claude Code long-context suffixes before upstream requests', () => {
		const translated = translate({
			max_tokens: 128,
			messages: [{ content: 'Use the long context model.', role: 'user' }],
			model: 'anthropic-gpt-5.6-luna-1m[1m]',
		})

		expect(translated.model).toBe('gpt-5.6-luna')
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
			model: 'gpt-5.6-luna',
		})
		expect(Array.isArray(translated.input) ? translated.input[0] : undefined).toEqual({
			content: [
				{ detail: 'auto', image_url: 'https://example.test/image.png', type: 'input_image' },
			],
			role: 'user',
			type: 'message',
		})

		const parsed = parseAnthropicRequest({
			max_tokens: 128,
			messages: [{ content: [{ type: 'document' }], role: 'user' }],
			model: 'gpt-5.6-luna',
		})
		expect(parsed.ok).toBe(true)
		if (!parsed.ok) return
		const invalid = toResponsesRequest(parsed.value)
		expect(invalid.ok).toBe(false)
		if (!invalid.ok) expect(invalid.error.message).toContain('messages[0].content[0]')
	})

	test('maps documents and structured output through SDK file and text formats', () => {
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
			model: 'gpt-5.6-luna',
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

		expect(Array.isArray(translated.input) ? translated.input[0] : undefined).toEqual({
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
		expect(translated.text?.format).toMatchObject({
			name: 'anthropic_output',
			strict: true,
			type: 'json_schema',
		})
	})

	test('maps web search, server tool search, deferred functions, and tool choice controls', () => {
		const translated = translate({
			max_tokens: 256,
			messages: [{ content: 'Research this.', role: 'user' }],
			model: 'gpt-5.6-luna',
			tool_choice: { disable_parallel_tool_use: true, type: 'auto' },
			tools: [
				{
					allowed_domains: ['example.test'],
					name: 'web_search',
					type: 'web_search_20260318',
					user_location: { country: 'US', type: 'approximate' },
				},
				{
					name: 'tool_search_tool_bm25',
					type: 'tool_search_tool_bm25_20251119',
				},
				{
					defer_loading: true,
					input_schema: { properties: {}, type: 'object' },
					name: 'deferred_tool',
					strict: true,
				},
			],
		})

		expect(translated.parallel_tool_calls).toBe(false)
		expect(translated.tools).toEqual([
			{
				filters: { allowed_domains: ['example.test'] },
				type: 'web_search',
				user_location: { country: 'US', type: 'approximate' },
			},
			{ execution: 'server', type: 'tool_search' },
			{
				defer_loading: true,
				name: 'deferred_tool',
				parameters: { properties: {}, type: 'object' },
				strict: true,
				type: 'function',
			},
		])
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
			model: 'gpt-5.6-luna',
		})

		expect(Array.isArray(translated.input) ? translated.input[0] : undefined).toEqual(reasoning)
		expect(Array.isArray(translated.input) ? translated.input[1] : undefined).toMatchObject({
			role: 'assistant',
			type: 'message',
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
				model: 'gpt-5.6-luna',
			})
			expect(parsed.ok).toBe(true)
			if (!parsed.ok) continue
			const translated = toResponsesRequest(parsed.value)
			expect(translated.ok).toBe(false)
			if (!translated.ok) expect(translated.error.message.startsWith(field)).toBe(true)
		}

		const parsed = parseAnthropicRequest({
			max_tokens: 128,
			messages: [{ content: 'Hello', role: 'user' }],
			model: 'gpt-5.6-luna',
			tools: [{ name: 'bash', type: 'bash_20250124' }],
		})
		if (!parsed.ok) throw new Error(parsed.error.message)
		const translated = toResponsesRequest(parsed.value)
		expect(translated.ok).toBe(false)
		if (!translated.ok) expect(translated.error.message).toStartWith('tools[0].type:')
	})
})
