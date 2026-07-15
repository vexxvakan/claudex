import { consumeSse } from './sse.ts'
import { type Result, fail, ok } from './result.ts'
import type {
	AnthropicContentBlock,
	AnthropicResponse,
	AnthropicUsage,
	JsonValue,
	ResponsesEvent,
} from './protocol.ts'

interface RecordValue {
	readonly [key: string]: unknown
}

interface ToolState {
	readonly key: string
	readonly id: string
	name: string
	arguments: string
}

export interface ResponseAccumulator {
	id: string
	model: string
	text: string
	reasoning: string
	readonly tools: Map<string, ToolState>
	inputTokens: number
	outputTokens: number
	status: string
	incompleteReason: string | undefined
}

function isRecord(value: unknown): value is RecordValue {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function record(value: unknown): RecordValue | undefined {
	return isRecord(value) ? value : undefined
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined
}

function numberValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return true
	}
	if (typeof value === 'number') {
		return Number.isFinite(value)
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			if (!isJsonValue(item)) {
				return false
			}
		}
		return true
	}
	if (!isRecord(value)) {
		return false
	}
	for (const item of Object.values(value)) {
		if (!isJsonValue(item)) {
			return false
		}
	}
	return true
}

function responseValue(event: ResponsesEvent): RecordValue | undefined {
	return record(event.response)
}

function contentText(item: RecordValue): string {
	const { content } = item
	if (!Array.isArray(content)) {
		return ''
	}
	const parts: string[] = []
	for (const partValue of content) {
		const part = record(partValue)
		if (part === undefined || part.type !== 'output_text') {
			continue
		}
		const text = stringValue(part.text)
		if (text !== undefined) {
			parts.push(text)
		}
	}
	return parts.join('')
}

export function createAccumulator(model: string): ResponseAccumulator {
	return {
		id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
		incompleteReason: undefined,
		inputTokens: 0,
		model,
		outputTokens: 0,
		reasoning: '',
		status: 'in_progress',
		text: '',
		tools: new Map(),
	}
}

function addTool(
	accumulator: ResponseAccumulator,
	item: RecordValue,
	fallbackKey: string,
): ToolState {
	const key = stringValue(item.id) ?? fallbackKey
	const existing = accumulator.tools.get(key)
	if (existing !== undefined) {
		return existing
	}
	const callId = stringValue(item.call_id) ?? key
	const tool: ToolState = {
		arguments: stringValue(item.arguments) ?? '',
		id: callId,
		key,
		name: stringValue(item.name) ?? 'tool',
	}
	accumulator.tools.set(key, tool)
	return tool
}

function applyCreated(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	const response = responseValue(event)
	if (response === undefined) {
		return
	}
	const id = stringValue(response.id)
	const model = stringValue(response.model)
	if (id !== undefined) {
		accumulator.id = id
	}
	if (model !== undefined) {
		accumulator.model = model
	}
}

function applyOutputItemAdded(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	const item = record(event.item)
	if (item === undefined) {
		return
	}
	if (item.type === 'function_call') {
		addTool(accumulator, item, `tool_${String(event.output_index)}`)
	}
}

function applyTextDone(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	if (accumulator.text.length > 0) {
		return
	}
	const text = stringValue(event.text)
	if (text !== undefined) {
		accumulator.text = text
	}
}

function applyFunctionDelta(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	const itemId = stringValue(event.item_id) ?? `tool_${String(event.output_index)}`
	const item: RecordValue = { id: itemId }
	const tool = addTool(accumulator, item, itemId)
	const delta = stringValue(event.delta)
	if (delta !== undefined) {
		tool.arguments += delta
	}
}

function applyFunctionDone(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	const itemId = stringValue(event.item_id) ?? `tool_${String(event.output_index)}`
	const item: RecordValue = { arguments: event.arguments, id: itemId, name: event.name }
	const tool = addTool(accumulator, item, itemId)
	const name = stringValue(event.name)
	const argumentsValue = stringValue(event.arguments)
	if (name !== undefined) {
		tool.name = name
	}
	if (argumentsValue !== undefined) {
		tool.arguments = argumentsValue
	}
}

function applyOutputItemDone(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	const item = record(event.item)
	if (item === undefined) {
		return
	}
	if (item.type === 'function_call') {
		const tool = addTool(accumulator, item, `tool_${String(event.output_index)}`)
		const name = stringValue(item.name)
		const argumentsValue = stringValue(item.arguments)
		if (name !== undefined) {
			tool.name = name
		}
		if (argumentsValue !== undefined) {
			tool.arguments = argumentsValue
		}
	}
	if (item.type === 'message' && accumulator.text.length === 0) {
		accumulator.text = contentText(item)
	}
}

function applyCompleted(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	const response = responseValue(event)
	if (response === undefined) {
		return
	}
	const id = stringValue(response.id)
	const model = stringValue(response.model)
	const status = stringValue(response.status)
	const usage = record(response.usage)
	const incomplete = record(response.incomplete_details)
	if (id !== undefined) {
		accumulator.id = id
	}
	if (model !== undefined) {
		accumulator.model = model
	}
	if (status !== undefined) {
		accumulator.status = status
	}
	if (incomplete !== undefined) {
		accumulator.incompleteReason = stringValue(incomplete.reason)
	}
	if (usage !== undefined) {
		accumulator.inputTokens = numberValue(usage.input_tokens) ?? accumulator.inputTokens
		accumulator.outputTokens = numberValue(usage.output_tokens) ?? accumulator.outputTokens
	}
}

export function applyResponseEvent(accumulator: ResponseAccumulator, event: ResponsesEvent): void {
	switch (event.type) {
		case 'response.created':
		case 'response.in_progress': {
			applyCreated(accumulator, event)
			break
		}
		case 'response.output_item.added': {
			applyOutputItemAdded(accumulator, event)
			break
		}
		case 'response.output_text.delta': {
			const delta = stringValue(event.delta)
			if (delta !== undefined) {
				accumulator.text += delta
			}
			break
		}
		case 'response.output_text.done': {
			applyTextDone(accumulator, event)
			break
		}
		case 'response.function_call_arguments.delta': {
			applyFunctionDelta(accumulator, event)
			break
		}
		case 'response.function_call_arguments.done': {
			applyFunctionDone(accumulator, event)
			break
		}
		case 'response.output_item.done': {
			applyOutputItemDone(accumulator, event)
			break
		}
		case 'response.reasoning_summary_text.delta': {
			const delta = stringValue(event.delta)
			if (delta !== undefined) {
				accumulator.reasoning += delta
			}
			break
		}
		case 'response.completed': {
			applyCompleted(accumulator, event)
			break
		}
	}
}

function parseToolInput(value: string): Result<JsonValue> {
	try {
		const parsed = JSON.parse(value) as unknown
		return isRecord(parsed) && isJsonValue(parsed)
			? ok(parsed)
			: fail('Codex returned a non-object tool input', 502)
	} catch (error: unknown) {
		return fail('Codex returned invalid tool arguments', 502, error)
	}
}

function responseContent(
	accumulator: ResponseAccumulator,
): Result<readonly AnthropicContentBlock[]> {
	const content: AnthropicContentBlock[] = []
	if (accumulator.text.length > 0 || accumulator.tools.size === 0) {
		content.push({ type: 'text', text: accumulator.text })
	}
	for (const tool of accumulator.tools.values()) {
		const input = parseToolInput(tool.arguments)
		if (!input.ok) {
			return input
		}
		content.push({ id: tool.id, input: input.value, name: tool.name, type: 'tool_use' })
	}
	return ok(content)
}

export function toAnthropicResponse(accumulator: ResponseAccumulator): Result<AnthropicResponse> {
	const content = responseContent(accumulator)
	if (!content.ok) {
		return content
	}
	const usage: AnthropicUsage = {
		input_tokens: accumulator.inputTokens,
		output_tokens: accumulator.outputTokens,
	}
	const stopReason =
		accumulator.tools.size > 0
			? 'tool_use'
			: accumulator.incompleteReason === 'max_output_tokens'
				? 'max_tokens'
				: 'end_turn'
	return ok({
		content: content.value,
		id: accumulator.id,
		model: accumulator.model,
		role: 'assistant',
		stop_reason: stopReason,
		stop_sequence: null,
		type: 'message',
		usage,
	})
}

export function collectAnthropicResponse(
	body: ReadableStream<Uint8Array>,
	model: string,
): Promise<Result<AnthropicResponse>> {
	const accumulator = createAccumulator(model)
	return consumeSse(body, (event) => {
		applyResponseEvent(accumulator, event)
		return ok(undefined)
	}).then((result) => (result.ok ? toAnthropicResponse(accumulator) : result))
}
