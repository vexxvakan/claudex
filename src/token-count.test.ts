import { expect, test } from 'bun:test'

import { roughInputTokenEstimate } from './token-count.ts'

test('counts the deterministic serialization with o200k_base without model identity', () => {
	const request = {
		messages: [
			{ content: 'Inspect the repository.', role: 'user' as const },
			{ content: 'I found the relevant files.', role: 'assistant' as const },
		],
		model: 'claude-gpt-5.6-luna',
		system: 'Be concise.',
		tools: [
			{
				description: 'Read one file',
				input_schema: {
					properties: { path: { type: 'string' } },
					required: ['path'],
					type: 'object' as const,
				},
				name: 'read_file',
			},
		],
	}
	const estimate = roughInputTokenEstimate(request)
	expect(estimate).toEqual({ inputTokens: 69, serializedCharacters: 304 })
	expect(roughInputTokenEstimate({ ...request, model: 'claude-gpt-5.6-sol' })).toEqual(estimate)
})

test('labels empty textual content with a nonzero framing estimate', () => {
	expect(
		roughInputTokenEstimate({
			messages: [{ content: '', role: 'user' }],
			model: 'claude-gpt-5.6-luna',
		}).inputTokens,
	).toBeGreaterThan(0)
})
