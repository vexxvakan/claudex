import { describe, expect, test } from 'bun:test'

import { parseAnthropicRequest } from './anthropic.ts'
import { toResponsesRequest } from './translate.ts'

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
			model: 'claude-sonnet-4-5',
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
		expect(translated.tools?.[0]?.name).toBe('get_weather')
		expect(translated.input).toEqual([
			{
				content: [{ text: 'Call the weather tool.', type: 'input_text' }],
				role: 'user',
				type: 'message',
			},
			{
				arguments: '{"city":"Paris"}',
				call_id: 'tool_1',
				id: 'tool_1',
				name: 'get_weather',
				type: 'function_call',
			},
			{ content: [{ text: 'Sunny', type: 'input_text' }], role: 'user', type: 'message' },
		])
	})

	test('maps Anthropic effort names to Responses effort names', () => {
		const request = {
			max_tokens: 512,
			messages: [{ content: 'Think carefully.', role: 'user' }],
			model: 'gpt-5.6-luna',
			output_config: { effort: 'max' },
		}
		const translated = translate(request)
		expect(translated.reasoning.effort).toBe('xhigh')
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
		expect(translated.input[0]).toEqual({
			content: [{ image_url: 'https://example.test/image.png', type: 'input_image' }],
			role: 'user',
			type: 'message',
		})

		const invalid = parseAnthropicRequest({
			max_tokens: 128,
			messages: [{ content: [{ type: 'document' }], role: 'user' }],
			model: 'gpt-5.6-luna',
		})
		expect(invalid.ok).toBe(false)
		if (!invalid.ok) expect(invalid.error.status).toBe(400)
	})
})
