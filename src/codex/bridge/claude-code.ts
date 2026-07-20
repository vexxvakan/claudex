import type Anthropic from '@anthropic-ai/sdk'
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base'

import { standardAutoCompactTokenLimit } from '../../model-catalog.ts'
import { roughInputTokenEstimate } from '../../token-count.ts'

const TITLE_PREFIX = '<session>\n'
const TITLE_SUFFIX = `
</session>

Write the title in the predominant language of the session — a stray word or code token in another language doesn't change it. Ignore the language of the examples above.`
const REMINDER_OPEN = '<system-reminder>'
const REMINDER_CLOSE = '</system-reminder>'
const MAX_REMINDER_BYTES = 900
const COMPACT_COMMAND = '<command-name>/compact</command-name>'
const COMPACT_PROMPT = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.'
const OMITTED_SKILL = '[Generated skill reference omitted while preparing Claude Code /compact.]'
const OMITTED_TOOL_RESULT = '[Historical tool output omitted while preparing Claude Code /compact.]'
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
	readonly manualCompaction?: {
		readonly estimatedInputTokensAfter: number
		readonly estimatedInputTokensBefore: number
		readonly mode: 'claude' | 'codex'
		readonly omittedItemCount: number
	}
	readonly messages: Anthropic.MessageCreateParams['messages']
	readonly reminders: readonly ClaudeCodeReminder[]
}

interface CompactCandidate {
	readonly blockIndex: number | undefined
	readonly messageIndex: number
	readonly replacement: Anthropic.ContentBlockParam | string
	readonly savings: number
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

const messageTexts = (message: Anthropic.MessageParam): readonly string[] => {
	if (typeof message.content === 'string') return [message.content]
	return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
}

const isManualCompact = (messages: Anthropic.MessageCreateParams['messages']): boolean => {
	const current = messages.findLast((message) => message.role === 'user')
	if (current === undefined) return false
	const texts = messageTexts(current)
	return (
		texts.some((text) => text.includes(COMPACT_COMMAND)) &&
		texts.some((text) => text.startsWith(COMPACT_PROMPT) && text.includes('<summary>'))
	)
}

const serializedTokens = (value: unknown): number => countTokens(JSON.stringify(value))

const followsSkillCall = (
	messages: Anthropic.MessageCreateParams['messages'],
	messageIndex: number,
): boolean => {
	const previous = messages[messageIndex - 1]
	return (
		previous?.role === 'assistant' &&
		Array.isArray(previous.content) &&
		previous.content.some((block) => block.type === 'tool_use' && block.name === 'Skill')
	)
}

const compactCandidates = (
	messages: Anthropic.MessageCreateParams['messages'],
): readonly CompactCandidate[] => {
	let currentUser = -1
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === 'user') {
			currentUser = index
			break
		}
	}
	const candidates: CompactCandidate[] = []
	for (const [messageIndex, message] of messages.entries()) {
		if (messageIndex >= currentUser) break
		if (typeof message.content === 'string') {
			if (
				!message.content.startsWith('Base directory for this skill:') ||
				!followsSkillCall(messages, messageIndex)
			) {
				continue
			}
			candidates.push({
				blockIndex: undefined,
				messageIndex,
				replacement: OMITTED_SKILL,
				savings: serializedTokens(message.content) - serializedTokens(OMITTED_SKILL),
			})
			continue
		}
		const skillContext =
			message.content.some((block) => block.type === 'tool_result') ||
			followsSkillCall(messages, messageIndex)
		for (const [blockIndex, block] of message.content.entries()) {
			let replacement: Anthropic.ContentBlockParam | undefined
			if (block.type === 'tool_result') {
				replacement = { ...block, content: OMITTED_TOOL_RESULT }
			} else if (
				block.type === 'text' &&
				skillContext &&
				block.text.startsWith('Base directory for this skill:')
			) {
				replacement = { ...block, text: OMITTED_SKILL }
			}
			if (replacement === undefined) continue
			const savings = serializedTokens(block) - serializedTokens(replacement)
			if (savings <= 0) continue
			candidates.push({ blockIndex, messageIndex, replacement, savings })
		}
	}
	return candidates
}

const applyCompactCandidates = (
	messages: Anthropic.MessageCreateParams['messages'],
	candidates: readonly CompactCandidate[],
): Anthropic.MessageCreateParams['messages'] => {
	const replacements = new Map(
		candidates.map((candidate) => [
			`${candidate.messageIndex}:${candidate.blockIndex ?? 'content'}`,
			candidate.replacement,
		]),
	)
	return messages.map((message, messageIndex) => {
		if (typeof message.content === 'string') {
			const replacement = replacements.get(`${messageIndex}:content`)
			return typeof replacement === 'string' ? { ...message, content: replacement } : message
		}
		let changed = false
		const content = message.content.map((block, blockIndex) => {
			const replacement = replacements.get(`${messageIndex}:${blockIndex}`)
			if (typeof replacement === 'object') {
				changed = true
				return replacement
			}
			return block
		})
		return changed ? { ...message, content } : message
	})
}

const prepareManualCompact = (
	request: Anthropic.MessageCreateParams,
	messages: Anthropic.MessageCreateParams['messages'],
): Pick<ClaudeCodeEnvelope, 'manualCompaction' | 'messages'> => {
	const estimate = (candidateMessages: Anthropic.MessageCreateParams['messages']): number =>
		roughInputTokenEstimate({ ...request, messages: candidateMessages, tools: [] }).inputTokens
	const estimatedInputTokensBefore = estimate(messages)
	const selected: CompactCandidate[] = []
	let estimatedSavings = 0
	const candidates = compactCandidates(messages)
	let nextCandidate = 0
	for (const candidate of candidates) {
		if (estimatedInputTokensBefore - estimatedSavings <= standardAutoCompactTokenLimit) break
		selected.push(candidate)
		estimatedSavings += candidate.savings
		nextCandidate += 1
	}
	let compactMessages = applyCompactCandidates(messages, selected)
	let estimatedInputTokensAfter = estimate(compactMessages)
	while (
		estimatedInputTokensAfter > standardAutoCompactTokenLimit &&
		nextCandidate < candidates.length
	) {
		const candidate = candidates[nextCandidate]
		if (candidate === undefined) break
		selected.push(candidate)
		nextCandidate += 1
		compactMessages = applyCompactCandidates(messages, selected)
		estimatedInputTokensAfter = estimate(compactMessages)
	}
	return {
		manualCompaction: {
			estimatedInputTokensAfter,
			estimatedInputTokensBefore,
			mode: 'claude',
			omittedItemCount: selected.length,
		},
		messages: compactMessages,
	}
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
	compactionMode: 'claude' | 'codex' = 'claude',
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
	const messages =
		reminders.length === 0 ? request.messages : prepared.map((value) => value.message)
	let compact: Pick<ClaudeCodeEnvelope, 'manualCompaction' | 'messages'> = { messages }
	if (isManualCompact(request.messages)) {
		if (compactionMode === 'claude') {
			compact = prepareManualCompact(request, messages)
		} else {
			const estimatedInputTokens = roughInputTokenEstimate({
				...request,
				messages,
				tools: [],
			}).inputTokens
			compact = {
				manualCompaction: {
					estimatedInputTokensAfter: estimatedInputTokens,
					estimatedInputTokensBefore: estimatedInputTokens,
					mode: 'codex',
					omittedItemCount: 0,
				},
				messages,
			}
		}
	}
	return {
		ephemeral,
		...compact,
		reminders,
	}
}
