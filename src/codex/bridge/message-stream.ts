import type Anthropic from '@anthropic-ai/sdk'

import type { ClaudeToolUse } from '../../dynamic-tools.ts'
import { encodeDiscardedReasoning } from '../../translate.ts'
import type { UsageTokens } from '../../usage.ts'

export interface CompactionBlock {
	readonly content: string
	readonly encrypted_content: string | null
	readonly type: 'compaction'
}

export interface MessageStream {
	readonly assistantValue: () => {
		readonly content: readonly (Anthropic.ContentBlock | CompactionBlock)[]
		readonly role: string
	}
	readonly cancel: () => void
	readonly compaction: (encryptedContent: string | null) => void
	readonly completed: Promise<Anthropic.Message>
	readonly error: (message: string) => boolean
	readonly finish: (stopReason: Anthropic.Message['stop_reason']) => void
	readonly messageEnd: () => void
	readonly messageId: string
	readonly response: Response
	readonly setUsage: (usage: UsageTokens) => void
	readonly text: (delta: string) => void
	readonly thinking: (delta: string) => void
	readonly tools: (toolUses: readonly ClaudeToolUse[]) => void
	readonly usage: () => UsageTokens
}

const emit = (
	controller: ReadableStreamDefaultController<Uint8Array>,
	event: string,
	value: unknown,
): void => {
	controller.enqueue(
		new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`),
	)
}

export const createMessageStream = (model: string, onCancel: () => void): MessageStream => {
	const blocks: (Anthropic.ContentBlock | CompactionBlock)[] = []
	const messageId = `msg_${crypto.randomUUID().replaceAll('-', '')}`
	let activeIndex: number | undefined
	let activeType: 'text' | 'thinking' | undefined
	let closed = false
	let controller!: ReadableStreamDefaultController<Uint8Array>
	let reject!: (error: Error) => void
	let resolve!: (message: Anthropic.Message) => void
	let textValue = ''
	let thinkingValue = ''
	let usageValue: UsageTokens = { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 }

	const completed = new Promise<Anthropic.Message>((complete, fail) => {
		resolve = complete
		reject = fail
	})
	// Streaming callers do not await completion, but non-streaming callers still need its rejection.
	void completed.catch(() => undefined)

	const cancel = (closeBody = true): void => {
		if (closed) return
		closed = true
		onCancel()
		reject(new Error('Codex turn cancelled'))
		if (closeBody) {
			try {
				controller.close()
			} catch {
				// The response consumer may already be closing the body.
			}
		}
	}

	const response = new Response(
		new ReadableStream<Uint8Array>({
			cancel: () => cancel(false),
			start: (started) => {
				controller = started
				emit(controller, 'message_start', {
					message: {
						content: [],
						id: messageId,
						model,
						role: 'assistant',
						stop_reason: null,
						stop_sequence: null,
						type: 'message',
						usage: {
							cache_creation_input_tokens: 0,
							cache_read_input_tokens: 0,
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: 'message_start',
				})
			},
		}),
		{
			headers: {
				'cache-control': 'no-cache',
				connection: 'keep-alive',
				'content-type': 'text/event-stream',
				'x-accel-buffering': 'no',
			},
		},
	)

	const stopActive = (): void => {
		if (activeIndex === undefined) return
		if (activeType === 'thinking') {
			emit(controller, 'content_block_delta', {
				delta: { signature: encodeDiscardedReasoning(), type: 'signature_delta' },
				index: activeIndex,
				type: 'content_block_delta',
			})
		}
		emit(controller, 'content_block_stop', {
			index: activeIndex,
			type: 'content_block_stop',
		})
		activeIndex = undefined
		activeType = undefined
		textValue = ''
		thinkingValue = ''
	}

	const setUsage = (usage: UsageTokens): void => {
		usageValue = usage
	}

	const text = (delta: string): void => {
		if (closed || delta.length === 0) return
		if (activeType !== undefined && activeType !== 'text') stopActive()
		if (activeIndex === undefined) {
			activeIndex = blocks.length
			activeType = 'text'
			blocks.push({ citations: null, text: '', type: 'text' })
			emit(controller, 'content_block_start', {
				content_block: { text: '', type: 'text' },
				index: activeIndex,
				type: 'content_block_start',
			})
		}
		textValue += delta
		blocks[activeIndex] = { citations: null, text: textValue, type: 'text' }
		emit(controller, 'content_block_delta', {
			delta: { text: delta, type: 'text_delta' },
			index: activeIndex,
			type: 'content_block_delta',
		})
	}

	const messageEnd = (): void => {
		if (!closed && activeType === 'text') stopActive()
	}

	const compaction = (encryptedContent: string | null): void => {
		if (closed) return
		stopActive()
		const index = blocks.length
		const content = 'Earlier conversation context was compacted by Codex.'
		blocks.push({ content, encrypted_content: encryptedContent, type: 'compaction' })
		emit(controller, 'content_block_start', {
			content_block: { content: null, encrypted_content: null, type: 'compaction' },
			index,
			type: 'content_block_start',
		})
		emit(controller, 'content_block_delta', {
			delta: {
				content,
				encrypted_content: encryptedContent,
				type: 'compaction_delta',
			},
			index,
			type: 'content_block_delta',
		})
		emit(controller, 'content_block_stop', { index, type: 'content_block_stop' })
	}

	const thinking = (delta: string): void => {
		if (closed || delta.length === 0) return
		if (activeType !== undefined && activeType !== 'thinking') stopActive()
		if (activeIndex === undefined) {
			activeIndex = blocks.length
			activeType = 'thinking'
			blocks.push({
				signature: encodeDiscardedReasoning(),
				thinking: '',
				type: 'thinking',
			})
			emit(controller, 'content_block_start', {
				content_block: { signature: '', thinking: '', type: 'thinking' },
				index: activeIndex,
				type: 'content_block_start',
			})
		}
		thinkingValue += delta
		blocks[activeIndex] = {
			signature: encodeDiscardedReasoning(),
			thinking: thinkingValue,
			type: 'thinking',
		}
		emit(controller, 'content_block_delta', {
			delta: { thinking: delta, type: 'thinking_delta' },
			index: activeIndex,
			type: 'content_block_delta',
		})
	}

	const finish = (stopReason: Anthropic.Message['stop_reason']): void => {
		if (closed) return
		stopActive()
		const uncachedInputTokens = Math.max(0, usageValue.inputTokens - usageValue.cachedInputTokens)
		emit(controller, 'message_delta', {
			delta: { stop_reason: stopReason, stop_sequence: null },
			type: 'message_delta',
			usage: {
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: usageValue.cachedInputTokens,
				input_tokens: uncachedInputTokens,
				output_tokens: usageValue.outputTokens,
			},
		})
		emit(controller, 'message_stop', { type: 'message_stop' })
		closed = true
		controller.close()
		resolve({
			content: blocks,
			container: null,
			id: messageId,
			model,
			role: 'assistant',
			stop_reason: stopReason,
			stop_details: null,
			stop_sequence: null,
			type: 'message',
			usage: {
				cache_creation: null,
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: usageValue.cachedInputTokens,
				inference_geo: null,
				input_tokens: uncachedInputTokens,
				output_tokens: usageValue.outputTokens,
				output_tokens_details: null,
				server_tool_use: null,
				service_tier: null,
			},
		} as Anthropic.Message)
	}

	const tools = (toolUses: readonly ClaudeToolUse[]): void => {
		stopActive()
		for (const toolUse of toolUses) {
			const index = blocks.length
			blocks.push(toolUse as Anthropic.ToolUseBlock)
			emit(controller, 'content_block_start', {
				content_block: { id: toolUse.id, input: {}, name: toolUse.name, type: 'tool_use' },
				index,
				type: 'content_block_start',
			})
			emit(controller, 'content_block_delta', {
				delta: { partial_json: JSON.stringify(toolUse.input), type: 'input_json_delta' },
				index,
				type: 'content_block_delta',
			})
			emit(controller, 'content_block_stop', { index, type: 'content_block_stop' })
		}
		finish('tool_use')
	}

	const error = (message: string): boolean => {
		if (closed) return false
		emit(controller, 'error', {
			error: { message, type: 'api_error' },
			type: 'error',
		})
		closed = true
		controller.close()
		reject(new Error(message))
		return true
	}

	const assistantValue = (): {
		readonly content: readonly (Anthropic.ContentBlock | CompactionBlock)[]
		readonly role: string
	} => ({ content: blocks, role: 'assistant' })
	const usage = (): UsageTokens => usageValue

	return {
		assistantValue,
		cancel,
		compaction,
		completed,
		error,
		finish,
		messageEnd,
		messageId,
		response,
		setUsage,
		text,
		thinking,
		tools,
		usage,
	}
}
