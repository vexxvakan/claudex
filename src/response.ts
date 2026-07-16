import type Anthropic from '@anthropic-ai/sdk'
import type OpenAI from 'openai'

import { type Result, fail, ok } from './result.ts'
import { consumeSse } from './sse.ts'
import { encodeReasoning } from './translate.ts'

interface ToolState {
	readonly key: string
	readonly id: string
	name: string
	arguments: string
	outputIndex: number
}

interface HostedState {
	readonly block: Anthropic.ContentBlock
	readonly outputIndex: number
	readonly subIndex: number
}

export interface ResponseAccumulator {
	id: string
	model: string
	text: string
	refusal: string
	reasoningText: string
	reasoning: OpenAI.Responses.ResponseReasoningItem | undefined
	readonly tools: Map<string, ToolState>
	readonly hosted: HostedState[]
	readonly citations: Anthropic.TextCitation[]
	textIndex: number
	refusalIndex: number
	reasoningIndex: number
	cacheReadInputTokens: number | null
	cacheWriteInputTokens: number | null
	inputTokens: number
	outputTokens: number
	status: OpenAI.Responses.ResponseStatus
	incompleteReason: string | undefined
	error: string | undefined
}

export function usage(
	inputTokens: number,
	outputTokens: number,
	cacheReadInputTokens: number | null = null,
	cacheWriteInputTokens: number | null = null,
): Anthropic.Usage {
	return {
		cache_creation: null,
		cache_creation_input_tokens: cacheWriteInputTokens,
		cache_read_input_tokens: cacheReadInputTokens,
		inference_geo: null,
		input_tokens: inputTokens,
		output_tokens: outputTokens,
		output_tokens_details: null,
		server_tool_use: null,
		service_tier: null,
	}
}

function eventIndex(value: number | undefined): number {
	return value ?? Number.POSITIVE_INFINITY
}

export function createAccumulator(model: string): ResponseAccumulator {
	return {
		error: undefined,
		citations: [],
		hosted: [],
		id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
		incompleteReason: undefined,
		inputTokens: 0,
		model,
		outputTokens: 0,
		reasoning: undefined,
		reasoningIndex: Number.POSITIVE_INFINITY,
		cacheReadInputTokens: null,
		cacheWriteInputTokens: null,
		reasoningText: '',
		refusal: '',
		refusalIndex: Number.POSITIVE_INFINITY,
		status: 'in_progress',
		text: '',
		textIndex: Number.POSITIVE_INFINITY,
		tools: new Map(),
	}
}

function addTool(
	accumulator: ResponseAccumulator,
	item: OpenAI.Responses.ResponseFunctionToolCall,
	outputIndex = Number.POSITIVE_INFINITY,
): ToolState {
	const key = item.id ?? `fc_${item.call_id}`
	const existing = accumulator.tools.get(key)
	if (existing !== undefined) {
		existing.arguments = item.arguments
		existing.name = item.name
		existing.outputIndex = Math.min(existing.outputIndex, outputIndex)
		return existing
	}
	const tool = {
		arguments: item.arguments,
		id: item.call_id,
		key,
		name: item.name,
		outputIndex,
	}
	accumulator.tools.set(key, tool)
	return tool
}

function citation(
	text: string,
	annotation: OpenAI.Responses.ResponseOutputText.URLCitation,
): Anthropic.CitationsWebSearchResultLocation {
	return {
		cited_text: text.slice(annotation.start_index, annotation.end_index),
		encrypted_index: Buffer.from(JSON.stringify(annotation)).toString('base64url'),
		title: annotation.title,
		type: 'web_search_result_location',
		url: annotation.url,
	}
}

function appendMessage(
	accumulator: ResponseAccumulator,
	item: OpenAI.Responses.ResponseOutputMessage,
	outputIndex: number,
): Result<void> {
	const hasStreamedText = accumulator.text.length > 0 || accumulator.refusal.length > 0
	for (const part of item.content) {
		if (part.type === 'refusal') {
			accumulator.refusalIndex = Math.min(accumulator.refusalIndex, outputIndex)
			if (!hasStreamedText) accumulator.refusal += part.refusal
			continue
		}
		accumulator.textIndex = Math.min(accumulator.textIndex, outputIndex)
		if (!hasStreamedText) accumulator.text += part.text
		for (const annotation of part.annotations ?? []) {
			if (annotation.type !== 'url_citation') {
				return fail(`Codex annotation ${annotation.type} has no Anthropic mapping`, 502)
			}
			addCitation(accumulator, citation(part.text, annotation))
		}
	}
	return ok(undefined)
}

function addCitation(
	accumulator: ResponseAccumulator,
	value: Anthropic.CitationsWebSearchResultLocation,
): void {
	const exists = accumulator.citations.some(
		(item) =>
			item.type === value.type &&
			item.url === value.url &&
			item.cited_text === value.cited_text &&
			item.encrypted_index === value.encrypted_index,
	)
	if (!exists) accumulator.citations.push(value)
}

export function hostedBlocks(
	item: OpenAI.Responses.ResponseOutputItem,
): readonly Anthropic.ContentBlock[] {
	switch (item.type) {
		case 'web_search_call': {
			const queries =
				item.action.type === 'search'
					? (item.action.queries ?? (item.action.query === undefined ? [] : [item.action.query]))
					: []
			const sources = item.action.type === 'search' ? (item.action.sources ?? []) : []
			return [
				{
					caller: { type: 'direct' },
					id: item.id,
					input: { query: queries.join(' ') },
					name: 'web_search',
					type: 'server_tool_use',
				},
				{
					caller: { type: 'direct' },
					content: sources.map((source) => ({
						encrypted_content: Buffer.from(source.url).toString('base64url'),
						page_age: null,
						title: source.url,
						type: 'web_search_result',
						url: source.url,
					})),
					tool_use_id: item.id,
					type: 'web_search_tool_result',
				},
			]
		}
		case 'tool_search_call':
			return [
				{
					caller: { type: 'direct' },
					id: item.call_id ?? item.id,
					input: item.arguments,
					name: 'tool_search_tool_bm25',
					type: 'server_tool_use',
				},
			]
		case 'tool_search_output':
			return [
				{
					content: {
						tool_references: item.tools.flatMap((tool) =>
							'name' in tool && typeof tool.name === 'string'
								? [{ tool_name: tool.name, type: 'tool_reference' as const }]
								: [],
						),
						type: 'tool_search_tool_search_result',
					},
					tool_use_id: item.call_id ?? item.id,
					type: 'tool_search_tool_result',
				},
			]
		default:
			return []
	}
}

function applyOutputItem(
	accumulator: ResponseAccumulator,
	item: OpenAI.Responses.ResponseOutputItem,
	outputIndex: number,
): Result<void> {
	switch (item.type) {
		case 'message':
			return appendMessage(accumulator, item, outputIndex)
		case 'reasoning':
			accumulator.reasoning = item
			accumulator.reasoningIndex = Math.min(accumulator.reasoningIndex, outputIndex)
			if (accumulator.reasoningText.length === 0) {
				accumulator.reasoningText = (item.summary ?? []).map((part) => part.text).join('')
			}
			return ok(undefined)
		case 'function_call':
			addTool(accumulator, item, outputIndex)
			return ok(undefined)
		case 'web_search_call':
		case 'tool_search_call':
		case 'tool_search_output': {
			const blocks = hostedBlocks(item)
			accumulator.hosted.push(
				...blocks.map((block, subIndex) => ({ block, outputIndex, subIndex })),
			)
			return ok(undefined)
		}
		case 'additional_tools':
			return ok(undefined)
		default:
			return fail(`Codex response item ${item.type} has no Anthropic mapping`, 502)
	}
}

function applyTerminal(
	accumulator: ResponseAccumulator,
	response: OpenAI.Responses.Response,
): Result<void> {
	const partial = response as Partial<OpenAI.Responses.Response>
	accumulator.id = partial.id ?? accumulator.id
	accumulator.model = partial.model ?? accumulator.model
	accumulator.status = response.status ?? accumulator.status
	accumulator.incompleteReason = response.incomplete_details?.reason
	accumulator.inputTokens = response.usage?.input_tokens ?? accumulator.inputTokens
	accumulator.outputTokens = response.usage?.output_tokens ?? accumulator.outputTokens
	accumulator.cacheReadInputTokens =
		response.usage?.input_tokens_details?.cached_tokens ?? accumulator.cacheReadInputTokens
	accumulator.cacheWriteInputTokens =
		response.usage?.input_tokens_details?.cache_write_tokens ?? accumulator.cacheWriteInputTokens
	if (response.error !== undefined && response.error !== null) {
		accumulator.error = response.error.message
	}
	if (
		accumulator.text.length === 0 &&
		accumulator.reasoning === undefined &&
		accumulator.tools.size === 0 &&
		accumulator.hosted.length === 0
	) {
		for (const [index, item] of (response.output ?? []).entries()) {
			const applied = applyOutputItem(accumulator, item, index)
			if (!applied.ok) return applied
		}
	}
	return ok(undefined)
}

export function applyResponseEvent(
	accumulator: ResponseAccumulator,
	event: OpenAI.Responses.ResponseStreamEvent,
): Result<void> {
	switch (event.type) {
		case 'response.created':
		case 'response.in_progress':
		case 'response.queued':
			accumulator.id = event.response.id ?? accumulator.id
			accumulator.model = event.response.model ?? accumulator.model
			accumulator.status = event.response.status ?? accumulator.status
			return ok(undefined)
		case 'response.output_item.added':
			if (event.item.type === 'function_call') {
				addTool(accumulator, event.item, eventIndex(event.output_index))
			}
			if (event.item.type === 'reasoning') {
				accumulator.reasoningIndex = Math.min(
					accumulator.reasoningIndex,
					eventIndex(event.output_index),
				)
			}
			return ok(undefined)
		case 'response.output_item.done':
			return applyOutputItem(accumulator, event.item, eventIndex(event.output_index))
		case 'response.output_text.delta':
			accumulator.textIndex = Math.min(accumulator.textIndex, eventIndex(event.output_index))
			accumulator.text += event.delta
			return ok(undefined)
		case 'response.output_text.done':
			if (accumulator.text.length === 0) accumulator.text = event.text
			return ok(undefined)
		case 'response.refusal.delta':
			accumulator.refusalIndex = Math.min(accumulator.refusalIndex, eventIndex(event.output_index))
			accumulator.refusal += event.delta
			return ok(undefined)
		case 'response.refusal.done':
			if (accumulator.refusal.length === 0) accumulator.refusal = event.refusal
			return ok(undefined)
		case 'response.output_text.annotation.added': {
			const annotation =
				event.annotation as Partial<OpenAI.Responses.ResponseOutputText.URLCitation>
			if (
				annotation.type !== 'url_citation' ||
				typeof annotation.start_index !== 'number' ||
				typeof annotation.end_index !== 'number' ||
				typeof annotation.title !== 'string' ||
				typeof annotation.url !== 'string'
			) {
				return fail('Codex returned an unsupported output annotation', 502)
			}
			addCitation(
				accumulator,
				citation(accumulator.text, annotation as OpenAI.Responses.ResponseOutputText.URLCitation),
			)
			return ok(undefined)
		}
		case 'response.reasoning_summary_text.delta':
		case 'response.reasoning_text.delta':
			accumulator.reasoningIndex = Math.min(
				accumulator.reasoningIndex,
				eventIndex(event.output_index),
			)
			accumulator.reasoningText += event.delta
			return ok(undefined)
		case 'response.function_call_arguments.delta': {
			const tool = accumulator.tools.get(event.item_id)
			if (tool !== undefined) tool.arguments += event.delta
			return ok(undefined)
		}
		case 'response.function_call_arguments.done': {
			const tool = accumulator.tools.get(event.item_id)
			if (tool !== undefined) tool.arguments = event.arguments
			return ok(undefined)
		}
		case 'response.completed':
		case 'response.incomplete':
		case 'response.failed':
			return applyTerminal(accumulator, event.response)
		case 'error':
			accumulator.error = event.message
			return fail(`Codex stream error: ${event.message}`, 502)
		default:
			return ok(undefined)
	}
}

function parseToolInput(value: string): Result<Record<string, unknown>> {
	try {
		const parsed = JSON.parse(value) as unknown
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? ok(parsed as Record<string, unknown>)
			: fail('Codex returned a non-object tool input', 502)
	} catch (error: unknown) {
		return fail('Codex returned invalid tool arguments', 502, error)
	}
}

function responseContent(accumulator: ResponseAccumulator): Result<Anthropic.ContentBlock[]> {
	const ordered: Array<{
		readonly block: Anthropic.ContentBlock
		readonly outputIndex: number
		readonly subIndex: number
	}> = []
	if (accumulator.reasoning !== undefined) {
		ordered.push({
			block: {
				signature: encodeReasoning(accumulator.reasoning),
				thinking: accumulator.reasoningText,
				type: 'thinking',
			},
			outputIndex: accumulator.reasoningIndex,
			subIndex: 0,
		})
	}
	if (accumulator.refusal.length > 0) {
		ordered.push({
			block: { citations: null, text: accumulator.refusal, type: 'text' },
			outputIndex: accumulator.refusalIndex,
			subIndex: 0,
		})
	} else if (
		accumulator.text.length > 0 ||
		(ordered.length === 0 && accumulator.tools.size === 0 && accumulator.hosted.length === 0)
	) {
		ordered.push({
			block: {
				citations: accumulator.citations.length === 0 ? null : accumulator.citations,
				text: accumulator.text,
				type: 'text',
			},
			outputIndex: accumulator.textIndex,
			subIndex: 0,
		})
	}
	ordered.push(...accumulator.hosted)
	for (const tool of accumulator.tools.values()) {
		const input = parseToolInput(tool.arguments)
		if (!input.ok) return input
		ordered.push({
			block: {
				caller: { type: 'direct' },
				id: tool.id,
				input: input.value,
				name: tool.name,
				type: 'tool_use',
			},
			outputIndex: tool.outputIndex,
			subIndex: 0,
		})
	}
	ordered.sort(
		(left, right) => left.outputIndex - right.outputIndex || left.subIndex - right.subIndex,
	)
	return ok(ordered.map((item) => item.block))
}

export function toAnthropicResponse(accumulator: ResponseAccumulator): Result<Anthropic.Message> {
	if (accumulator.error !== undefined || accumulator.status === 'failed') {
		return fail(accumulator.error ?? 'Codex response failed', 502)
	}
	const content = responseContent(accumulator)
	if (!content.ok) return content
	const stopReason: Anthropic.StopReason =
		accumulator.refusal.length > 0
			? 'refusal'
			: accumulator.tools.size > 0
				? 'tool_use'
				: accumulator.incompleteReason === 'max_output_tokens'
					? 'max_tokens'
					: accumulator.status === 'incomplete'
						? 'pause_turn'
						: 'end_turn'
	return ok({
		container: null,
		content: content.value,
		id: accumulator.id,
		model: accumulator.model,
		role: 'assistant',
		stop_details:
			accumulator.refusal.length === 0
				? null
				: { category: null, explanation: accumulator.refusal, type: 'refusal' },
		stop_reason: stopReason,
		stop_sequence: null,
		type: 'message',
		usage: usage(
			accumulator.inputTokens,
			accumulator.outputTokens,
			accumulator.cacheReadInputTokens,
			accumulator.cacheWriteInputTokens,
		),
	})
}

export function collectAnthropicResponse(
	body: ReadableStream<Uint8Array>,
	model: string,
): Promise<Result<Anthropic.Message>> {
	const accumulator = createAccumulator(model)
	return consumeSse(body, (event) => applyResponseEvent(accumulator, event)).then((result) =>
		result.ok ? toAnthropicResponse(accumulator) : result,
	)
}
