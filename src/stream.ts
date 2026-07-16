import type Anthropic from '@anthropic-ai/sdk'
import type OpenAI from 'openai'

import type { ResponsesEvent } from './protocol.ts'
import {
	type ResponseAccumulator,
	applyResponseEvent,
	createAccumulator,
	toAnthropicResponse,
	usage,
} from './response.ts'
import { type Result, fail, ok } from './result.ts'
import { consumeSse } from './sse.ts'
import { encodeReasoning } from './translate.ts'

type BlockKind = 'thinking' | 'text' | 'tool'

interface StreamState {
	readonly accumulator: ResponseAccumulator
	active: BlockKind | undefined
	activeIndex: number | undefined
	blockIndex: number
	hasCompleted: boolean
	closed: boolean
}

function emit(
	controller: ReadableStreamDefaultController<Uint8Array>,
	name: string,
	value: unknown,
): void {
	try {
		controller.enqueue(
			new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`),
		)
	} catch {
		return
	}
}

function closeController(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	if (state.closed) return
	try {
		controller.close()
	} catch {
		return
	} finally {
		state.closed = true
	}
}

function closeBlock(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	if (state.activeIndex === undefined) return
	emit(controller, 'content_block_stop', {
		index: state.activeIndex,
		type: 'content_block_stop',
	} satisfies Anthropic.RawContentBlockStopEvent)
	state.active = undefined
	state.activeIndex = undefined
}

function openBlock(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	kind: BlockKind,
	contentBlock: Anthropic.ContentBlock,
): void {
	if (state.active === kind) return
	closeBlock(state, controller)
	state.active = kind
	state.activeIndex = state.blockIndex
	state.blockIndex += 1
	emit(controller, 'content_block_start', {
		content_block: contentBlock,
		index: state.activeIndex,
		type: 'content_block_start',
	} satisfies Anthropic.RawContentBlockStartEvent)
}

function openText(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	openBlock(state, controller, 'text', { citations: null, text: '', type: 'text' })
}

function openThinking(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	openBlock(state, controller, 'thinking', { signature: '', thinking: '', type: 'thinking' })
}

function openTool(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	item: OpenAI.Responses.ResponseFunctionToolCall,
): void {
	openBlock(state, controller, 'tool', {
		caller: { type: 'direct' },
		id: item.call_id,
		input: {},
		name: item.name,
		type: 'tool_use',
	})
}

function emitDelta(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	delta: Anthropic.RawContentBlockDelta,
): void {
	if (state.activeIndex === undefined) return
	emit(controller, 'content_block_delta', {
		delta,
		index: state.activeIndex,
		type: 'content_block_delta',
	} satisfies Anthropic.RawContentBlockDeltaEvent)
}

function emitAtomicBlock(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	block: Anthropic.ContentBlock,
): void {
	closeBlock(state, controller)
	const index = state.blockIndex
	state.blockIndex += 1
	emit(controller, 'content_block_start', {
		content_block: block,
		index,
		type: 'content_block_start',
	} satisfies Anthropic.RawContentBlockStartEvent)
	emit(controller, 'content_block_stop', {
		index,
		type: 'content_block_stop',
	} satisfies Anthropic.RawContentBlockStopEvent)
}

function hostedBlocks(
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

function complete(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): Result<void> {
	if (state.hasCompleted || state.closed) return ok(undefined)
	closeBlock(state, controller)
	const response = toAnthropicResponse(state.accumulator)
	if (!response.ok) return response
	emit(controller, 'message_delta', {
		delta: {
			container: null,
			stop_details: response.value.stop_details,
			stop_reason: response.value.stop_reason,
			stop_sequence: response.value.stop_sequence,
		},
		type: 'message_delta',
		usage: {
			cache_creation_input_tokens: null,
			cache_read_input_tokens: null,
			input_tokens: response.value.usage.input_tokens,
			output_tokens: response.value.usage.output_tokens,
			output_tokens_details: null,
			server_tool_use: response.value.usage.server_tool_use,
		},
	} satisfies Anthropic.RawMessageDeltaEvent)
	emit(controller, 'message_stop', { type: 'message_stop' } satisfies Anthropic.RawMessageStopEvent)
	state.hasCompleted = true
	return ok(undefined)
}

function processEvent(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	event: ResponsesEvent,
): Result<void> {
	const applied = applyResponseEvent(state.accumulator, event)
	if (!applied.ok) return applied
	switch (event.type) {
		case 'response.output_item.added':
			if (event.item.type === 'function_call') openTool(state, controller, event.item)
			if (event.item.type === 'reasoning') openThinking(state, controller)
			return ok(undefined)
		case 'response.reasoning_summary_text.delta':
		case 'response.reasoning_text.delta':
			openThinking(state, controller)
			emitDelta(state, controller, { thinking: event.delta, type: 'thinking_delta' })
			return ok(undefined)
		case 'response.output_text.delta':
			openText(state, controller)
			emitDelta(state, controller, { text: event.delta, type: 'text_delta' })
			return ok(undefined)
		case 'response.refusal.delta':
			openText(state, controller)
			emitDelta(state, controller, { text: event.delta, type: 'text_delta' })
			return ok(undefined)
		case 'response.output_text.annotation.added': {
			const latest = state.accumulator.citations.at(-1)
			if (latest !== undefined) {
				openText(state, controller)
				emitDelta(state, controller, { citation: latest, type: 'citations_delta' })
			}
			return ok(undefined)
		}
		case 'response.function_call_arguments.delta': {
			const tool = state.accumulator.tools.get(event.item_id)
			if (tool !== undefined) {
				openTool(state, controller, {
					arguments: tool.arguments,
					call_id: tool.id,
					id: tool.key,
					name: tool.name,
					type: 'function_call',
				})
			}
			emitDelta(state, controller, { partial_json: event.delta, type: 'input_json_delta' })
			return ok(undefined)
		}
		case 'response.output_item.done':
			if (event.item.type === 'reasoning' && state.active === 'thinking') {
				emitDelta(state, controller, {
					signature: encodeReasoning(event.item),
					type: 'signature_delta',
				})
			}
			closeBlock(state, controller)
			for (const block of hostedBlocks(event.item)) emitAtomicBlock(state, controller, block)
			return ok(undefined)
		case 'response.completed':
		case 'response.incomplete':
			return complete(state, controller)
		case 'response.failed':
			return fail(event.response.error?.message ?? 'Codex response failed', 502)
		default:
			return ok(undefined)
	}
}

export function createAnthropicStream(
	body: ReadableStream<Uint8Array>,
	model: string,
): ReadableStream<Uint8Array> {
	const state: StreamState = {
		accumulator: createAccumulator(model),
		active: undefined,
		activeIndex: undefined,
		blockIndex: 0,
		closed: false,
		hasCompleted: false,
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			emit(controller, 'message_start', {
				message: {
					container: null,
					content: [],
					id: state.accumulator.id,
					model,
					role: 'assistant',
					stop_details: null,
					stop_reason: null,
					stop_sequence: null,
					type: 'message',
					usage: usage(0, 0),
				},
				type: 'message_start',
			} satisfies Anthropic.RawMessageStartEvent)
			void consumeSse(body, (event) => processEvent(state, controller, event))
				.then((result) => {
					if (state.closed) return
					if (!result.ok) {
						emit(controller, 'error', {
							error: { message: result.error.message, type: 'api_error' },
							type: 'error',
						})
					} else {
						const completed = complete(state, controller)
						if (!completed.ok) {
							emit(controller, 'error', {
								error: { message: completed.error.message, type: 'api_error' },
								type: 'error',
							})
						}
					}
					closeController(state, controller)
				})
				.catch(() => {
					if (state.closed) return
					emit(controller, 'error', {
						error: { message: 'Codex stream failed', type: 'api_error' },
						type: 'error',
					})
					closeController(state, controller)
				})
		},
		cancel() {
			state.closed = true
		},
	})
}
