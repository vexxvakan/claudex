import { expect, test } from 'bun:test'
import type Anthropic from '@anthropic-ai/sdk'

import { seededHistoryItems } from './history.ts'

test('interleaves developer reminders before their visible user messages', () => {
	const reminder = '<system-reminder>context</system-reminder>'
	const messages = [
		{ content: 'Earlier', role: 'user' as const },
		{ content: 'Answer', role: 'assistant' as const },
	]
	const result = seededHistoryItems(messages, [{ messageIndex: 0, ordinal: 0, text: reminder }])
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value[0]).toEqual({
		content: [
			{
				text: `<claude_code_system_reminder_0>${reminder}</claude_code_system_reminder_0>`,
				type: 'input_text',
			},
		],
		role: 'developer',
		type: 'message',
	})
	expect(result.value[1]).toEqual({
		content: [{ text: 'Earlier', type: 'input_text' }],
		role: 'user',
		type: 'message',
	})
})

test.each([
	[
		['Visible'],
		[
			{ messageIndex: 0, ordinal: 0, text: '<system-reminder>a\n b</system-reminder>' },
			{ messageIndex: 0, ordinal: 1, text: '<system-reminder>c</system-reminder>' },
		],
	],
	[
		['First', 'Second'],
		[
			{ messageIndex: 0, ordinal: 0, text: '<system-reminder>a</system-reminder>' },
			{ messageIndex: 1, ordinal: 0, text: '<system-reminder>b</system-reminder>' },
		],
	],
])('preserves and orders historical developer context', (contents, reminders) => {
	const messages = contents.map((content) => ({ content, role: 'user' as const }))
	const result = seededHistoryItems(messages, reminders)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	const developerText = result.value
		.filter(
			(item): item is { content: { text: string }[]; role: string; type: string } =>
				typeof item === 'object' &&
				item !== null &&
				!Array.isArray(item) &&
				item.role === 'developer' &&
				Array.isArray(item.content),
		)
		.flatMap((item) => item.content.map((content) => content.text))
	for (const reminder of reminders) {
		expect(developerText.some((text) => text.includes(reminder.text))).toBe(true)
	}
	for (const item of result.value.filter((value) =>
		JSON.stringify(value).includes('"role":"user"'),
	)) {
		expect(JSON.stringify(item)).not.toContain('<system-reminder>')
	}
})

test('omits the blank user item for reminder-only history', () => {
	const reminder = '<system-reminder>context only</system-reminder>'
	const result = seededHistoryItems(
		[{ content: '', role: 'user' }],
		[{ messageIndex: 0, ordinal: 0, text: reminder }],
	)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value).toHaveLength(1)
	expect(result.value[0]).toEqual(expect.objectContaining({ role: 'developer' }))
})

test('seeds native compaction blocks as opaque Codex history items', () => {
	const messages = [
		{
			content: [
				{
					content: 'Earlier conversation context was compacted by Codex.',
					encrypted_content: 'opaque-codex-compaction',
					type: 'compaction' as const,
				},
			],
			role: 'assistant' as const,
		},
	]
	const result = seededHistoryItems(
		messages as unknown as Anthropic.MessageCreateParams['messages'],
		[],
	)
	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value).toEqual([
		{ encrypted_content: 'opaque-codex-compaction', type: 'compaction' },
	])
})
