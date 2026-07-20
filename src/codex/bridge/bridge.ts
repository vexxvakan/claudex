import type Anthropic from '@anthropic-ai/sdk'

import type { DynamicToolCallResponse } from '../../../generated/app-server/v2/DynamicToolCallResponse.ts'
import type { JsonValue } from '../../../generated/app-server/serde_json/JsonValue.ts'
import {
	type AppServerClient,
	decodeObjectResponse,
	decodeThreadId,
	decodeTurnId,
} from '../app-server/client.ts'
import { isWebSearchEnabled } from '../app-server/config.ts'
import { applicationContext, prepareClaudeCodeEnvelope } from './claude-code.ts'
import { eventIds, subtractUsage, tokenUsage, turnError } from './events.ts'
import {
	continuesFrom,
	lineageMessage,
	prefixMatches,
	seededHistoryItems,
	turnInput,
} from './history.ts'
import { createMessageStream, type MessageStream } from './message-stream.ts'
import {
	DynamicToolBridge,
	type DynamicToolCall,
	dynamicToolNames,
	dynamicToolSpecs,
	hasDeferredTools,
	toolInstructions,
} from '../../dynamic-tools.ts'
import { LineageRegistry } from '../../lineage.ts'
import {
	type ContextWindowMode,
	gatewayModelForContext,
	longContextWindow,
	standardAutoCompactTokenLimit,
	standardContextWindow,
	withoutContextSuffix,
} from '../../model-catalog.ts'
import type { RuntimeLogger } from '../../runtime/log.ts'
import { toJsonObject, toJsonValue } from '../../shared/json.ts'
import { type Result, fail, ok } from '../../shared/result.ts'
import { isRecord } from '../../shared/value.ts'
import { roughInputTokenEstimate } from '../../token-count.ts'
import { translateRequest, type TranslationOptions } from '../../translate.ts'
import { UsageAccumulator, type UsageSnapshot, type UsageTokens } from '../../usage.ts'

const MAX_SESSION_BINDINGS = 256

interface ThreadRecord {
	active: ActiveTurn | undefined
	readonly createdAt: number
	readonly ephemeral: boolean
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
	stream: MessageStream | undefined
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

export interface CodexBridge {
	readonly createMessage: (
		request: Anthropic.MessageCreateParams,
		turnOptions?: CodexTurnOptions,
	) => Promise<Result<Response>>
	readonly getWebSearchMode: () => ReturnType<AppServerClient['getConfig']>['webSearchMode']
	readonly usageSnapshot: () => UsageSnapshot
}

const messageResponse = async (
	stream: MessageStream,
	streaming: boolean,
): Promise<Result<Response>> => {
	if (streaming) return ok(stream.response)
	try {
		return ok(Response.json(await stream.completed))
	} catch (error) {
		return fail(error instanceof Error ? error.message : 'Codex turn failed', 502, error)
	}
}

export const createCodexBridge = (
	app: AppServerClient,
	options: CodexBridgeOptions = {},
): CodexBridge => {
	const compactions = new Map<string, (result: Result<void>) => void>()
	const registry = options.registry ?? LineageRegistry.ephemeral()
	const sessions = new Map<string, ThreadRecord>()
	const threads: ThreadRecord[] = []
	const turns = new Map<string, ActiveTurn>()
	const usage = new UsageAccumulator()

	threads.push(
		...registry.records.map((record) => ({
			...record,
			active: undefined,
			ephemeral: false,
			lastUsage: undefined,
			messageHashes: [...record.messageHashes],
			subscribed: false,
			totalUsage: undefined,
			unsubscribe: undefined,
		})),
	)

	const getWebSearchMode = (): ReturnType<AppServerClient['getConfig']>['webSearchMode'] =>
		app.getConfig().webSearchMode

	const usageSnapshot = (): UsageSnapshot => usage.snapshot()

	const createMessage = async (
		request: Anthropic.MessageCreateParams,
		turnOptions: CodexTurnOptions = {},
	): Promise<Result<Response>> => {
		for (const record of threads) {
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
			active.stream = createStream(active.model, active)
			const toolCallCount = active.bridge.pendingToolCount
			const resumed = active.bridge.resume(request.messages)
			if (!resumed.ok) {
				logToolReject(active, undefined, resumed.error.reason ?? 'unmatched_continuation')
				return resumed
			}
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...request.messages.map((message) => registry.hash(lineageMessage(message))),
			)
			active.record.lastUsedAt = Date.now()
			persist(active.record)
			options.logger?.('codex.tool.resume', {
				thread_id: registry.hash(record.threadId).slice(0, 12),
				tool_call_count: toolCallCount,
				turn_id: registry.hash(active.turnId).slice(0, 12),
			})
			return messageResponse(active.stream, request.stream === true)
		}

		const cwd = options.cwd ?? process.cwd()
		const refreshed = await app
			.refreshConfig(cwd)
			.then(() => ok(undefined))
			.catch((error: unknown) => fail('Unable to refresh Codex config', 502, error))
		if (!refreshed.ok) return refreshed
		const envelope = prepareClaudeCodeEnvelope(request, turnOptions.sessionId)
		const preparedRequest = { ...request, messages: envelope.messages }
		const translated = translateRequest(preparedRequest, options)
		if (!translated.ok) return translated
		const specs = dynamicToolSpecs(request.tools, {
			webSearchEnabled: isWebSearchEnabled(app.getConfig().webSearchMode),
		})
		if (!specs.ok) return specs
		const requestedModel =
			options.modelOverride !== undefined && options.modelOverride.length > 0
				? options.modelOverride
				: request.model
		const modelProfile = gatewayModelForContext(requestedModel, turnOptions.contextWindow ?? 'auto')
		const responseModel = modelProfile?.id ?? withoutContextSuffix(requestedModel)
		const threadConfigFor = (profile: typeof modelProfile) =>
			toJsonObject({
				features: {
					apps: false,
					code_mode: { enabled: specs.value.length > 0 },
					multi_agent: false,
					multi_agent_v2: false,
					plugins: false,
					remote_plugin: false,
				},
				mcp_servers: app.getConfig().threadIsolation.mcpServers,
				...(profile === undefined
					? {}
					: {
							model_auto_compact_token_limit: profile.autoCompactTokenLimit,
							model_context_window: profile.contextWindow,
						}),
				plugins: app.getConfig().threadIsolation.plugins,
				project_doc_max_bytes: 0,
			})
		const threadConfig = threadConfigFor(modelProfile)
		const model = translated.value.model
		const turn = turnInput(preparedRequest.messages)
		if (!turn.ok) {
			if (turn.error.reason !== undefined) {
				logToolReject(undefined, undefined, turn.error.reason)
			}
			return turn
		}
		const incomingHashes = request.messages.map((message) => registry.hash(lineageMessage(message)))
		const historicalReminders = envelope.reminders.filter(
			(reminder) => reminder.messageIndex < turn.value.historyEnd,
		)
		const currentReminders = envelope.reminders.filter(
			(reminder) => reminder.messageIndex === turn.value.historyEnd,
		)
		const deferred = hasDeferredTools(specs.value)
		const clientToolSearch = dynamicToolNames(specs.value).has('ToolSearch')
		const baseInstructions = `${translated.value.instructions}\n\n${toolInstructions({
			clientToolSearch,
			codexWebSearchDisabled: !isWebSearchEnabled(app.getConfig().webSearchMode),
			codexWebSearchEnabled: isWebSearchEnabled(app.getConfig().webSearchMode),
			deferredToolsAvailable: deferred,
		})}`
		const scope = registry.hash({
			instructions: baseInstructions,
			model,
			responseModel,
			tools: specs.value,
			webSearchMode: app.getConfig().webSearchMode,
		})
		const record = envelope.ephemeral
			? undefined
			: threads
					.filter(
						(candidate) =>
							!candidate.ephemeral &&
							candidate.scopeHash === scope &&
							candidate.active === undefined &&
							prefixMatches(candidate.messageHashes, incomingHashes) &&
							continuesFrom(candidate.messageHashes.length, request.messages),
					)
					.toSorted((left, right) => right.messageHashes.length - left.messageHashes.length)[0]
		const previousSessionRecord =
			envelope.ephemeral || turnOptions.sessionId === undefined
				? undefined
				: sessions.get(turnOptions.sessionId)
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
			const started = await app
				.request(
					{
						method: 'thread/start',
						params: {
							approvalPolicy: 'never',
							baseInstructions,
							config: threadConfigFor(stagingProfile),
							cwd,
							dynamicTools: specs.value,
							environments: [],
							...(envelope.ephemeral ? { ephemeral: true } : {}),
							model,
							sandbox: 'read-only',
							threadSource: 'claudex',
						},
					},
					decodeThreadId,
				)
				.catch((error: unknown) => fail('Unable to start Codex thread', 502, error))
			if (isRecord(started) && started.ok === false) return started as Result<never>
			const id = started as string
			const now = Date.now()
			current = {
				active: undefined,
				createdAt: now,
				ephemeral: envelope.ephemeral,
				lastUsage: undefined,
				lastUsedAt: now,
				messageHashes: [],
				scopeHash: scope,
				subscribed: true,
				threadId: id,
				totalUsage: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 },
				unsubscribe: undefined,
			}
			threads.push(current)
			let history: JsonValue[] = []
			if (turn.value.historyEnd > 0) {
				const seeded = seededHistoryItems(
					preparedRequest.messages.slice(0, turn.value.historyEnd),
					historicalReminders,
				)
				if (!seeded.ok) {
					void unsubscribe(current)
					return seeded
				}
				history = seeded.value
			}
			if (history.length > 0) {
				try {
					await app.request(
						{ method: 'thread/inject_items', params: { items: history, threadId: id } },
						decodeObjectResponse,
					)
				} catch (error) {
					void unsubscribe(current)
					return fail('Unable to seed Codex thread history', 502, error)
				}
			}
			if (needsCompaction) {
				const compacted = await compact(current)
				if (!compacted.ok) {
					void unsubscribe(current)
					return compacted
				}
				try {
					await app.request(
						{ method: 'thread/unsubscribe', params: { threadId: id } },
						decodeObjectResponse,
					)
					current.subscribed = false
					await app.request(
						{
							method: 'thread/resume',
							params: {
								approvalPolicy: 'never',
								config: threadConfig,
								cwd,
								excludeTurns: true,
								sandbox: 'read-only',
								threadId: id,
							},
						},
						decodeObjectResponse,
					)
					current.subscribed = true
				} catch (error) {
					return fail('Unable to apply standard context after compaction', 502, error)
				}
			}
			options.logger?.('codex.thread.start', {
				compacted_history: needsCompaction,
				disabled_mcp_count: Object.keys(app.getConfig().threadIsolation.mcpServers).length,
				disabled_plugin_count: Object.keys(app.getConfig().threadIsolation.plugins).length,
				history_item_count: history.length,
				thread_id: registry.hash(id).slice(0, 12),
			})
		} else {
			await current.unsubscribe
			if (!current.subscribed) {
				try {
					await app.request(
						{
							method: 'thread/resume',
							params: {
								approvalPolicy: 'never',
								config: threadConfig,
								cwd,
								excludeTurns: true,
								sandbox: 'read-only',
								threadId: current.threadId,
							},
						},
						decodeObjectResponse,
					)
					current.subscribed = true
				} catch (error) {
					return fail('Unable to resume Codex thread', 502, error)
				}
			}
			options.logger?.('codex.thread.resume', {
				thread_id: registry.hash(current.threadId).slice(0, 12),
			})
		}

		const active: ActiveTurn = {
			billableUsage: undefined,
			bridge: new DynamicToolBridge(),
			model: responseModel,
			previousMessageHashes: [...current.messageHashes],
			record: current,
			registered: dynamicToolNames(specs.value),
			stream: undefined,
			turnId: '',
			usageBaseline: current.totalUsage,
		}
		active.stream = createStream(responseModel, active)
		current.active = active
		current.lastUsedAt = Date.now()
		current.messageHashes.splice(0, current.messageHashes.length, ...incomingHashes)
		persist(current)
		const additionalContext = applicationContext(currentReminders)
		const currentInput =
			currentReminders.length === 0
				? turn.value.input
				: turn.value.input.filter((item) => item.type !== 'text' || item.text.length > 0)
		try {
			const id = await app.request(
				{
					method: 'turn/start',
					params: {
						...(currentReminders.length === 0 ? {} : { additionalContext }),
						effort: translated.value.effort,
						input: currentInput,
						model,
						...(request.output_config?.format?.schema === undefined
							? {}
							: { outputSchema: toJsonValue(request.output_config.format.schema) }),
						serviceTier: turnOptions.fast === true ? 'priority' : null,
						summary: 'concise',
						threadId: current.threadId,
					},
				},
				decodeTurnId,
			)
			if (active.turnId.length > 0 && active.turnId !== id) {
				throw new Error('invalid turn')
			}
			active.turnId = id
			turns.set(`${current.threadId}:${id}`, active)
			if (!current.ephemeral && turnOptions.sessionId !== undefined) {
				sessions.delete(turnOptions.sessionId)
				sessions.set(turnOptions.sessionId, current)
				while (sessions.size > MAX_SESSION_BINDINGS) {
					const oldest = sessions.keys().next().value
					if (typeof oldest !== 'string') break
					sessions.delete(oldest)
				}
			}
			return messageResponse(active.stream, request.stream === true)
		} catch (error) {
			current.active = undefined
			active.bridge.expire()
			if (active.turnId.length > 0) turns.delete(`${current.threadId}:${active.turnId}`)
			current.messageHashes.splice(0, current.messageHashes.length, ...active.previousMessageHashes)
			active.stream.error('Unable to start Codex turn')
			retireEphemeral(current)
			void unsubscribe(current)
			return fail('Unable to start Codex turn', 502, error)
		}
	}

	const compact = async (record: ThreadRecord): Promise<Result<void>> => {
		if (record.active !== undefined || compactions.has(record.threadId)) {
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
		compactions.set(record.threadId, resolve)
		try {
			await app.request(
				{ method: 'thread/compact/start', params: { threadId: record.threadId } },
				decodeObjectResponse,
			)
			const result = await completed
			if (result.ok) {
				options.logger?.('codex.thread.compact', {
					thread_id: registry.hash(record.threadId).slice(0, 12),
				})
			}
			return result
		} catch (error) {
			return fail('Unable to compact Codex thread history', 502, error)
		} finally {
			if (timeout !== undefined) clearTimeout(timeout)
			if (compactions.get(record.threadId) === resolve) {
				compactions.delete(record.threadId)
			}
		}
	}

	const completeCompaction = (params: unknown): void => {
		if (!isRecord(params) || typeof params.threadId !== 'string') return
		const complete = compactions.get(params.threadId)
		if (complete === undefined) return
		const turn = isRecord(params.turn) ? params.turn : undefined
		complete(
			turn?.status === 'completed' ? ok(undefined) : fail('Codex history compaction failed', 502),
		)
	}

	const failCompaction = (params: unknown): void => {
		if (!isRecord(params) || typeof params.threadId !== 'string' || params.willRetry === true) {
			return
		}
		compactions.get(params.threadId)?.(
			fail(`Codex history compaction failed: ${turnError(params)}`, 502),
		)
	}

	const createStream = (model: string, active: ActiveTurn): MessageStream => {
		return createMessageStream(model, () => {
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...active.previousMessageHashes,
			)
			active.record.lastUsedAt = Date.now()
			persist(active.record)
			if (active.turnId.length > 0) {
				void app
					.request(
						{
							method: 'turn/interrupt',
							params: {
								threadId: active.record.threadId,
								turnId: active.turnId,
							},
						},
						decodeObjectResponse,
					)
					.catch(() => undefined)
			}
			retireEphemeralTurn(active)
		})
	}

	const failTurn = (active: ActiveTurn, message: string): void => {
		if (active.stream?.error(message) !== true) return
		const threadHash = registry.hash(active.record.threadId).slice(0, 12)
		options.logger?.('codex.turn.error', { message, thread_id: threadHash }, 'error')
	}

	const activeTurn = (params: unknown, adopt = false): ActiveTurn | undefined => {
		const ids = eventIds(params)
		if (ids === undefined) return undefined
		const key = `${ids.threadId}:${ids.turnId}`
		const mapped = turns.get(key)
		if (mapped !== undefined) return mapped
		if (!adopt) return undefined
		const active = threads.find((record) => record.threadId === ids.threadId)?.active
		if (active === undefined || active.turnId.length > 0) return undefined
		active.turnId = ids.turnId
		turns.set(key, active)
		return active
	}

	const completeTurn = (params: unknown): void => {
		const active = activeTurn(params)
		if (active === undefined) return
		const pendingToolCount = active.bridge.pendingToolCount
		const premature = pendingToolCount > 0
		if (premature) {
			active.bridge.expire()
			options.logger?.(
				'codex.turn.premature',
				{
					pending_tool_count: pendingToolCount,
					reason: 'premature_completion',
					thread_id: registry.hash(active.record.threadId).slice(0, 12),
					turn_id: registry.hash(active.turnId).slice(0, 12),
				},
				'error',
			)
		}
		const turn = isRecord(params) && isRecord(params.turn) ? params.turn : undefined
		if (!premature && turn !== undefined && turn.status === 'completed') {
			active.stream?.finish('end_turn')
			if (active.stream !== undefined) {
				active.record.messageHashes.push(
					registry.hash(lineageMessage(active.stream.assistantValue())),
				)
				const contextUsage = active.stream.usage()
				const billableUsage = active.billableUsage ?? contextUsage
				const cost = usage.record(active.model, billableUsage)
				const session = usage.snapshot()
				options.logger?.('codex.turn.complete', {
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
					thread_id: registry.hash(active.record.threadId).slice(0, 12),
					total_tokens: contextUsage.inputTokens + contextUsage.outputTokens,
				})
			}
		} else {
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...active.previousMessageHashes,
			)
			if (!premature) failTurn(active, turnError(turn))
		}
		active.record.active = undefined
		active.record.lastUsedAt = Date.now()
		persist(active.record)
		turns.delete(`${active.record.threadId}:${active.turnId}`)
		retireEphemeral(active.record)
		void unsubscribe(active.record)
	}

	const toolCall = async (params: unknown): Promise<DynamicToolCallResponse> => {
		if (
			!isRecord(params) ||
			typeof params.threadId !== 'string' ||
			typeof params.turnId !== 'string' ||
			typeof params.callId !== 'string' ||
			typeof params.tool !== 'string'
		) {
			return rejectTool(
				undefined,
				params,
				'invalid_params',
				'Codex returned invalid client tool call parameters. Check the tool schema and retry.',
			)
		}
		const active = activeTurn(params, true)
		if (active === undefined || active.stream === undefined) {
			return rejectTool(
				active,
				params,
				'unknown_turn',
				'The client tool call belongs to an unknown or inactive Codex turn. Retry from the current turn.',
			)
		}
		const suspended = active.bridge.suspend(params as unknown as DynamicToolCall, active.registered)
		if (!suspended.ok) {
			return rejectTool(
				active,
				params,
				suspended.error.reason ?? 'invalid_dispatch',
				suspended.error.message,
			)
		}
		active.stream.tools(suspended.value.toolUses)
		active.record.messageHashes.push(registry.hash(lineageMessage(active.stream.assistantValue())))
		options.logger?.('codex.tool.suspend', {
			call_id: registry.hash(params.callId).slice(0, 12),
			parallel: suspended.value.toolUses.length > 1,
			thread_id: registry.hash(active.record.threadId).slice(0, 12),
			tool_call_count: suspended.value.toolUses.length,
			turn_id: registry.hash(active.turnId).slice(0, 12),
		})
		const timeout = setTimeout(
			() => {
				active.bridge.expire()
				void app
					.request(
						{
							method: 'turn/interrupt',
							params: {
								threadId: active.record.threadId,
								turnId: active.turnId,
							},
						},
						decodeObjectResponse,
					)
					.catch(() => undefined)
				options.logger?.(
					'codex.tool.timeout',
					{
						call_id: registry.hash(params.callId).slice(0, 12),
						reason: 'timeout',
						thread_id: registry.hash(active.record.threadId).slice(0, 12),
						turn_id: registry.hash(active.turnId).slice(0, 12),
					},
					'error',
				)
			},
			options.toolTimeoutMs ?? 2 * 60 * 60 * 1_000,
		)
		return suspended.value.output.finally(() => clearTimeout(timeout))
	}

	const logToolReject = (active: ActiveTurn | undefined, params: unknown, reason: string): void => {
		const callId = isRecord(params) && typeof params.callId === 'string' ? params.callId : undefined
		const ids = eventIds(params)
		const thread = active?.record.threadId ?? ids?.threadId
		const turn = active?.turnId || ids?.turnId
		options.logger?.(
			'codex.tool.reject',
			{
				call_id: callId === undefined ? 'unknown' : registry.hash(callId).slice(0, 12),
				reason,
				thread_id: thread === undefined ? 'unknown' : registry.hash(thread).slice(0, 12),
				turn_id: turn === undefined ? 'unknown' : registry.hash(turn).slice(0, 12),
			},
			'error',
		)
	}

	const rejectTool = (
		active: ActiveTurn | undefined,
		params: unknown,
		reason: string,
		message: string,
	): DynamicToolCallResponse => {
		logToolReject(active, params, reason)
		return {
			contentItems: [{ text: message, type: 'inputText' }],
			success: false,
		}
	}

	const persist = (record: ThreadRecord): void => {
		if (record.ephemeral) return
		registry.touch({
			createdAt: record.createdAt,
			lastUsedAt: record.lastUsedAt,
			messageHashes: record.messageHashes,
			scopeHash: record.scopeHash,
			threadId: record.threadId,
		})
		void registry.save().then((saved) => {
			if (!saved.ok) {
				options.logger?.('codex.registry.error', { persisted: false }, 'error')
			}
		})
	}

	const retireEphemeral = (record: ThreadRecord): void => {
		if (!record.ephemeral) return
		const index = threads.indexOf(record)
		if (index >= 0) threads.splice(index, 1)
		for (const [sessionId, bound] of sessions) {
			if (bound === record) sessions.delete(sessionId)
		}
	}

	const retireEphemeralTurn = (active: ActiveTurn): void => {
		if (!active.record.ephemeral) return
		active.record.active = undefined
		if (active.turnId.length > 0) {
			turns.delete(`${active.record.threadId}:${active.turnId}`)
		}
		retireEphemeral(active.record)
		void unsubscribe(active.record)
	}

	const unsubscribe = (record: ThreadRecord): Promise<void> => {
		if (!record.subscribed) return record.unsubscribe ?? Promise.resolve()
		record.subscribed = false
		const pending = app
			.request(
				{ method: 'thread/unsubscribe', params: { threadId: record.threadId } },
				decodeObjectResponse,
			)
			.then(() => {
				options.logger?.('codex.thread.unsubscribe', {
					thread_id: registry.hash(record.threadId).slice(0, 12),
				})
			})
			.catch(() => {
				options.logger?.(
					'codex.thread.unsubscribe_error',
					{
						thread_id: registry.hash(record.threadId).slice(0, 12),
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

	app.onNotification('item/agentMessage/delta', ({ params }) => {
		const active = activeTurn(params)
		if (active !== undefined && isRecord(params) && typeof params.delta === 'string') {
			active.stream?.text(params.delta)
		}
	})
	app.onNotification('item/completed', ({ params }) => {
		if (!isRecord(params) || !isRecord(params.item) || params.item.type !== 'agentMessage') return
		activeTurn(params)?.stream?.messageEnd()
	})
	app.onNotification('item/reasoning/summaryTextDelta', ({ params }) => {
		const active = activeTurn(params)
		if (active !== undefined && isRecord(params) && typeof params.delta === 'string') {
			active.stream?.thinking(params.delta)
		}
	})
	app.onNotification('thread/tokenUsage/updated', ({ params }) => {
		const active = activeTurn(params)
		const updatedUsage = tokenUsage(params)
		const record =
			isRecord(params) && typeof params.threadId === 'string'
				? threads.find((candidate) => candidate.threadId === params.threadId)
				: undefined
		if (record !== undefined && updatedUsage !== undefined) {
			record.lastUsage = updatedUsage.last
			record.totalUsage = updatedUsage.total
		}
		if (active !== undefined && updatedUsage !== undefined) {
			active.usageBaseline ??= subtractUsage(updatedUsage.total, updatedUsage.last)
			const turnUsage = subtractUsage(updatedUsage.total, active.usageBaseline)
			active.billableUsage = turnUsage
			active.stream?.setUsage(updatedUsage.last)
			options.logger?.('codex.usage', {
				cache_hit: updatedUsage.last.cachedInputTokens > 0,
				cache_read_input_tokens: updatedUsage.last.cachedInputTokens,
				input_tokens: updatedUsage.last.inputTokens,
				output_tokens: updatedUsage.last.outputTokens,
				thread_id: registry.hash(active.record.threadId).slice(0, 12),
				turn_cache_read_input_tokens: turnUsage.cachedInputTokens,
				turn_input_tokens: turnUsage.inputTokens,
				turn_output_tokens: turnUsage.outputTokens,
			})
		}
	})
	app.onNotification('turn/completed', ({ params }) => {
		completeTurn(params)
		completeCompaction(params)
	})
	app.onNotification('error', ({ params }) => {
		const active = activeTurn(params)
		if (active !== undefined && isRecord(params) && params.willRetry !== true) {
			failTurn(active, turnError(params))
			retireEphemeralTurn(active)
		}
		failCompaction(params)
	})
	app.onRequest('item/tool/call', ({ params }) => toolCall(params))

	return { createMessage, getWebSearchMode, usageSnapshot }
}
