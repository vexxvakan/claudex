import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'

import {
	applicationContext,
	isClaudeCodeTitlePrompt,
	prepareClaudeCodeEnvelope,
} from './claude-code.ts'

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
