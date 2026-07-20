import type Anthropic from '@anthropic-ai/sdk'

import { isWebSearchEnabled, type AppServerClient, redactDiagnostic } from './app-server.ts'
import {
	DynamicToolBridge,
	type ClaudeToolUse,
	type DynamicToolCall,
	dynamicToolNames,
	dynamicToolSpecs,
	hasDeferredTools,
	toolInstructions,
} from './dynamic-tools.ts'
import { LineageRegistry } from './lineage.ts'
import {
	type ContextWindowMode,
	gatewayModelForContext,
	longContextWindow,
	standardAutoCompactTokenLimit,
	standardContextWindow,
	withoutContextSuffix,
} from './model-catalog.ts'
import type { RuntimeLogger } from './runtime/log.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'
import { roughInputTokenEstimate } from './token-count.ts'
import { encodeDiscardedReasoning, translateRequest, type TranslationOptions } from './translate.ts'
import { UsageAccumulator, type UsageSnapshot, type UsageTokens } from './usage.ts'

interface ThreadTokenUsage {
	readonly last: UsageTokens
	readonly total: UsageTokens
}

const MAX_SESSION_BINDINGS = 256

interface ThreadRecord {
	active: ActiveTurn | undefined
	readonly createdAt: number
	lastUsage: UsageTokens | undefined
	lastUsedAt: number
	readonly messageHashes: string[]
	readonly scopeHash: string
	subscribed: boolean
	readonly threadId: string
	totalUsage: UsageTokens | undefined
	unsubscribe: Promise<void> | undefined
}

interface ActiveTurn {
	billableUsage: UsageTokens | undefined
	bridge: DynamicToolBridge
	readonly model: string
	readonly previousMessageHashes: readonly string[]
	registered: ReadonlySet<string>
	record: ThreadRecord
	segment: Segment | undefined
	turnId: string
	usageBaseline: UsageTokens | undefined
}

export interface CodexBridgeOptions extends TranslationOptions {
	readonly cwd?: string
	readonly logger?: RuntimeLogger
	readonly registry?: LineageRegistry
	readonly toolTimeoutMs?: number
}

export interface CodexTurnOptions {
	readonly contextWindow?: ContextWindowMode
	readonly fast?: boolean
	readonly sessionId?: string
}

function emit(
	controller: ReadableStreamDefaultController<Uint8Array>,
	event: string,
	value: unknown,
): void {
	controller.enqueue(
		new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`),
	)
}

class Segment {
	readonly completed: Promise<Anthropic.Message>
	readonly messageId = `msg_${crypto.randomUUID().replaceAll('-', '')}`
	readonly response: Response
	readonly #blocks: Anthropic.ContentBlock[] = []
	readonly #model: string
	readonly #onCancel: () => void
	#activeIndex: number | undefined
	#activeType: 'text' | 'thinking' | undefined
	#closed = false
	#controller!: ReadableStreamDefaultController<Uint8Array>
	#resolve!: (message: Anthropic.Message) => void
	#reject!: (error: Error) => void
	#text = ''
	#thinking = ''
	#usage: UsageTokens = { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 }

	constructor(model: string, onCancel: () => void) {
		this.#model = model
		this.#onCancel = onCancel
		this.completed = new Promise((resolve, reject) => {
			this.#resolve = resolve
			this.#reject = reject
		})
		// Streaming callers do not await completion, but non-streaming callers still need its rejection.
		void this.completed.catch(() => undefined)
		this.response = new Response(
			new ReadableStream<Uint8Array>({
				cancel: () => {
					if (!this.#closed) this.#onCancel()
					this.#closed = true
				},
				start: (controller) => {
					this.#controller = controller
					emit(controller, 'message_start', {
						message: {
							content: [],
							id: this.messageId,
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
	}

	setUsage(usage: UsageTokens): void {
		this.#usage = usage
	}

	text(delta: string): void {
		if (this.#closed || delta.length === 0) return
		if (this.#activeType !== undefined && this.#activeType !== 'text') this.#stopActive()
		if (this.#activeIndex === undefined) {
			this.#activeIndex = this.#blocks.length
			this.#activeType = 'text'
			this.#blocks.push({ citations: null, text: '', type: 'text' })
			emit(this.#controller, 'content_block_start', {
				content_block: { text: '', type: 'text' },
				index: this.#activeIndex,
				type: 'content_block_start',
			})
		}
		this.#text += delta
		this.#blocks[this.#activeIndex] = { citations: null, text: this.#text, type: 'text' }
		emit(this.#controller, 'content_block_delta', {
			delta: { text: delta, type: 'text_delta' },
			index: this.#activeIndex,
			type: 'content_block_delta',
		})
	}

	messageEnd(): void {
		if (!this.#closed && this.#activeType === 'text') this.#stopActive()
	}

	thinking(delta: string): void {
		if (this.#closed || delta.length === 0) return
		if (this.#activeType !== undefined && this.#activeType !== 'thinking') this.#stopActive()
		if (this.#activeIndex === undefined) {
			this.#activeIndex = this.#blocks.length
			this.#activeType = 'thinking'
			this.#blocks.push({
				signature: encodeDiscardedReasoning(),
				thinking: '',
				type: 'thinking',
			})
			emit(this.#controller, 'content_block_start', {
				content_block: { signature: '', thinking: '', type: 'thinking' },
				index: this.#activeIndex,
				type: 'content_block_start',
			})
		}
		this.#thinking += delta
		this.#blocks[this.#activeIndex] = {
			signature: encodeDiscardedReasoning(),
			thinking: this.#thinking,
			type: 'thinking',
		}
		emit(this.#controller, 'content_block_delta', {
			delta: { thinking: delta, type: 'thinking_delta' },
			index: this.#activeIndex,
			type: 'content_block_delta',
		})
	}

	tools(toolUses: readonly ClaudeToolUse[]): void {
		this.#stopActive()
		for (const toolUse of toolUses) {
			const index = this.#blocks.length
			this.#blocks.push(toolUse as Anthropic.ToolUseBlock)
			emit(this.#controller, 'content_block_start', {
				content_block: { id: toolUse.id, input: {}, name: toolUse.name, type: 'tool_use' },
				index,
				type: 'content_block_start',
			})
			emit(this.#controller, 'content_block_delta', {
				delta: { partial_json: JSON.stringify(toolUse.input), type: 'input_json_delta' },
				index,
				type: 'content_block_delta',
			})
			emit(this.#controller, 'content_block_stop', { index, type: 'content_block_stop' })
		}
		this.finish('tool_use')
	}

	finish(stopReason: Anthropic.Message['stop_reason']): void {
		if (this.#closed) return
		this.#stopActive()
		const uncachedInputTokens = Math.max(0, this.#usage.inputTokens - this.#usage.cachedInputTokens)
		emit(this.#controller, 'message_delta', {
			delta: { stop_reason: stopReason, stop_sequence: null },
			type: 'message_delta',
			usage: {
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: this.#usage.cachedInputTokens,
				input_tokens: uncachedInputTokens,
				output_tokens: this.#usage.outputTokens,
			},
		})
		emit(this.#controller, 'message_stop', { type: 'message_stop' })
		this.#closed = true
		this.#controller.close()
		this.#resolve({
			content: this.#blocks,
			container: null,
			id: this.messageId,
			model: this.#model,
			role: 'assistant',
			stop_reason: stopReason,
			stop_details: null,
			stop_sequence: null,
			type: 'message',
			usage: {
				cache_creation: null,
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: this.#usage.cachedInputTokens,
				inference_geo: null,
				input_tokens: uncachedInputTokens,
				output_tokens: this.#usage.outputTokens,
				output_tokens_details: null,
				server_tool_use: null,
				service_tier: null,
			},
		})
	}

	error(message: string): boolean {
		if (this.#closed) return false
		emit(this.#controller, 'error', {
			error: { message, type: 'api_error' },
			type: 'error',
		})
		this.#closed = true
		this.#controller.close()
		this.#reject(new Error(message))
		return true
	}

	assistantValue(): { readonly content: readonly Anthropic.ContentBlock[]; readonly role: string } {
		return { content: this.#blocks, role: 'assistant' }
	}

	usage(): UsageTokens {
		return this.#usage
	}

	#stopActive(): void {
		if (this.#activeIndex === undefined) return
		if (this.#activeType === 'thinking') {
			emit(this.#controller, 'content_block_delta', {
				delta: { signature: encodeDiscardedReasoning(), type: 'signature_delta' },
				index: this.#activeIndex,
				type: 'content_block_delta',
			})
		}
		emit(this.#controller, 'content_block_stop', {
			index: this.#activeIndex,
			type: 'content_block_stop',
		})
		this.#activeIndex = undefined
		this.#activeType = undefined
		this.#text = ''
		this.#thinking = ''
	}
}

function prefixMatches(prefix: readonly string[], full: readonly string[]): boolean {
	return prefix.length <= full.length && prefix.every((value, index) => value === full[index])
}

function continuesFrom(
	prefixLength: number,
	messages: Anthropic.MessageCreateParams['messages'],
): boolean {
	const suffix = messages.slice(prefixLength)
	return (
		suffix[0]?.role === 'user' && suffix.slice(1).every((message) => message.role === 'assistant')
	)
}

function lineageContent(value: unknown): unknown {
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

function lineageMessage(message: { readonly content: unknown; readonly role: string }): unknown {
	return { content: lineageContent(message.content), role: message.role }
}

function userInput(message: Anthropic.MessageParam): Result<readonly unknown[]> {
	if (message.role !== 'user') return fail('the latest message must be from the user', 400)
	if (typeof message.content === 'string') {
		return ok([{ text: message.content, text_elements: [], type: 'text' }])
	}
	const input: unknown[] = []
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

function isHistoricalToolResultTurn(
	messages: Anthropic.MessageCreateParams['messages'],
	userIndex: number,
): boolean {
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

function turnInput(
	messages: Anthropic.MessageCreateParams['messages'],
): Result<{ readonly historyEnd: number; readonly input: readonly unknown[] }> {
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
		if (message.role !== 'assistant')
			return fail('invalid messages after the current user turn', 400)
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

function threadId(value: unknown): string | undefined {
	if (!isRecord(value) || !isRecord(value.thread) || typeof value.thread.id !== 'string') {
		return undefined
	}
	return value.thread.id
}

function turnId(value: unknown): string | undefined {
	if (!isRecord(value) || !isRecord(value.turn) || typeof value.turn.id !== 'string') {
		return undefined
	}
	return value.turn.id
}

function eventIds(
	value: unknown,
): { readonly threadId: string; readonly turnId: string } | undefined {
	if (!isRecord(value) || typeof value.threadId !== 'string') return undefined
	if (typeof value.turnId === 'string') return { threadId: value.threadId, turnId: value.turnId }
	if (isRecord(value.turn) && typeof value.turn.id === 'string') {
		return { threadId: value.threadId, turnId: value.turn.id }
	}
	return undefined
}

function turnError(value: unknown): string {
	const message = isRecord(value) && isRecord(value.error) ? value.error.message : undefined
	return typeof message === 'string'
		? redactDiagnostic(message) || 'Codex turn failed'
		: 'Codex turn failed'
}

function usageBreakdown(value: unknown): UsageTokens | undefined {
	if (!isRecord(value)) {
		return undefined
	}
	if (
		typeof value.inputTokens !== 'number' ||
		typeof value.cachedInputTokens !== 'number' ||
		typeof value.outputTokens !== 'number'
	) {
		return undefined
	}
	return {
		cachedInputTokens: value.cachedInputTokens,
		inputTokens: value.inputTokens,
		outputTokens: value.outputTokens,
	}
}

function tokenUsage(value: unknown): ThreadTokenUsage | undefined {
	if (!isRecord(value) || !isRecord(value.tokenUsage)) return undefined
	const last = usageBreakdown(value.tokenUsage.last)
	const total = usageBreakdown(value.tokenUsage.total)
	return last === undefined || total === undefined ? undefined : { last, total }
}

function subtractUsage(total: UsageTokens, baseline: UsageTokens): UsageTokens {
	return {
		cachedInputTokens: Math.max(0, total.cachedInputTokens - baseline.cachedInputTokens),
		inputTokens: Math.max(0, total.inputTokens - baseline.inputTokens),
		outputTokens: Math.max(0, total.outputTokens - baseline.outputTokens),
	}
}

export class CodexBridge {
	readonly #app: AppServerClient
	readonly #compactions = new Map<string, (result: Result<void>) => void>()
	readonly #options: CodexBridgeOptions
	readonly #registry: LineageRegistry
	readonly #sessions = new Map<string, ThreadRecord>()
	readonly #threads: ThreadRecord[] = []
	readonly #turns = new Map<string, ActiveTurn>()
	readonly #usage = new UsageAccumulator()

	constructor(app: AppServerClient, options: CodexBridgeOptions = {}) {
		this.#app = app
		this.#options = options
		this.#registry = options.registry ?? LineageRegistry.ephemeral()
		this.#threads.push(
			...this.#registry.records.map((record) => ({
				...record,
				active: undefined,
				lastUsage: undefined,
				messageHashes: [...record.messageHashes],
				subscribed: false,
				totalUsage: undefined,
				unsubscribe: undefined,
			})),
		)
		app.onNotification('item/agentMessage/delta', (params) => {
			const active = this.#active(params)
			if (active !== undefined && isRecord(params) && typeof params.delta === 'string') {
				active.segment?.text(params.delta)
			}
		})
		app.onNotification('item/completed', (params) => {
			if (!isRecord(params) || !isRecord(params.item) || params.item.type !== 'agentMessage') return
			this.#active(params)?.segment?.messageEnd()
		})
		app.onNotification('item/reasoning/summaryTextDelta', (params) => {
			const active = this.#active(params)
			if (active !== undefined && isRecord(params) && typeof params.delta === 'string') {
				active.segment?.thinking(params.delta)
			}
		})
		app.onNotification('thread/tokenUsage/updated', (params) => {
			const active = this.#active(params)
			const usage = tokenUsage(params)
			const record =
				isRecord(params) && typeof params.threadId === 'string'
					? this.#threads.find((candidate) => candidate.threadId === params.threadId)
					: undefined
			if (record !== undefined && usage !== undefined) {
				record.lastUsage = usage.last
				record.totalUsage = usage.total
			}
			if (active !== undefined && usage !== undefined) {
				active.usageBaseline ??= subtractUsage(usage.total, usage.last)
				const turnUsage = subtractUsage(usage.total, active.usageBaseline)
				active.billableUsage = turnUsage
				active.segment?.setUsage(usage.last)
				this.#options.logger?.('codex.usage', {
					cache_hit: usage.last.cachedInputTokens > 0,
					cache_read_input_tokens: usage.last.cachedInputTokens,
					input_tokens: usage.last.inputTokens,
					output_tokens: usage.last.outputTokens,
					thread_id: this.#registry.hash(active.record.threadId).slice(0, 12),
					turn_cache_read_input_tokens: turnUsage.cachedInputTokens,
					turn_input_tokens: turnUsage.inputTokens,
					turn_output_tokens: turnUsage.outputTokens,
				})
			}
		})
		app.onNotification('turn/completed', (params) => {
			this.#complete(params)
			this.#completeCompaction(params)
		})
		app.onNotification('error', (params) => {
			const active = this.#active(params)
			if (active !== undefined && isRecord(params) && params.willRetry !== true) {
				this.#fail(active, turnError(params))
			}
			this.#failCompaction(params)
		})
		app.onRequest('item/tool/call', (params) => this.#toolCall(params))
	}

	get webSearchMode(): AppServerClient['webSearchMode'] {
		return this.#app.webSearchMode
	}

	usageSnapshot(): UsageSnapshot {
		return this.#usage.snapshot()
	}

	async createMessage(
		request: Anthropic.MessageCreateParams,
		turnOptions: CodexTurnOptions = {},
	): Promise<Result<Response>> {
		for (const record of this.#threads) {
			const active = record.active
			if (active?.bridge.hasResult(request.messages) !== true) continue
			const defined = new Set(
				(request.tools ?? [])
					.filter((tool) => isRecord(tool) && typeof tool.name === 'string')
					.map((tool) => tool.name),
			)
			const discovered = active.bridge.discoveredTools(request.messages)
			active.registered = new Set([
				...active.registered,
				...[...discovered].filter((name) => defined.has(name)),
			])
			active.segment = this.#segment(active.model, active)
			const toolCallCount = active.bridge.pendingToolCount
			const resumed = active.bridge.resume(request.messages)
			if (!resumed.ok) {
				this.#logToolReject(active, undefined, resumed.error.reason ?? 'unmatched_continuation')
				return resumed
			}
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...request.messages.map((message) => this.#registry.hash(lineageMessage(message))),
			)
			active.record.lastUsedAt = Date.now()
			this.#persist(active.record)
			this.#options.logger?.('codex.tool.resume', {
				thread_id: this.#registry.hash(record.threadId).slice(0, 12),
				tool_call_count: toolCallCount,
				turn_id: this.#registry.hash(active.turnId).slice(0, 12),
			})
			return this.#response(active.segment, request.stream === true)
		}

		const cwd = this.#options.cwd ?? process.cwd()
		const refreshed = await this.#app
			.refreshConfig(cwd)
			.then(() => ok(undefined))
			.catch((error: unknown) => fail('Unable to refresh Codex config', 502, error))
		if (!refreshed.ok) return refreshed
		const translated = translateRequest(request, this.#options)
		if (!translated.ok) return translated
		const specs = dynamicToolSpecs(request.tools, {
			webSearchEnabled: isWebSearchEnabled(this.#app.webSearchMode),
		})
		if (!specs.ok) return specs
		const requestedModel =
			this.#options.modelOverride !== undefined && this.#options.modelOverride.length > 0
				? this.#options.modelOverride
				: request.model
		const modelProfile = gatewayModelForContext(requestedModel, turnOptions.contextWindow ?? 'auto')
		const responseModel = modelProfile?.id ?? withoutContextSuffix(requestedModel)
		const threadConfigFor = (profile: typeof modelProfile) => ({
			features: {
				apps: false,
				code_mode: { enabled: specs.value.length > 0 },
				multi_agent: false,
				multi_agent_v2: false,
				plugins: false,
				remote_plugin: false,
			},
			mcp_servers: this.#app.threadIsolation.mcpServers,
			...(profile === undefined
				? {}
				: {
						model_auto_compact_token_limit: profile.autoCompactTokenLimit,
						model_context_window: profile.contextWindow,
					}),
			plugins: this.#app.threadIsolation.plugins,
			project_doc_max_bytes: 0,
		})
		const threadConfig = threadConfigFor(modelProfile)
		const model = translated.value.model
		const turn = turnInput(request.messages)
		if (!turn.ok) {
			if (turn.error.reason !== undefined) {
				this.#logToolReject(undefined, undefined, turn.error.reason)
			}
			return turn
		}
		const incomingHashes = request.messages.map((message) =>
			this.#registry.hash(lineageMessage(message)),
		)
		const scope = this.#registry.hash({
			instructions: translated.value.instructions,
			model,
			responseModel,
			tools: specs.value,
			webSearchMode: this.#app.webSearchMode,
		})
		const deferred = hasDeferredTools(specs.value)
		const clientToolSearch = dynamicToolNames(specs.value).has('ToolSearch')
		const record = this.#threads
			.filter(
				(candidate) =>
					candidate.scopeHash === scope &&
					candidate.active === undefined &&
					prefixMatches(candidate.messageHashes, incomingHashes) &&
					continuesFrom(candidate.messageHashes.length, request.messages),
			)
			.toSorted((left, right) => right.messageHashes.length - left.messageHashes.length)[0]
		const previousSessionRecord =
			turnOptions.sessionId === undefined ? undefined : this.#sessions.get(turnOptions.sessionId)
		const previousUsage =
			previousSessionRecord !== undefined &&
			prefixMatches(previousSessionRecord.messageHashes, incomingHashes)
				? previousSessionRecord.lastUsage
				: undefined
		const roughHistoryTokens =
			turn.value.historyEnd === 0
				? 0
				: roughInputTokenEstimate({
						...request,
						messages: request.messages.slice(0, turn.value.historyEnd),
					}).inputTokens
		const previousContextTokens =
			previousUsage === undefined ? 0 : previousUsage.inputTokens + previousUsage.outputTokens
		const needsCompaction =
			record === undefined &&
			modelProfile?.contextWindow === standardContextWindow &&
			Math.max(roughHistoryTokens, previousContextTokens) > standardAutoCompactTokenLimit
		const stagingProfile = needsCompaction
			? gatewayModelForContext(requestedModel, 'long')
			: modelProfile
		if (needsCompaction && stagingProfile?.contextWindow !== longContextWindow) {
			return fail('Unable to prepare long-context history compaction', 502)
		}

		let current = record
		if (current === undefined) {
			const started = await this.#app
				.request('thread/start', {
					approvalPolicy: 'never',
					baseInstructions: `${translated.value.instructions}\n\n${toolInstructions({
						clientToolSearch,
						codexWebSearchDisabled: !isWebSearchEnabled(this.#app.webSearchMode),
						codexWebSearchEnabled: isWebSearchEnabled(this.#app.webSearchMode),
						deferredToolsAvailable: deferred,
					})}`,
					config: threadConfigFor(stagingProfile),
					cwd,
					dynamicTools: specs.value,
					environments: [],
					model,
					sandbox: 'read-only',
					threadSource: 'claudex',
				})
				.catch((error: unknown) => fail('Unable to start Codex thread', 502, error))
			if (isRecord(started) && started.ok === false) return started as Result<never>
			const id = threadId(started)
			if (id === undefined) return fail('Codex returned an invalid thread', 502)
			const now = Date.now()
			current = {
				active: undefined,
				createdAt: now,
				lastUsage: undefined,
				lastUsedAt: now,
				messageHashes: [],
				scopeHash: scope,
				subscribed: true,
				threadId: id,
				totalUsage: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 },
				unsubscribe: undefined,
			}
			this.#threads.push(current)
			let history: readonly unknown[] = []
			if (turn.value.historyEnd > 0) {
				const prior = translateRequest(
					{ ...request, messages: request.messages.slice(0, turn.value.historyEnd) },
					this.#options,
				)
				if (!prior.ok) {
					void this.#unsubscribe(current)
					return prior
				}
				history = prior.value.input
			}
			if (history.length > 0) {
				try {
					await this.#app.request('thread/inject_items', { items: history, threadId: id })
				} catch (error) {
					void this.#unsubscribe(current)
					return fail('Unable to seed Codex thread history', 502, error)
				}
			}
			if (needsCompaction) {
				const compacted = await this.#compact(current)
				if (!compacted.ok) {
					void this.#unsubscribe(current)
					return compacted
				}
				try {
					await this.#app.request('thread/unsubscribe', { threadId: id })
					current.subscribed = false
					await this.#app.request('thread/resume', {
						approvalPolicy: 'never',
						config: threadConfig,
						cwd,
						excludeTurns: true,
						sandbox: 'read-only',
						threadId: id,
					})
					current.subscribed = true
				} catch (error) {
					return fail('Unable to apply standard context after compaction', 502, error)
				}
			}
			this.#options.logger?.('codex.thread.start', {
				compacted_history: needsCompaction,
				disabled_mcp_count: Object.keys(this.#app.threadIsolation.mcpServers).length,
				disabled_plugin_count: Object.keys(this.#app.threadIsolation.plugins).length,
				history_item_count: history.length,
				thread_id: this.#registry.hash(id).slice(0, 12),
			})
		} else {
			await current.unsubscribe
			if (!current.subscribed) {
				try {
					await this.#app.request('thread/resume', {
						approvalPolicy: 'never',
						config: threadConfig,
						cwd,
						excludeTurns: true,
						sandbox: 'read-only',
						threadId: current.threadId,
					})
					current.subscribed = true
				} catch (error) {
					return fail('Unable to resume Codex thread', 502, error)
				}
			}
			this.#options.logger?.('codex.thread.resume', {
				thread_id: this.#registry.hash(current.threadId).slice(0, 12),
			})
		}

		const active: ActiveTurn = {
			billableUsage: undefined,
			bridge: new DynamicToolBridge(),
			model: responseModel,
			previousMessageHashes: [...current.messageHashes],
			record: current,
			registered: dynamicToolNames(specs.value),
			segment: undefined,
			turnId: '',
			usageBaseline: current.totalUsage,
		}
		active.segment = this.#segment(responseModel, active)
		current.active = active
		current.lastUsedAt = Date.now()
		current.messageHashes.splice(0, current.messageHashes.length, ...incomingHashes)
		this.#persist(current)
		try {
			const started = await this.#app.request('turn/start', {
				effort: translated.value.effort,
				input: turn.value.input,
				model,
				outputSchema: request.output_config?.format?.schema,
				serviceTier: turnOptions.fast === true ? 'priority' : null,
				summary: 'concise',
				threadId: current.threadId,
			})
			const id = turnId(started)
			if (id === undefined || (active.turnId.length > 0 && active.turnId !== id)) {
				throw new Error('invalid turn')
			}
			active.turnId = id
			this.#turns.set(`${current.threadId}:${id}`, active)
			if (turnOptions.sessionId !== undefined) {
				this.#sessions.delete(turnOptions.sessionId)
				this.#sessions.set(turnOptions.sessionId, current)
				while (this.#sessions.size > MAX_SESSION_BINDINGS) {
					const oldest = this.#sessions.keys().next().value
					if (typeof oldest !== 'string') break
					this.#sessions.delete(oldest)
				}
			}
			return this.#response(active.segment, request.stream === true)
		} catch (error) {
			current.active = undefined
			active.bridge.expire()
			if (active.turnId.length > 0) this.#turns.delete(`${current.threadId}:${active.turnId}`)
			current.messageHashes.splice(0, current.messageHashes.length, ...active.previousMessageHashes)
			active.segment.error('Unable to start Codex turn')
			void this.#unsubscribe(current)
			return fail('Unable to start Codex turn', 502, error)
		}
	}

	async #compact(record: ThreadRecord): Promise<Result<void>> {
		if (record.active !== undefined || this.#compactions.has(record.threadId)) {
			return fail('Unable to compact an active Codex thread', 409)
		}
		let timeout: ReturnType<typeof setTimeout> | undefined
		let resolve!: (result: Result<void>) => void
		const completed = new Promise<Result<void>>((complete) => {
			resolve = complete
			timeout = setTimeout(
				() => complete(fail('Codex history compaction timed out', 504)),
				2 * 60 * 1_000,
			)
		})
		this.#compactions.set(record.threadId, resolve)
		try {
			await this.#app.request('thread/compact/start', { threadId: record.threadId })
			const result = await completed
			if (result.ok) {
				this.#options.logger?.('codex.thread.compact', {
					thread_id: this.#registry.hash(record.threadId).slice(0, 12),
				})
			}
			return result
		} catch (error) {
			return fail('Unable to compact Codex thread history', 502, error)
		} finally {
			if (timeout !== undefined) clearTimeout(timeout)
			if (this.#compactions.get(record.threadId) === resolve) {
				this.#compactions.delete(record.threadId)
			}
		}
	}

	#completeCompaction(params: unknown): void {
		if (!isRecord(params) || typeof params.threadId !== 'string') return
		const complete = this.#compactions.get(params.threadId)
		if (complete === undefined) return
		const turn = isRecord(params.turn) ? params.turn : undefined
		complete(
			turn?.status === 'completed' ? ok(undefined) : fail('Codex history compaction failed', 502),
		)
	}

	#failCompaction(params: unknown): void {
		if (!isRecord(params) || typeof params.threadId !== 'string' || params.willRetry === true) {
			return
		}
		this.#compactions.get(params.threadId)?.(
			fail(`Codex history compaction failed: ${turnError(params)}`, 502),
		)
	}

	#segment(model: string, active: ActiveTurn): Segment {
		return new Segment(model, () => {
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...active.previousMessageHashes,
			)
			active.record.lastUsedAt = Date.now()
			this.#persist(active.record)
			if (active.turnId.length > 0) {
				void this.#app
					.request('turn/interrupt', {
						threadId: active.record.threadId,
						turnId: active.turnId,
					})
					.catch(() => undefined)
			}
		})
	}

	async #response(segment: Segment, stream: boolean): Promise<Result<Response>> {
		if (stream) return ok(segment.response)
		try {
			return ok(Response.json(await segment.completed))
		} catch (error) {
			return fail(error instanceof Error ? error.message : 'Codex turn failed', 502, error)
		}
	}

	#fail(active: ActiveTurn, message: string): void {
		if (active.segment?.error(message) !== true) return
		const threadHash = this.#registry.hash(active.record.threadId).slice(0, 12)
		this.#options.logger?.('codex.turn.error', { message, thread_id: threadHash }, 'error')
	}

	#active(params: unknown, adopt = false): ActiveTurn | undefined {
		const ids = eventIds(params)
		if (ids === undefined) return undefined
		const key = `${ids.threadId}:${ids.turnId}`
		const mapped = this.#turns.get(key)
		if (mapped !== undefined) return mapped
		if (!adopt) return undefined
		const active = this.#threads.find((record) => record.threadId === ids.threadId)?.active
		if (active === undefined || active.turnId.length > 0) return undefined
		active.turnId = ids.turnId
		this.#turns.set(key, active)
		return active
	}

	#complete(params: unknown): void {
		const active = this.#active(params)
		if (active === undefined) return
		const pendingToolCount = active.bridge.pendingToolCount
		const premature = pendingToolCount > 0
		if (premature) {
			active.bridge.expire()
			this.#options.logger?.(
				'codex.turn.premature',
				{
					pending_tool_count: pendingToolCount,
					reason: 'premature_completion',
					thread_id: this.#registry.hash(active.record.threadId).slice(0, 12),
					turn_id: this.#registry.hash(active.turnId).slice(0, 12),
				},
				'error',
			)
		}
		const turn = isRecord(params) && isRecord(params.turn) ? params.turn : undefined
		if (!premature && turn !== undefined && turn.status === 'completed') {
			active.segment?.finish('end_turn')
			if (active.segment !== undefined) {
				active.record.messageHashes.push(
					this.#registry.hash(lineageMessage(active.segment.assistantValue())),
				)
				const contextUsage = active.segment.usage()
				const billableUsage = active.billableUsage ?? contextUsage
				const cost = this.#usage.record(active.model, billableUsage)
				const session = this.#usage.snapshot()
				this.#options.logger?.('codex.turn.complete', {
					billable_cache_read_input_tokens: billableUsage.cachedInputTokens,
					billable_input_tokens: billableUsage.inputTokens,
					billable_output_tokens: billableUsage.outputTokens,
					cache_hit: contextUsage.cachedInputTokens > 0,
					cache_read_input_tokens: contextUsage.cachedInputTokens,
					estimated_cost_usd: cost?.estimated_cost_usd ?? null,
					input_tokens: contextUsage.inputTokens,
					long_context_pricing: cost?.long_context_pricing ?? false,
					model: active.model,
					output_tokens: contextUsage.outputTokens,
					session_estimated_cost_usd: session.estimated_cost_usd,
					thread_id: this.#registry.hash(active.record.threadId).slice(0, 12),
					total_tokens: contextUsage.inputTokens + contextUsage.outputTokens,
				})
			}
		} else {
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...active.previousMessageHashes,
			)
			if (!premature) this.#fail(active, turnError(turn))
		}
		active.record.active = undefined
		active.record.lastUsedAt = Date.now()
		this.#persist(active.record)
		this.#turns.delete(`${active.record.threadId}:${active.turnId}`)
		void this.#unsubscribe(active.record)
	}

	async #toolCall(params: unknown): Promise<unknown> {
		if (
			!isRecord(params) ||
			typeof params.threadId !== 'string' ||
			typeof params.turnId !== 'string' ||
			typeof params.callId !== 'string' ||
			typeof params.tool !== 'string'
		) {
			this.#rejectTool(undefined, params, 'invalid_params')
		}
		const active = this.#active(params, true)
		if (active === undefined || active.segment === undefined) {
			this.#rejectTool(active, params, 'unknown_turn')
		}
		const suspended = active.bridge.suspend(params as unknown as DynamicToolCall, active.registered)
		if (!suspended.ok) {
			this.#rejectTool(active, params, suspended.error.reason ?? 'invalid_dispatch')
		}
		active.segment.tools(suspended.value.toolUses)
		active.record.messageHashes.push(
			this.#registry.hash(lineageMessage(active.segment.assistantValue())),
		)
		this.#options.logger?.('codex.tool.suspend', {
			call_id: this.#registry.hash(params.callId).slice(0, 12),
			parallel: suspended.value.toolUses.length > 1,
			thread_id: this.#registry.hash(active.record.threadId).slice(0, 12),
			tool_call_count: suspended.value.toolUses.length,
			turn_id: this.#registry.hash(active.turnId).slice(0, 12),
		})
		const timeout = setTimeout(
			() => {
				active.bridge.expire()
				void this.#app
					.request('turn/interrupt', {
						threadId: active.record.threadId,
						turnId: active.turnId,
					})
					.catch(() => undefined)
				this.#options.logger?.(
					'codex.tool.timeout',
					{
						call_id: this.#registry.hash(params.callId).slice(0, 12),
						reason: 'timeout',
						thread_id: this.#registry.hash(active.record.threadId).slice(0, 12),
						turn_id: this.#registry.hash(active.turnId).slice(0, 12),
					},
					'error',
				)
			},
			this.#options.toolTimeoutMs ?? 2 * 60 * 60 * 1_000,
		)
		return suspended.value.output.finally(() => clearTimeout(timeout))
	}

	#logToolReject(active: ActiveTurn | undefined, params: unknown, reason: string): void {
		const callId = isRecord(params) && typeof params.callId === 'string' ? params.callId : undefined
		const ids = eventIds(params)
		const thread = active?.record.threadId ?? ids?.threadId
		const turn = active?.turnId || ids?.turnId
		this.#options.logger?.(
			'codex.tool.reject',
			{
				call_id: callId === undefined ? 'unknown' : this.#registry.hash(callId).slice(0, 12),
				reason,
				thread_id: thread === undefined ? 'unknown' : this.#registry.hash(thread).slice(0, 12),
				turn_id: turn === undefined ? 'unknown' : this.#registry.hash(turn).slice(0, 12),
			},
			'error',
		)
	}

	#rejectTool(active: ActiveTurn | undefined, params: unknown, reason: string): never {
		this.#logToolReject(active, params, reason)
		throw new Error(reason)
	}

	#persist(record: ThreadRecord): void {
		this.#registry.touch({
			createdAt: record.createdAt,
			lastUsedAt: record.lastUsedAt,
			messageHashes: record.messageHashes,
			scopeHash: record.scopeHash,
			threadId: record.threadId,
		})
		void this.#registry.save().then((saved) => {
			if (!saved.ok) {
				this.#options.logger?.('codex.registry.error', { persisted: false }, 'error')
			}
		})
	}

	#unsubscribe(record: ThreadRecord): Promise<void> {
		if (!record.subscribed) return record.unsubscribe ?? Promise.resolve()
		record.subscribed = false
		const pending = this.#app
			.request('thread/unsubscribe', { threadId: record.threadId })
			.then(() => {
				this.#options.logger?.('codex.thread.unsubscribe', {
					thread_id: this.#registry.hash(record.threadId).slice(0, 12),
				})
			})
			.catch(() => {
				this.#options.logger?.(
					'codex.thread.unsubscribe_error',
					{
						thread_id: this.#registry.hash(record.threadId).slice(0, 12),
					},
					'warning',
				)
			})
		record.unsubscribe = pending
		void pending.finally(() => {
			if (record.unsubscribe === pending) record.unsubscribe = undefined
		})
		return pending
	}
}
