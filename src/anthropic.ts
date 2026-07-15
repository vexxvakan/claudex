import { type Result, fail, ok } from './result.ts'
import type {
	AnthropicContentBlock,
	AnthropicImageBlock,
	AnthropicMessage,
	AnthropicRequest,
	AnthropicTextBlock,
	AnthropicThinkingBlock,
	AnthropicTool,
	AnthropicToolChoice,
	AnthropicToolResultBlock,
	AnthropicToolUseBlock,
	JsonValue,
} from './protocol.ts'

interface RecordValue {
	readonly [key: string]: unknown
}

function isRecord(value: unknown): value is RecordValue {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: RecordValue, key: string): string | undefined {
	const value = record[key]
	return typeof value === 'string' ? value : undefined
}

function readNumber(record: RecordValue, key: string): number | undefined {
	const value = record[key]
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readArray(record: RecordValue, key: string): readonly unknown[] | undefined {
	const value = record[key]
	return Array.isArray(value) ? value : undefined
}

function parseJsonValue(value: unknown, path: string): Result<JsonValue> {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') {
		return ok(value)
	}
	if (typeof value === 'number' && Number.isFinite(value)) {
		return ok(value)
	}
	if (Array.isArray(value)) {
		const values: JsonValue[] = []
		for (let index = 0; index < value.length; index += 1) {
			const parsed = parseJsonValue(value[index], `${path}[${index}]`)
			if (!parsed.ok) {
				return parsed
			}
			values.push(parsed.value)
		}
		return ok(values)
	}
	if (isRecord(value)) {
		const result: Record<string, JsonValue> = {}
		for (const [key, child] of Object.entries(value)) {
			const parsed = parseJsonValue(child, `${path}.${key}`)
			if (!parsed.ok) {
				return parsed
			}
			result[key] = parsed.value
		}
		return ok(result)
	}
	return fail(`${path} must contain JSON-compatible values`, 400)
}

function parseTextBlock(value: unknown, path: string): Result<AnthropicTextBlock> {
	if (!isRecord(value) || readString(value, 'type') !== 'text') {
		return fail(`${path} must be a text block`, 400)
	}
	const text = readString(value, 'text')
	return text === undefined
		? fail(`${path}.text must be a string`, 400)
		: ok({ text, type: 'text' })
}

function parseImageBlock(value: RecordValue, path: string): Result<AnthropicImageBlock> {
	const sourceValue = value.source
	if (!isRecord(sourceValue)) {
		return fail(`${path}.source must be an object`, 400)
	}
	const sourceType = readString(sourceValue, 'type')
	if (sourceType !== 'base64' && sourceType !== 'url') {
		return fail(`${path}.source.type must be base64 or url`, 400)
	}
	const mediaType = readString(sourceValue, 'media_type')
	const data = readString(sourceValue, 'data')
	const url = readString(sourceValue, 'url')
	if (sourceType === 'base64' && (mediaType === undefined || data === undefined)) {
		return fail(`${path}.source needs media_type and data`, 400)
	}
	if (sourceType === 'url' && url === undefined) {
		return fail(`${path}.source.url must be a string`, 400)
	}
	return ok({
		source: {
			type: sourceType,
			...(mediaType === undefined ? {} : { media_type: mediaType }),
			...(data === undefined ? {} : { data }),
			...(url === undefined ? {} : { url }),
		},
		type: 'image',
	})
}

function parseToolUseBlock(value: RecordValue, path: string): Result<AnthropicToolUseBlock> {
	const id = readString(value, 'id')
	const name = readString(value, 'name')
	if (id === undefined || name === undefined) {
		return fail(`${path} needs id and name`, 400)
	}
	const input = parseJsonValue(value.input, `${path}.input`)
	return input.ok ? ok({ id, input: input.value, name, type: 'tool_use' }) : input
}

function parseToolResultBlock(value: RecordValue, path: string): Result<AnthropicToolResultBlock> {
	const toolUseId = readString(value, 'tool_use_id')
	if (toolUseId === undefined) {
		return fail(`${path}.tool_use_id must be a string`, 400)
	}
	const { content } = value
	if (content === undefined) {
		return ok({ type: 'tool_result', tool_use_id: toolUseId })
	}
	if (typeof content === 'string') {
		return ok({
			content,
			tool_use_id: toolUseId,
			type: 'tool_result',
			...(value.is_error === true ? { is_error: true } : {}),
		})
	}
	if (!Array.isArray(content)) {
		return fail(`${path}.content must be a string or block array`, 400)
	}
	const blocks: AnthropicContentBlock[] = []
	for (let index = 0; index < content.length; index += 1) {
		const block = parseContentBlock(content[index], `${path}.content[${index}]`)
		if (!block.ok) {
			return block
		}
		blocks.push(block.value)
	}
	return ok({
		content: blocks,
		tool_use_id: toolUseId,
		type: 'tool_result',
		...(value.is_error === true ? { is_error: true } : {}),
	})
}

function parseThinkingBlock(value: RecordValue, path: string): Result<AnthropicThinkingBlock> {
	const thinking = readString(value, 'thinking')
	return thinking === undefined
		? fail(`${path}.thinking must be a string`, 400)
		: ok({ thinking, type: 'thinking' })
}

function parseContentBlock(value: unknown, path: string): Result<AnthropicContentBlock> {
	if (!isRecord(value)) {
		return fail(`${path} must be an object`, 400)
	}
	const type = readString(value, 'type')
	switch (type) {
		case 'text': {
			return parseTextBlock(value, path)
		}
		case 'image': {
			return parseImageBlock(value, path)
		}
		case 'tool_use': {
			return parseToolUseBlock(value, path)
		}
		case 'tool_result': {
			return parseToolResultBlock(value, path)
		}
		case 'thinking': {
			return parseThinkingBlock(value, path)
		}
		default: {
			return fail(`${path}.type ${String(type)} is not supported`, 400)
		}
	}
}

function parseMessage(value: unknown, index: number): Result<AnthropicMessage> {
	const path = `messages[${index}]`
	if (!isRecord(value)) {
		return fail(`${path} must be an object`, 400)
	}
	const role = readString(value, 'role')
	if (role !== 'user' && role !== 'assistant' && role !== 'system') {
		return fail(`${path}.role must be user, assistant, or system`, 400)
	}
	const { content } = value
	if (typeof content === 'string') {
		return ok({ role, content })
	}
	if (!Array.isArray(content)) {
		return fail(`${path}.content must be a string or block array`, 400)
	}
	const blocks: AnthropicContentBlock[] = []
	for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
		const block = parseContentBlock(content[blockIndex], `${path}.content[${blockIndex}]`)
		if (!block.ok) {
			return block
		}
		blocks.push(block.value)
	}
	return ok({ content: blocks, role })
}

function parseTools(value: unknown): Result<readonly AnthropicTool[]> {
	if (!Array.isArray(value)) {
		return fail('tools must be an array', 400)
	}
	const tools: AnthropicTool[] = []
	for (let index = 0; index < value.length; index += 1) {
		const path = `tools[${index}]`
		const toolValue = value[index]
		if (!isRecord(toolValue)) {
			return fail(`${path} must be an object`, 400)
		}
		const name = readString(toolValue, 'name')
		if (name === undefined) {
			return fail(`${path}.name must be a string`, 400)
		}
		const schema = parseJsonValue(toolValue.input_schema, `${path}.input_schema`)
		if (!schema.ok) {
			return schema
		}
		if (!isRecord(schema.value)) {
			return fail(`${path}.input_schema must be an object`, 400)
		}
		const description = readString(toolValue, 'description')
		tools.push({
			input_schema: schema.value,
			name,
			...(description === undefined ? {} : { description }),
		})
	}
	return ok(tools)
}

function parseToolChoice(value: unknown): Result<AnthropicToolChoice | undefined> {
	if (value === undefined) {
		return ok(undefined)
	}
	if (!isRecord(value)) {
		return fail('tool_choice must be an object', 400)
	}
	const type = readString(value, 'type')
	if (type === 'auto' || type === 'any') {
		return ok({ type })
	}
	if (type === 'tool') {
		const name = readString(value, 'name')
		return name === undefined ? fail('tool_choice.name must be a string', 400) : ok({ name, type })
	}
	return fail('tool_choice.type must be auto, any, or tool', 400)
}

function parseSystem(value: unknown): Result<string | readonly AnthropicTextBlock[] | undefined> {
	if (value === undefined) {
		return ok(undefined)
	}
	if (typeof value === 'string') {
		return ok(value)
	}
	if (!Array.isArray(value)) {
		return fail('system must be a string or text block array', 400)
	}
	const blocks: AnthropicTextBlock[] = []
	for (let index = 0; index < value.length; index += 1) {
		const block = parseTextBlock(value[index], `system[${index}]`)
		if (!block.ok) {
			return block
		}
		blocks.push(block.value)
	}
	return ok(blocks)
}

function parseThinking(value: unknown): Result<AnthropicRequest['thinking']> {
	if (value === undefined) {
		return ok(undefined)
	}
	if (!isRecord(value)) {
		return fail('thinking must be an object', 400)
	}
	const type = readString(value, 'type')
	if (type === 'adaptive') {
		return ok({ type: 'adaptive' })
	}
	if (type === 'disabled') {
		return ok({ type: 'disabled' })
	}
	if (type !== 'enabled') {
		return fail('thinking.type must be adaptive, disabled, or enabled', 400)
	}
	const budget = readNumber(value, 'budget_tokens')
	return budget === undefined || budget < 1
		? fail('thinking.budget_tokens must be a positive number', 400)
		: ok({ budget_tokens: budget, type: 'enabled' })
}

function parseOutputConfig(value: unknown): Result<AnthropicRequest['output_config']> {
	if (value === undefined) {
		return ok(undefined)
	}
	if (!isRecord(value)) {
		return fail('output_config must be an object', 400)
	}
	const effort = readString(value, 'effort')
	if (effort === undefined) {
		return ok({})
	}
	if (
		effort !== 'low' &&
		effort !== 'medium' &&
		effort !== 'high' &&
		effort !== 'xhigh' &&
		effort !== 'max'
	) {
		return fail('output_config.effort must be low, medium, high, xhigh, or max', 400)
	}
	return ok({ effort })
}

function parseMetadata(value: unknown): Result<AnthropicRequest['metadata']> {
	if (value === undefined) {
		return ok(undefined)
	}
	if (!isRecord(value)) {
		return fail('metadata must be an object', 400)
	}
	const userId = readString(value, 'user_id')
	return ok(userId === undefined ? {} : { user_id: userId })
}

export function parseAnthropicRequest(value: unknown): Result<AnthropicRequest> {
	if (!isRecord(value)) {
		return fail('request body must be a JSON object', 400)
	}
	const model = readString(value, 'model')
	const maxTokens = readNumber(value, 'max_tokens')
	const rawMessages = readArray(value, 'messages')
	if (model === undefined) {
		return fail('model must be a string', 400)
	}
	if (maxTokens === undefined || maxTokens < 1) {
		return fail('max_tokens must be a positive number', 400)
	}
	if (rawMessages === undefined || rawMessages.length === 0) {
		return fail('messages must not be empty', 400)
	}
	const messages: AnthropicMessage[] = []
	for (let index = 0; index < rawMessages.length; index += 1) {
		const message = parseMessage(rawMessages[index], index)
		if (!message.ok) {
			return message
		}
		messages.push(message.value)
	}
	const system = parseSystem(value.system)
	if (!system.ok) {
		return system
	}
	const tools =
		value.tools === undefined
			? ok<readonly AnthropicTool[] | undefined>(undefined)
			: parseTools(value.tools)
	if (!tools.ok) {
		return tools
	}
	const toolChoice = parseToolChoice(value.tool_choice)
	if (!toolChoice.ok) {
		return toolChoice
	}
	const thinking = parseThinking(value.thinking)
	if (!thinking.ok) {
		return thinking
	}
	const outputConfig = parseOutputConfig(value.output_config)
	if (!outputConfig.ok) {
		return outputConfig
	}
	const metadata = parseMetadata(value.metadata)
	if (!metadata.ok) {
		return metadata
	}
	const temperature = readNumber(value, 'temperature')
	const topP = readNumber(value, 'top_p')
	if (value.temperature !== undefined && temperature === undefined) {
		return fail('temperature must be a number', 400)
	}
	if (value.top_p !== undefined && topP === undefined) {
		return fail('top_p must be a number', 400)
	}
	const stopSequences =
		value.stop_sequences === undefined ? undefined : readArray(value, 'stop_sequences')
	if (value.stop_sequences !== undefined && stopSequences === undefined) {
		return fail('stop_sequences must be an array', 400)
	}
	const stops: string[] = []
	if (stopSequences !== undefined) {
		for (let index = 0; index < stopSequences.length; index += 1) {
			if (typeof stopSequences[index] !== 'string') {
				return fail(`stop_sequences[${index}] must be a string`, 400)
			}
			const stop = stopSequences[index]
			if (typeof stop !== 'string') {
				return fail(`stop_sequences[${index}] must be a string`, 400)
			}
			stops.push(stop)
		}
	}
	const serviceTier = readString(value, 'service_tier')
	if (serviceTier !== undefined && serviceTier !== 'auto' && serviceTier !== 'standard_only') {
		return fail('service_tier must be auto or standard_only', 400)
	}
	return ok({
		max_tokens: maxTokens,
		messages,
		model,
		stream: value.stream === true,
		...(system.value === undefined ? {} : { system: system.value }),
		...(tools.value === undefined ? {} : { tools: tools.value }),
		...(toolChoice.value === undefined ? {} : { tool_choice: toolChoice.value }),
		...(thinking.value === undefined ? {} : { thinking: thinking.value }),
		...(outputConfig.value === undefined ? {} : { output_config: outputConfig.value }),
		...(metadata.value === undefined ? {} : { metadata: metadata.value }),
		...(temperature === undefined ? {} : { temperature }),
		...(topP === undefined ? {} : { top_p: topP }),
		...(stops.length === 0 ? {} : { stop_sequences: stops }),
		...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
	})
}
