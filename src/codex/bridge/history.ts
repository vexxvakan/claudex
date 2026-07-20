import type Anthropic from '@anthropic-ai/sdk'

import type { JsonValue } from '../../../generated/app-server/serde_json/JsonValue.ts'
import type { UserInput } from '../../../generated/app-server/v2/UserInput.ts'
import { toJsonValue } from '../../shared/json.ts'
import { type Result, fail, ok } from '../../shared/result.ts'
import { isRecord } from '../../shared/value.ts'
import { translateMessage } from '../../translate.ts'
import { claudeCodeReminderKey, type ClaudeCodeReminder } from './claude-code.ts'

export const prefixMatches = (prefix: readonly string[], full: readonly string[]): boolean =>
	prefix.length <= full.length && prefix.every((value, index) => value === full[index])

export const continuesFrom = (
	prefixLength: number,
	messages: Anthropic.MessageCreateParams['messages'],
): boolean => {
	const suffix = messages.slice(prefixLength)
	return (
		suffix[0]?.role === 'user' && suffix.slice(1).every((message) => message.role === 'assistant')
	)
}

const lineageContent = (value: unknown): unknown => {
	if (typeof value === 'string') return [{ text: value, type: 'text' }]
	if (!Array.isArray(value)) return value
	return value.map((block) => {
		if (!isRecord(block) || typeof block.type !== 'string') return block
		switch (block.type) {
			case 'text':
				return { text: block.text, type: block.type }
			case 'thinking':
				return { signature: block.signature, thinking: block.thinking, type: block.type }
			case 'tool_use':
				return { id: block.id, input: block.input, name: block.name, type: block.type }
			case 'tool_result':
				return {
					content: lineageContent(block.content),
					is_error: block.is_error === true,
					tool_use_id: block.tool_use_id,
					type: block.type,
				}
			case 'image':
				return { source: block.source, type: block.type }
			case 'document':
				return { source: block.source, title: block.title, type: block.type }
			default:
				return block
		}
	})
}

export const lineageMessage = (message: {
	readonly content: unknown
	readonly role: string
}): unknown => ({ content: lineageContent(message.content), role: message.role })

export const seededHistoryItems = (
	messages: Anthropic.MessageCreateParams['messages'],
	reminders: readonly ClaudeCodeReminder[],
): Result<JsonValue[]> => {
	const byMessage = new Map<number, ClaudeCodeReminder[]>()
	for (const reminder of reminders) {
		const grouped = byMessage.get(reminder.messageIndex) ?? []
		grouped.push(reminder)
		byMessage.set(reminder.messageIndex, grouped)
	}
	const items: JsonValue[] = []
	for (const [messageIndex, message] of messages.entries()) {
		const contextual = byMessage.get(messageIndex) ?? []
		for (const reminder of contextual) {
			const key = claudeCodeReminderKey(reminder.ordinal)
			items.push(
				toJsonValue({
					content: [
						{
							text: `<${key}>${reminder.text}</${key}>`,
							type: 'input_text',
						},
					],
					role: 'developer',
					type: 'message',
				}),
			)
		}
		const translated = translateMessage(message, messageIndex)
		if (!translated.ok) return translated
		const reminderOnly =
			contextual.length > 0 &&
			(typeof message.content === 'string'
				? message.content.length === 0
				: message.content.every((block) => block.type === 'text' && block.text.length === 0))
		if (!reminderOnly) {
			items.push(...translated.value.map((item) => toJsonValue(item)))
		}
	}
	return ok(items)
}

const userInput = (message: Anthropic.MessageParam): Result<UserInput[]> => {
	if (message.role !== 'user') return fail('the latest message must be from the user', 400)
	if (typeof message.content === 'string') {
		return ok([{ text: message.content, text_elements: [], type: 'text' }])
	}
	const input: UserInput[] = []
	for (const block of message.content) {
		if (block.type === 'text') {
			input.push({ text: block.text, text_elements: [], type: 'text' })
		} else if (block.type === 'image') {
			input.push({
				type: 'image',
				url:
					block.source.type === 'url'
						? block.source.url
						: `data:${block.source.media_type};base64,${block.source.data}`,
			})
		} else if (block.type === 'tool_result') {
			return fail(
				'tool_result does not match an active Codex tool call',
				409,
				undefined,
				'unmatched_continuation',
			)
		}
	}
	return input.length === 0 ? fail('the latest message contains no Codex input', 400) : ok(input)
}

const isHistoricalToolResultTurn = (
	messages: Anthropic.MessageCreateParams['messages'],
	userIndex: number,
): boolean => {
	const message = messages[userIndex]
	if (message?.role !== 'user' || !Array.isArray(message.content)) return false
	const resultIds = message.content
		.filter((block) => block.type === 'tool_result')
		.map((block) => block.tool_use_id)
	if (resultIds.length === 0) return false
	const prior = messages[userIndex - 1]
	if (prior?.role !== 'assistant' || !Array.isArray(prior.content)) return false
	const toolUseIds = new Set(
		prior.content.filter((block) => block.type === 'tool_use').map((block) => block.id),
	)
	return resultIds.every((id) => toolUseIds.has(id))
}

export const turnInput = (
	messages: Anthropic.MessageCreateParams['messages'],
): Result<{ readonly historyEnd: number; readonly input: UserInput[] }> => {
	let userIndex = -1
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === 'user') {
			userIndex = index
			break
		}
	}
	if (userIndex < 0) return fail('messages contains no user turn', 400)
	const current = messages[userIndex]
	if (current === undefined) return fail('messages contains no user turn', 400)
	const input = userInput(current)
	if (!input.ok) {
		if (!isHistoricalToolResultTurn(messages, userIndex)) return input
		return ok({
			historyEnd: messages.length,
			input: [
				{
					text: 'Continue from the client-supplied conversation history.',
					text_elements: [],
					type: 'text',
				},
			],
		})
	}
	const prefill: string[] = []
	for (const message of messages.slice(userIndex + 1)) {
		if (message.role === 'system') continue
		if (message.role !== 'assistant') {
			return fail('invalid messages after the current user turn', 400)
		}
		if (typeof message.content === 'string') {
			if (message.content.length > 0) prefill.push(message.content)
			continue
		}
		for (const block of message.content) {
			if (block.type !== 'text') {
				return fail('non-text assistant prefill is unsupported by Codex app-server', 400)
			}
			if (block.text.length > 0) prefill.push(block.text)
		}
	}
	return ok({
		historyEnd: userIndex,
		input:
			prefill.length === 0
				? input.value
				: [
						...input.value,
						{
							text: `Continue the assistant response after this client-supplied prefill:\n${prefill.join('\n')}`,
							text_elements: [],
							type: 'text',
						},
					],
	})
}
