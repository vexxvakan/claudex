import { consumeSse } from './sse.ts'
import {
	type ResponseAccumulator,
	applyResponseEvent,
	createAccumulator,
	toAnthropicResponse,
} from './response.ts'
import type { ResponsesEvent } from './protocol.ts'

type BlockKind = 'text' | 'tool'
interface RecordValue {
	readonly [key: string]: unknown
}

interface StreamState {
	readonly accumulator: ResponseAccumulator
	readonly model: string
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
	const encoder = new TextEncoder()
	try {
		controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`))
	} catch {
		return
	}
}

function closeController(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	if (state.closed) {
		return
	}
	try {
		controller.close()
	} catch {
		return
	} finally {
		state.closed = true
	}
}

function record(value: unknown): RecordValue | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as RecordValue)
		: undefined
}

function blockData(
	state: StreamState,
	kind: BlockKind,
	event: ResponsesEvent,
): Record<string, unknown> {
	if (kind === 'text') {
		return { type: 'text', text: '' }
	}
	const item = record(event.item)
	const itemId =
		typeof event.item_id === 'string'
			? event.item_id
			: typeof item?.id === 'string'
				? item.id
				: `tool_${String(event.output_index)}`
	const tool = state.accumulator.tools.get(itemId)
	return {
		id: tool === undefined ? itemId : tool.id,
		input: {},
		name: tool === undefined ? 'tool' : tool.name,
		type: 'tool_use',
	}
}

function closeBlock(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	if (state.active === undefined || state.activeIndex === undefined) {
		return
	}
	emit(controller, 'content_block_stop', { index: state.activeIndex, type: 'content_block_stop' })
	state.active = undefined
	state.activeIndex = undefined
}

function openBlock(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	kind: BlockKind,
	event: ResponsesEvent,
): void {
	if (state.active === kind) {
		return
	}
	closeBlock(state, controller)
	const index = state.blockIndex
	state.blockIndex += 1
	state.active = kind
	state.activeIndex = index
	emit(controller, 'content_block_start', {
		content_block: blockData(state, kind, event),
		index,
		type: 'content_block_start',
	})
}

function completed(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	if (state.hasCompleted || state.closed) {
		return
	}
	closeBlock(state, controller)
	const response = toAnthropicResponse(state.accumulator)
	const stopReason = response.ok ? response.value.stop_reason : 'end_turn'
	const outputTokens = response.ok ? response.value.usage.output_tokens : 0
	emit(controller, 'message_delta', {
		delta: { stop_reason: stopReason, stop_sequence: null },
		type: 'message_delta',
		usage: { output_tokens: outputTokens },
	})
	emit(controller, 'message_stop', { type: 'message_stop' })
	state.hasCompleted = true
}

function processEvent(
	state: StreamState,
	controller: ReadableStreamDefaultController<Uint8Array>,
	event: ResponsesEvent,
): void {
	applyResponseEvent(state.accumulator, event)
	switch (event.type) {
		case 'response.output_item.added': {
			if (record(event.item)?.type === 'function_call') openBlock(state, controller, 'tool', event)
			break
		}
		case 'response.content_part.added': {
			if (record(event.part)?.type === 'output_text') {
				openBlock(state, controller, 'text', event)
			}
			break
		}
		case 'response.output_text.delta': {
			openBlock(state, controller, 'text', event)
			if (state.activeIndex !== undefined && typeof event.delta === 'string') {
				emit(controller, 'content_block_delta', {
					delta: { text: event.delta, type: 'text_delta' },
					index: state.activeIndex,
					type: 'content_block_delta',
				})
			}
			break
		}
		case 'response.function_call_arguments.delta': {
			openBlock(state, controller, 'tool', event)
			if (state.activeIndex !== undefined && typeof event.delta === 'string') {
				emit(controller, 'content_block_delta', {
					delta: { partial_json: event.delta, type: 'input_json_delta' },
					index: state.activeIndex,
					type: 'content_block_delta',
				})
			}
			break
		}
		case 'response.output_item.done': {
			closeBlock(state, controller)
			break
		}
		case 'response.completed': {
			completed(state, controller)
			break
		}
	}
}

function finish(state: StreamState, controller: ReadableStreamDefaultController<Uint8Array>): void {
	if (!state.hasCompleted) {
		completed(state, controller)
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
		hasCompleted: false,
		closed: false,
		model,
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			emit(controller, 'message_start', {
				message: {
					content: [],
					id: state.accumulator.id,
					model: state.model,
					role: 'assistant',
					stop_reason: null,
					stop_sequence: null,
					type: 'message',
					usage: { input_tokens: 0, output_tokens: 0 },
				},
				type: 'message_start',
			})
			void consumeSse(body, (event) => {
				processEvent(state, controller, event)
				return { ok: true, value: undefined }
			})
				.then((result) => {
					if (state.closed) {
						return
					}
					if (!result.ok) {
						emit(controller, 'error', {
							error: { message: result.error.message, type: 'api_error' },
							type: 'error',
						})
					}
					finish(state, controller)
					closeController(state, controller)
				})
				.catch(() => {
					if (state.closed) {
						return
					}
					emit(controller, 'error', {
						error: { message: 'Codex stream failed', type: 'api_error' },
						type: 'error',
					})
					finish(state, controller)
					closeController(state, controller)
				})
		},
		cancel() {
			state.closed = true
		},
	})
}
