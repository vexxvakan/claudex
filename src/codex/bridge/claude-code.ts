import type Anthropic from '@anthropic-ai/sdk'

const TITLE_PREFIX = '<session>\n'
const TITLE_SUFFIX = `
</session>

Write the title in the predominant language of the session — a stray word or code token in another language doesn't change it. Ignore the language of the examples above.`
const REMINDER_OPEN = '<system-reminder>'
const REMINDER_CLOSE = '</system-reminder>'
const MAX_REMINDER_BYTES = 900
const utf8 = new TextEncoder()

interface ExtractedText {
	readonly reminders: readonly string[]
	readonly visible: string
}

export interface ClaudeCodeReminder {
	readonly messageIndex: number
	readonly ordinal: number
	readonly text: string
}

export interface ClaudeCodeEnvelope {
	readonly ephemeral: boolean
	readonly messages: Anthropic.MessageCreateParams['messages']
	readonly reminders: readonly ClaudeCodeReminder[]
}

export const isClaudeCodeTitlePrompt = (text: string): boolean => {
	if (!text.startsWith(TITLE_PREFIX) || !text.endsWith(TITLE_SUFFIX)) return false
	return text.slice(TITLE_PREFIX.length, -TITLE_SUFFIX.length).trim().length > 0
}

const skipWhitespace = (value: string, start: number): number => {
	let index = start
	while (index < value.length && /\s/u.test(value[index] ?? '')) index += 1
	return index
}

const containsReminderTag = (value: string): boolean =>
	value.includes(REMINDER_OPEN) || value.includes(REMINDER_CLOSE)

const extractLeadingReminders = (value: string): ExtractedText | undefined => {
	let cursor = skipWhitespace(value, 0)
	if (!value.startsWith(REMINDER_OPEN, cursor)) return undefined
	const reminders: string[] = []
	while (value.startsWith(REMINDER_OPEN, cursor)) {
		const close = value.indexOf(REMINDER_CLOSE, cursor + REMINDER_OPEN.length)
		if (close < 0) return undefined
		const end = close + REMINDER_CLOSE.length
		const reminder = value.slice(cursor, end)
		if (utf8.encode(reminder).byteLength > MAX_REMINDER_BYTES) return undefined
		reminders.push(reminder)
		cursor = skipWhitespace(value, end)
	}
	const visible = value.slice(cursor)
	return containsReminderTag(visible) ? undefined : { reminders, visible }
}

const titleText = (message: Anthropic.MessageParam): string | undefined => {
	if (message.role !== 'user') return undefined
	if (typeof message.content === 'string') return message.content
	if (message.content.length !== 1 || message.content[0]?.type !== 'text') return undefined
	return message.content[0].text
}

const prepareMessage = (
	message: Anthropic.MessageParam,
	messageIndex: number,
): { readonly message: Anthropic.MessageParam; readonly reminders: ClaudeCodeReminder[] } => {
	if (message.role !== 'user') return { message, reminders: [] }
	const source =
		typeof message.content === 'string'
			? message.content
			: message.content[0]?.type === 'text'
				? message.content[0].text
				: undefined
	if (source === undefined) return { message, reminders: [] }
	if (
		Array.isArray(message.content) &&
		message.content
			.slice(1)
			.some((block) => block.type === 'text' && containsReminderTag(block.text))
	) {
		return { message, reminders: [] }
	}
	const extracted = extractLeadingReminders(source)
	if (extracted === undefined) return { message, reminders: [] }
	const reminders = extracted.reminders.map((text, ordinal) => ({
		messageIndex,
		ordinal,
		text,
	}))
	if (typeof message.content === 'string') {
		return { message: { ...message, content: extracted.visible }, reminders }
	}
	const first = message.content[0]
	if (first?.type !== 'text') return { message, reminders: [] }
	return {
		message: {
			...message,
			content: [{ ...first, text: extracted.visible }, ...message.content.slice(1)],
		},
		reminders,
	}
}

export const claudeCodeReminderKey = (ordinal: number): string =>
	`claude_code_system_reminder_${ordinal}`

export const applicationContext = (
	reminders: readonly ClaudeCodeReminder[],
): Record<string, { readonly kind: 'application'; readonly value: string }> =>
	Object.fromEntries(
		reminders.map((reminder) => [
			claudeCodeReminderKey(reminder.ordinal),
			{ kind: 'application' as const, value: reminder.text },
		]),
	)

export const prepareClaudeCodeEnvelope = (
	request: Anthropic.MessageCreateParams,
	sessionId: string | undefined,
): ClaudeCodeEnvelope => {
	if (sessionId === undefined || sessionId.trim().length === 0) {
		return { ephemeral: false, messages: request.messages, reminders: [] }
	}
	const onlyMessage = request.messages[0]
	const ephemeral =
		request.messages.length === 1 &&
		onlyMessage !== undefined &&
		isClaudeCodeTitlePrompt(titleText(onlyMessage) ?? '')
	const prepared = request.messages.map((message, index) => prepareMessage(message, index))
	const reminders = prepared.flatMap((value) => value.reminders)
	return {
		ephemeral,
		messages: reminders.length === 0 ? request.messages : prepared.map((value) => value.message),
		reminders,
	}
}
