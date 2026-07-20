import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'

import {
	applicationContext,
	isClaudeCodeTitlePrompt,
	prepareClaudeCodeEnvelope,
} from './claude-code.ts'
import { standardAutoCompactTokenLimit } from '../../model-catalog.ts'
import { roughInputTokenEstimate } from '../../token-count.ts'

const TITLE_PROMPT = `<session>
user: explain the cache
assistant: found the stale entry
</session>

Write the title in the predominant language of the session — a stray word or code token in another language doesn't change it. Ignore the language of the examples above.`

const baseRequest: Anthropic.MessageCreateParams = {
	max_tokens: 128,
	messages: [{ content: 'Question', role: 'user' }],
	model: 'claude-gpt-5.6-luna',
}

test('classifies only the exact Claude Code title envelope as ephemeral', () => {
	const request = { ...baseRequest, messages: [{ content: TITLE_PROMPT, role: 'user' as const }] }
	expect(prepareClaudeCodeEnvelope(request, 'session-1').ephemeral).toBe(true)
	expect(prepareClaudeCodeEnvelope(request, undefined).ephemeral).toBe(false)
	expect(prepareClaudeCodeEnvelope(request, '   ').ephemeral).toBe(false)
	expect(isClaudeCodeTitlePrompt(`${TITLE_PROMPT}\n`)).toBe(false)
	expect(isClaudeCodeTitlePrompt('<session>\n\n</session>\n\nWrite the title')).toBe(false)
})

test('rejects extra messages and mixed title content', () => {
	const extraMessage = {
		...baseRequest,
		messages: [
			{ content: TITLE_PROMPT, role: 'user' as const },
			{ content: 'extra', role: 'assistant' as const },
		],
	}
	const mixedContent = {
		...baseRequest,
		messages: [
			{
				content: [
					{ text: TITLE_PROMPT, type: 'text' as const },
					{ text: 'extra', type: 'text' as const },
				],
				role: 'user' as const,
			},
		],
	}
	expect(prepareClaudeCodeEnvelope(extraMessage, 'session-1').ephemeral).toBe(false)
	expect(prepareClaudeCodeEnvelope(mixedContent, 'session-1').ephemeral).toBe(false)
})

test('extracts complete leading reminders and preserves their bytes', () => {
	const first = '<system-reminder>first\nline</system-reminder>'
	const second = '<system-reminder>second</system-reminder>'
	const request = {
		...baseRequest,
		messages: [{ content: `${first}\n\n${second}\n\nVisible`, role: 'user' as const }],
	}
	const prepared = prepareClaudeCodeEnvelope(request, 'session-1')
	expect(prepared.messages[0]?.content).toBe('Visible')
	expect(prepared.reminders.map((value) => value.text)).toEqual([first, second])
	expect(applicationContext(prepared.reminders)).toEqual({
		claude_code_system_reminder_0: { kind: 'application', value: first },
		claude_code_system_reminder_1: { kind: 'application', value: second },
	})
	expect(request.messages[0]?.content).toBe(`${first}\n\n${second}\n\nVisible`)
})

test('extracts a reminder from the first text block without changing later blocks', () => {
	const image = {
		source: { data: 'aGVsbG8=', media_type: 'image/png' as const, type: 'base64' as const },
		type: 'image' as const,
	}
	const request = {
		...baseRequest,
		messages: [
			{
				content: [
					{
						text: '<system-reminder>context</system-reminder>\n\nVisible',
						type: 'text' as const,
					},
					image,
				],
				role: 'user' as const,
			},
		],
	}
	const prepared = prepareClaudeCodeEnvelope(request, 'session-1')
	expect(prepared.messages[0]?.content).toEqual([{ text: 'Visible', type: 'text' }, image])
	expect(prepared.reminders).toHaveLength(1)
})

test.each([
	'prefix <system-reminder>embedded</system-reminder>',
	'<system-reminder>missing close',
	`<system-reminder>${'x'.repeat(901)}</system-reminder>`,
])('leaves unsafe reminder text visible: %s', (content) => {
	const request = { ...baseRequest, messages: [{ content, role: 'user' as const }] }
	const prepared = prepareClaudeCodeEnvelope(request, 'session-1')
	expect(prepared.messages).toBe(request.messages)
	expect(prepared.reminders).toEqual([])
})

test('does not extract when a later text block contains a reminder tag', () => {
	const request = {
		...baseRequest,
		messages: [
			{
				content: [
					{ text: '<system-reminder>leading</system-reminder>', type: 'text' as const },
					{ text: 'quote <system-reminder>later</system-reminder>', type: 'text' as const },
				],
				role: 'user' as const,
			},
		],
	}
	const prepared = prepareClaudeCodeEnvelope(request, 'session-1')
	expect(prepared.messages).toBe(request.messages)
	expect(prepared.reminders).toEqual([])
})

test('does not inspect reminders without a Claude Code session id', () => {
	const request = {
		...baseRequest,
		messages: [
			{ content: '<system-reminder>visible</system-reminder>\n\nQuestion', role: 'user' as const },
		],
	}
	const prepared = prepareClaudeCodeEnvelope(request, undefined)
	expect(prepared.messages).toBe(request.messages)
	expect(prepared.reminders).toEqual([])
})

test('bounds Claude Code manual compact history without changing the request', () => {
	const generatedSkill = `Base directory for this skill: /tmp/skill\n${'skill reference '.repeat(150_000)}`
	const toolOutput = 'tool output '.repeat(150_000)
	const compactPrompt = [
		{ text: '<command-name>/compact</command-name>', type: 'text' as const },
		{
			text: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour entire response must contain an <summary> block.',
			type: 'text' as const,
		},
	]
	const request: Anthropic.MessageCreateParams = {
		...baseRequest,
		messages: [
			{ content: `Keep this user request. ${'user context '.repeat(100_000)}`, role: 'user' },
			{
				content: [{ id: 'call-1', input: {}, name: 'Skill', type: 'tool_use' }],
				role: 'assistant',
			},
			{
				content: [
					{ content: toolOutput, tool_use_id: 'call-1', type: 'tool_result' },
					{ text: generatedSkill, type: 'text' },
				],
				role: 'user',
			},
			{ content: compactPrompt, role: 'user' },
		],
		tools: [
			{
				input_schema: { properties: {}, type: 'object' },
				name: 'Read',
			},
		],
	}
	const original = structuredClone(request)
	const prepared = prepareClaudeCodeEnvelope(request, 'session-1')

	expect(prepared.manualCompaction).toEqual(expect.objectContaining({ omittedItemCount: 2 }))
	expect(prepared.manualCompaction?.estimatedInputTokensAfter).toBeLessThanOrEqual(
		standardAutoCompactTokenLimit,
	)
	expect(prepared.manualCompaction?.estimatedInputTokensBefore).toBeGreaterThan(
		standardAutoCompactTokenLimit,
	)
	expect(JSON.stringify(prepared.messages)).toContain('Keep this user request.')
	expect(JSON.stringify(prepared.messages)).not.toContain('skill reference skill reference')
	expect(JSON.stringify(prepared.messages)).not.toContain('tool output tool output')
	expect(
		roughInputTokenEstimate({ ...request, messages: prepared.messages, tools: [] }).inputTokens,
	).toBeLessThanOrEqual(standardAutoCompactTokenLimit)
	expect(request).toEqual(original)
})

test('classifies Codex manual compact without pruning its history', () => {
	const largeToolResult = 'tool output '.repeat(150_000)
	const request: Anthropic.MessageCreateParams = {
		...baseRequest,
		messages: [
			{
				content: [{ content: largeToolResult, tool_use_id: 'call-1', type: 'tool_result' }],
				role: 'user',
			},
			{
				content: [
					{ text: '<command-name>/compact</command-name>', type: 'text' },
					{
						text: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Return an <summary> block.',
						type: 'text',
					},
				],
				role: 'user',
			},
		],
	}
	const prepared = prepareClaudeCodeEnvelope(request, 'session-1', 'codex')
	expect(prepared.manualCompaction).toEqual(
		expect.objectContaining({ mode: 'codex', omittedItemCount: 0 }),
	)
	expect(prepared.messages).toBe(request.messages)
	expect(JSON.stringify(prepared.messages)).toContain('tool output tool output')
})

test('does not classify an unstructured compact mention or requests without a session id', () => {
	const messages: Anthropic.MessageCreateParams['messages'] = [
		{
			content: [
				{ text: '<command-name>/compact</command-name>', type: 'text' },
				{ text: 'Please discuss this command without running it.', type: 'text' },
			],
			role: 'user',
		},
	]
	const request = { ...baseRequest, messages }

	expect(prepareClaudeCodeEnvelope(request, 'session-1').manualCompaction).toBeUndefined()
	expect(
		prepareClaudeCodeEnvelope(
			{
				...request,
				messages: [
					{
						content: [
							{ text: '<command-name>/compact</command-name>', type: 'text' },
							{
								text: 'CRITICAL: Respond with TEXT ONLY. Include <summary>.',
								type: 'text',
							},
						],
						role: 'user',
					},
				],
			},
			undefined,
		).manualCompaction,
	).toBeUndefined()
})
