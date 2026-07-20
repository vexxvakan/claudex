import type Anthropic from '@anthropic-ai/sdk'

import type { DynamicToolCallResponse } from '../../../generated/app-server/v2/DynamicToolCallResponse.ts'
import type { JsonValue } from '../../../generated/app-server/serde_json/JsonValue.ts'
import type { TurnStartParams } from '../../../generated/app-server/v2/TurnStartParams.ts'
import { type AppServerClient, decodeObjectResponse, decodeTurnId } from '../app-server/client.ts'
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
const NATIVE_COMPACTION_TIMEOUT_MS = 10 * 60 * 1_000
const GENERIC_COMPACT_SUMMARY =
	'<summary>Codex app-server compaction completed. Continue on the existing bound Codex thread, which retains the compacted conversation context.</summary>'

interface ThreadInfo {
	readonly id: string
	readonly path: string | undefined
}

const decodeThreadInfo = (value: unknown): ThreadInfo => {
	if (!isRecord(value) || !isRecord(value.thread) || typeof value.thread.id !== 'string') {
		throw new Error('Invalid Codex thread response')
	}
	return {
		id: value.thread.id,
		path: typeof value.thread.path === 'string' ? value.thread.path : undefined,
	}
}

const encryptedCompactionFromRollout = async (
	path: string,
	offset: number,
): Promise<string | undefined> => {
	const file = Bun.file(path)
	if (!(await file.exists()) || file.size <= offset) return undefined
	const appended = await file.slice(offset).text()
	for (const line of appended.split('\n')) {
		if (line.length === 0) continue
		let value: unknown
		try {
			value = JSON.parse(line)
		} catch {
			continue
		}
		if (!isRecord(value) || value.type !== 'compacted' || !isRecord(value.payload)) continue
		const history = value.payload.replacement_history
		if (!Array.isArray(history)) continue
		for (const item of history.toReversed()) {
			if (
				isRecord(item) &&
				(item.type === 'compaction' || item.type === 'context_compaction') &&
				typeof item.encrypted_content === 'string' &&
				item.encrypted_content.length > 0
			) {
				return item.encrypted_content
			}
		}
	}
	return undefined
}

const compactionKey = (params: unknown): string | undefined => {
	const ids = eventIds(params)
	return ids === undefined ? undefined : `${ids.threadId}:${ids.turnId}`
}

const contextWindowExceeded = (value: unknown): boolean => {
	if (!isRecord(value)) return false
	if (value.codexErrorInfo === 'contextWindowExceeded') return true
	return contextWindowExceeded(value.error) || contextWindowExceeded(value.turn)
}

const compactSummary = (value: string): string | undefined => {
	const match = /<summary>([\s\S]*?)<\/summary>/u.exec(value)
	const summary = match?.[1]?.trim()
	return summary === undefined || summary.length === 0 ? undefined : summary
}

const messageTexts = (messages: Anthropic.MessageCreateParams['messages']): readonly string[] =>
	messages.flatMap((message) =>
		typeof message.content === 'string'
			? [message.content]
			: message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
	)

const summaryCandidates = (
	messages: Anthropic.MessageCreateParams['messages'],
	expectedLength?: number,
): readonly string[] =>
	messageTexts(messages).flatMap((text) => {
		const candidates = [text.trim()]
		const tagged = compactSummary(text)
		if (tagged !== undefined) candidates.push(tagged)
		const summaryStart = text.indexOf('<summary>')
		if (summaryStart >= 0) {
			const trailing = text.slice(summaryStart + '<summary>'.length)
			const summaryEnd = trailing.lastIndexOf('</summary>')
			const stripped = (summaryEnd >= 0 ? trailing.slice(0, summaryEnd) : trailing).trim()
			if (stripped.length > 0) candidates.push(stripped)
		}
		const marker = text.lastIndexOf('Summary:')
		if (marker >= 0) {
			const trailing = text.slice(marker + 'Summary:'.length).trim()
			if (trailing.length > 0) {
				candidates.push(trailing)
				if (expectedLength !== undefined && trailing.length >= expectedLength) {
					candidates.push(trailing.slice(0, expectedLength).trim())
				}
			}
		}
		return candidates
	})

interface ThreadRecord {
	active: ActiveTurn | undefined
	readonly createdAt: number
	readonly ephemeral: boolean
	lastUsage: UsageTokens | undefined
	lastUsedAt: number
	readonly messageHashes: string[]
	readonly pendingCompactions: (string | null)[]
	rolloutPath: string | undefined
	scopeHash: string
	subscribed: boolean
	readonly threadId: string
	totalUsage: UsageTokens | undefined
	unsubscribe: Promise<void> | undefined
}

interface ActiveTurn {
	allowContextRecovery: boolean
	billableUsage: UsageTokens | undefined
	bridge: DynamicToolBridge
	contextRecovery: boolean
	readonly model: string
	manualCodex: { readonly sessionId: string } | undefined
	nativeCommitted: boolean
	nativeInputTokensBefore: number | undefined
	readonly previousMessageHashes: readonly string[]
	registered: ReadonlySet<string>
	record: ThreadRecord
	recoveryAttempts: number
	stream: MessageStream | undefined
	turnId: string
	readonly turnParams: TurnStartParams
	usageBaseline: UsageTokens | undefined
}

interface NativeCompaction {
	capture: Promise<void> | undefined
	committed: boolean
	encryptedContent: string | undefined
	readonly manual: boolean
	readonly rolloutOffset: number | undefined
	readonly resolve: (result: Result<string | null>) => void
	turnCompleted: boolean
	turnId: string | undefined
}

interface PendingRebind {
	readonly allowMissingSummary: boolean
	readonly ready: Promise<void>
	readonly record: ThreadRecord
	readonly summaryHash: string | undefined
	readonly summaryLength: number | undefined
}

export interface CodexBridgeOptions extends TranslationOptions {
	readonly compactionTimeoutMs?: number
	readonly cwd?: string
	readonly logger?: RuntimeLogger
	readonly registry?: LineageRegistry
	readonly toolTimeoutMs?: number
}

export interface CodexTurnOptions {
	readonly compaction?: 'claude' | 'codex'
	readonly contextWindow?: ContextWindowMode
	readonly fast?: boolean
	readonly sessionId?: string
	readonly signal?: AbortSignal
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

const bindStreamSignal = (stream: MessageStream, signal: AbortSignal | undefined): void => {
	if (signal === undefined) return
	const cancel = (): void => stream.cancel()
	if (signal.aborted) cancel()
	else {
		signal.addEventListener('abort', cancel, { once: true })
		const cleanup = (): void => signal.removeEventListener('abort', cancel)
		void stream.completed.then(cleanup, cleanup)
	}
}

export const createCodexBridge = (
	app: AppServerClient,
	options: CodexBridgeOptions = {},
): CodexBridge => {
	const compactions = new Map<string, NativeCompaction>()
	const emittedCompactions = new Set<string>()
	const rawCompactions = new Map<string, string>()
	const registry = options.registry ?? LineageRegistry.ephemeral()
	const rebinds = new Map<string, PendingRebind>()
	const sessions = new Map<string, ThreadRecord>()
	const threads: ThreadRecord[] = []
	const turns = new Map<string, ActiveTurn>()
	const usage = new UsageAccumulator()

	const startTurn = async (active: ActiveTurn): Promise<void> => {
		const id = await app.request({ method: 'turn/start', params: active.turnParams }, decodeTurnId)
		if (active.turnId.length > 0 && active.turnId !== id) throw new Error('invalid turn')
		active.turnId = id
		turns.set(`${active.record.threadId}:${id}`, active)
	}

	threads.push(
		...registry.records.map((record) => ({
			...record,
			active: undefined,
			ephemeral: false,
			lastUsage: undefined,
			messageHashes: [...record.messageHashes],
			pendingCompactions: [],
			rolloutPath: undefined,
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
		if (turnOptions.signal?.aborted === true) return fail('Codex request cancelled', 499)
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
			bindStreamSignal(active.stream, turnOptions.signal)
			if (active.record.active !== active) return fail('Codex request cancelled', 499)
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
		const foreground =
			turnOptions.sessionId === undefined ? undefined : sessions.get(turnOptions.sessionId)?.active
		if (foreground?.manualCodex !== undefined) {
			return fail('Codex compaction is active for this session; retry after it completes', 409)
		}

		const cwd = options.cwd ?? process.cwd()
		const refreshed = await app
			.refreshConfig(cwd)
			.then(() => ok(undefined))
			.catch((error: unknown) => fail('Unable to refresh Codex config', 502, error))
		if (!refreshed.ok) return refreshed
		const envelope = prepareClaudeCodeEnvelope(
			request,
			turnOptions.sessionId,
			turnOptions.compaction ?? 'claude',
		)
		const manualCodex = envelope.manualCompaction?.mode === 'codex'
		const preparedRequest = {
			...request,
			messages: envelope.messages,
			...(envelope.manualCompaction === undefined ? {} : { tools: [] }),
		}
		if (envelope.manualCompaction !== undefined) {
			options.logger?.('codex.compact.prepare', {
				estimated_input_tokens_after: envelope.manualCompaction.estimatedInputTokensAfter,
				estimated_input_tokens_before: envelope.manualCompaction.estimatedInputTokensBefore,
				omitted_item_count: envelope.manualCompaction.omittedItemCount,
			})
		}
		const translated = translateRequest(preparedRequest, options)
		if (!translated.ok) return translated
		const specs = dynamicToolSpecs(preparedRequest.tools, {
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
		const baseInstructions =
			envelope.manualCompaction === undefined
				? `${translated.value.instructions}\n\n${toolInstructions({
						clientToolSearch,
						codexWebSearchDisabled: !isWebSearchEnabled(app.getConfig().webSearchMode),
						codexWebSearchEnabled: isWebSearchEnabled(app.getConfig().webSearchMode),
						deferredToolsAvailable: deferred,
					})}`
				: translated.value.instructions
		const scope = registry.hash({
			contextWindow: modelProfile?.contextWindow,
			instructions: baseInstructions,
			model,
			responseModel,
			tools: specs.value,
			webSearchMode: app.getConfig().webSearchMode,
		})
		const sessionHash =
			turnOptions.sessionId === undefined ? undefined : registry.hash(turnOptions.sessionId)
		const storedRebind =
			sessionHash === undefined
				? undefined
				: registry.rebinds.find((candidate) => candidate.sessionHash === sessionHash)
		const storedRebindRecord =
			storedRebind === undefined
				? undefined
				: threads.find((candidate) => candidate.threadId === storedRebind.threadId)
		const pendingRebind =
			turnOptions.sessionId === undefined
				? undefined
				: (rebinds.get(turnOptions.sessionId) ??
					(storedRebind === undefined || storedRebindRecord === undefined
						? undefined
						: {
								allowMissingSummary: storedRebind.allowMissingSummary,
								ready: Promise.resolve(),
								record: storedRebindRecord,
								summaryHash: storedRebind.summaryHash,
								summaryLength: storedRebind.summaryLength,
							}))
		if (pendingRebind !== undefined) await pendingRebind.ready
		if (manualCodex && pendingRebind?.allowMissingSummary === true) {
			return fail(
				'A previous native compaction already committed for this session. Continue with a normal prompt instead of running /compact again.',
				409,
			)
		}
		const summaryMatches =
			pendingRebind?.summaryHash !== undefined &&
			summaryCandidates(request.messages, pendingRebind.summaryLength).some(
				(candidate) => registry.hash(candidate) === pendingRebind.summaryHash,
			)
		if (pendingRebind !== undefined && !pendingRebind.allowMissingSummary && !summaryMatches) {
			return fail('Claude Code did not preserve the expected post-compaction summary', 409)
		}
		const lineageBound = manualCodex
			? threads
					.filter(
						(candidate) =>
							!candidate.ephemeral &&
							candidate.active === undefined &&
							prefixMatches(candidate.messageHashes, incomingHashes) &&
							continuesFrom(candidate.messageHashes.length, request.messages),
					)
					.toSorted((left, right) => right.messageHashes.length - left.messageHashes.length)[0]
			: undefined
		const boundRecord =
			turnOptions.sessionId === undefined
				? undefined
				: (sessions.get(turnOptions.sessionId) ?? lineageBound)
		if (manualCodex && boundRecord === undefined) {
			return fail(
				'Codex compaction requires an existing session thread. Complete a normal Codex turn, then retry /compact.',
				409,
			)
		}
		if (manualCodex && boundRecord?.active !== undefined) {
			return fail('Codex compaction is already active for this session', 409)
		}
		const record = envelope.ephemeral
			? undefined
			: (pendingRebind?.record ??
				(manualCodex ? boundRecord : undefined) ??
				threads
					.filter(
						(candidate) =>
							!candidate.ephemeral &&
							candidate.scopeHash === scope &&
							candidate.active === undefined &&
							prefixMatches(candidate.messageHashes, incomingHashes) &&
							continuesFrom(candidate.messageHashes.length, request.messages),
					)
					.toSorted((left, right) => right.messageHashes.length - left.messageHashes.length)[0])
		if (pendingRebind !== undefined && record !== undefined) {
			record.scopeHash = scope
			rebinds.delete(turnOptions.sessionId ?? '')
			if (sessionHash !== undefined) registry.deleteRebind(sessionHash)
			void registry.save()
			options.logger?.('codex.compact.rebind', {
				missing_summary: !summaryMatches,
				thread_id: registry.hash(record.threadId).slice(0, 12),
			})
		}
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
						...preparedRequest,
						messages: preparedRequest.messages.slice(0, turn.value.historyEnd),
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
					decodeThreadInfo,
				)
				.catch((error: unknown) => fail('Unable to start Codex thread', 502, error))
			if (isRecord(started) && started.ok === false) return started as Result<never>
			const info = started as ThreadInfo
			const id = info.id
			const now = Date.now()
			current = {
				active: undefined,
				createdAt: now,
				ephemeral: envelope.ephemeral,
				lastUsage: undefined,
				lastUsedAt: now,
				messageHashes: [],
				pendingCompactions: [],
				rolloutPath: info.path,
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
		if (manualCodex && current.rolloutPath === undefined) {
			try {
				const read = await app.request(
					{
						method: 'thread/read',
						params: { includeTurns: false, threadId: current.threadId },
					},
					decodeThreadInfo,
				)
				current.rolloutPath = read.path
			} catch (error) {
				return fail('Unable to locate the Codex thread history', 502, error)
			}
		}

		const additionalContext = applicationContext(currentReminders)
		const currentInput =
			currentReminders.length === 0
				? turn.value.input
				: turn.value.input.filter((item) => item.type !== 'text' || item.text.length > 0)
		const turnParams: TurnStartParams = {
			...(currentReminders.length === 0 ? {} : { additionalContext }),
			effort: envelope.manualCompaction === undefined ? translated.value.effort : 'medium',
			input: currentInput,
			model,
			...(request.output_config?.format?.schema === undefined
				? {}
				: { outputSchema: toJsonValue(request.output_config.format.schema) }),
			serviceTier: turnOptions.fast === true ? 'priority' : null,
			summary: 'concise',
			threadId: current.threadId,
		}
		const active: ActiveTurn = {
			allowContextRecovery: envelope.manualCompaction === undefined,
			billableUsage: undefined,
			bridge: new DynamicToolBridge(),
			contextRecovery: false,
			manualCodex:
				manualCodex && turnOptions.sessionId !== undefined
					? { sessionId: turnOptions.sessionId }
					: undefined,
			model: responseModel,
			nativeCommitted: false,
			nativeInputTokensBefore: current.lastUsage?.inputTokens,
			previousMessageHashes: [...current.messageHashes],
			record: current,
			registered: dynamicToolNames(specs.value),
			recoveryAttempts: 0,
			stream: undefined,
			turnId: '',
			turnParams,
			usageBaseline: current.totalUsage,
		}
		active.stream = createStream(responseModel, active)
		current.active = active
		bindStreamSignal(active.stream, turnOptions.signal)
		if (current.active !== active) return fail('Codex request cancelled', 499)
		current.lastUsedAt = Date.now()
		current.messageHashes.splice(0, current.messageHashes.length, ...incomingHashes)
		persist(current)
		if (manualCodex) {
			if (turnOptions.sessionId === undefined) {
				current.active = undefined
				return fail('Codex compaction requires a Claude Code session identifier', 400)
			}
			sessions.delete(turnOptions.sessionId)
			sessions.set(turnOptions.sessionId, current)
			void runManualCodexCompaction(active)
			return messageResponse(active.stream, request.stream === true)
		}
		try {
			await startTurn(active)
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

	const completeNativeCompaction = (threadId: string): void => {
		const operation = compactions.get(threadId)
		if (operation === undefined || !operation.committed) return
		if (operation.manual) {
			if (!operation.turnCompleted) return
			if (operation.encryptedContent !== undefined) {
				operation.resolve(ok(operation.encryptedContent))
				return
			}
			const record = threads.find((candidate) => candidate.threadId === threadId)
			if (
				operation.capture === undefined &&
				operation.rolloutOffset !== undefined &&
				record?.rolloutPath !== undefined
			) {
				operation.capture = encryptedCompactionFromRollout(
					record.rolloutPath,
					operation.rolloutOffset,
				)
					.then((encryptedContent) => {
						if (encryptedContent === undefined) {
							operation.resolve(fail('Codex compaction committed without encrypted content', 502))
							return
						}
						operation.encryptedContent = encryptedContent
						operation.resolve(ok(encryptedContent))
					})
					.catch((error: unknown) => {
						operation.resolve(fail('Unable to read encrypted Codex compaction content', 502, error))
					})
			}
			return
		}
		operation.resolve(ok(operation.encryptedContent ?? null))
	}

	const compact = async (
		record: ThreadRecord,
		recovering?: ActiveTurn,
		manual = false,
	): Promise<Result<string | null>> => {
		if (
			(record.active !== undefined && record.active !== recovering) ||
			compactions.has(record.threadId)
		) {
			return fail('Unable to compact an active Codex thread', 409)
		}
		let timeout: ReturnType<typeof setTimeout> | undefined
		const rolloutPath = manual ? record.rolloutPath : undefined
		const rolloutOffset =
			rolloutPath !== undefined
				? await (async () => {
						const file = Bun.file(rolloutPath)
						return (await file.exists()) ? file.size : undefined
					})()
				: undefined
		let resolve!: (result: Result<string | null>) => void
		const completed = new Promise<Result<string | null>>((complete) => {
			resolve = complete
		})
		const operation: NativeCompaction = {
			capture: undefined,
			committed: false,
			encryptedContent: undefined,
			manual,
			resolve,
			rolloutOffset,
			turnCompleted: false,
			turnId: undefined,
		}
		compactions.set(record.threadId, operation)
		timeout = setTimeout(() => {
			if (operation.turnId !== undefined) {
				void app
					.request(
						{
							method: 'turn/interrupt',
							params: { threadId: record.threadId, turnId: operation.turnId },
						},
						decodeObjectResponse,
					)
					.catch(() => undefined)
			}
			resolve(fail('Codex history compaction timed out', 504))
		}, options.compactionTimeoutMs ?? NATIVE_COMPACTION_TIMEOUT_MS)
		const startedAt = performance.now()
		try {
			options.logger?.('codex.compact.start', {
				input_tokens_before: record.lastUsage?.inputTokens ?? null,
				manual,
				thread_id: registry.hash(record.threadId).slice(0, 12),
			})
			await app.request(
				{ method: 'thread/compact/start', params: { threadId: record.threadId } },
				decodeObjectResponse,
			)
			const result = await completed
			if (result.ok) {
				options.logger?.('codex.thread.compact', {
					duration_ms: Math.round(performance.now() - startedAt),
					encrypted_content: result.value !== null,
					thread_id: registry.hash(record.threadId).slice(0, 12),
				})
			}
			return result
		} catch (error) {
			return fail('Unable to compact Codex thread history', 502, error)
		} finally {
			if (timeout !== undefined) clearTimeout(timeout)
			if (compactions.get(record.threadId) === operation) {
				compactions.delete(record.threadId)
			}
		}
	}

	const completeCompactionSuccess = (params: unknown): void => {
		if (!isRecord(params) || typeof params.threadId !== 'string') return
		const operation = compactions.get(params.threadId)
		if (operation === undefined) return
		operation.committed = true
		const record = threads.find((candidate) => candidate.threadId === params.threadId)
		if (operation.manual && record?.active?.manualCodex !== undefined) {
			record.active.nativeCommitted = true
		}
		completeNativeCompaction(params.threadId)
	}

	const emitCompaction = (params: unknown): void => {
		const ids = eventIds(params)
		const key = compactionKey(params)
		if (ids === undefined || key === undefined || emittedCompactions.has(key)) return
		emittedCompactions.add(key)
		while (emittedCompactions.size > MAX_SESSION_BINDINGS) {
			const oldest = emittedCompactions.values().next().value
			if (typeof oldest !== 'string') break
			emittedCompactions.delete(oldest)
		}
		const encryptedContent = rawCompactions.get(key) ?? null
		rawCompactions.delete(key)
		const record = threads.find((candidate) => candidate.threadId === ids.threadId)
		if (record?.active?.stream !== undefined && record.active.turnId === ids.turnId) {
			record.active.stream.compaction(encryptedContent)
			return
		}
		record?.pendingCompactions.push(encryptedContent)
	}

	const settleCompactionItem = (params: unknown): void => {
		const ids = eventIds(params)
		const operation = ids === undefined ? undefined : compactions.get(ids.threadId)
		if (ids !== undefined && operation?.manual === true) {
			operation.turnId ??= ids.turnId
			operation.committed = true
			const record = threads.find((candidate) => candidate.threadId === ids.threadId)
			if (record?.active?.manualCodex !== undefined) record.active.nativeCommitted = true
			const encryptedContent = rawCompactions.get(`${ids.threadId}:${ids.turnId}`)
			if (encryptedContent !== undefined) operation.encryptedContent = encryptedContent
			completeNativeCompaction(ids.threadId)
			return
		}
		setTimeout(() => {
			emitCompaction(params)
			completeCompactionSuccess(params)
		}, 0)
	}

	const completeCompaction = (params: unknown): void => {
		if (!isRecord(params) || typeof params.threadId !== 'string') return
		const operation = compactions.get(params.threadId)
		if (operation === undefined) return
		const turn = isRecord(params.turn) ? params.turn : undefined
		if (turn?.status !== 'completed') {
			operation.resolve(fail('Codex history compaction failed', 502))
			return
		}
		operation.turnCompleted = true
		operation.turnId ??= typeof turn.id === 'string' ? turn.id : undefined
		if (!operation.manual) operation.committed = true
		completeNativeCompaction(params.threadId)
	}

	const failCompaction = (params: unknown): void => {
		if (!isRecord(params) || typeof params.threadId !== 'string' || params.willRetry === true) {
			return
		}
		compactions
			.get(params.threadId)
			?.resolve(fail(`Codex history compaction failed: ${turnError(params)}`, 502))
	}

	const rememberRebind = (
		active: ActiveTurn,
		summary: string | undefined,
		allowMissingSummary: boolean,
		ready: Promise<void> = Promise.resolve(),
	): void => {
		const manual = active.manualCodex
		if (manual === undefined) return
		const sessionHash = registry.hash(manual.sessionId)
		const summaryHash = summary === undefined ? undefined : registry.hash(summary)
		rebinds.set(manual.sessionId, {
			allowMissingSummary,
			ready,
			record: active.record,
			summaryHash,
			summaryLength: summary?.length,
		})
		registry.setRebind({
			allowMissingSummary,
			sessionHash,
			...(summaryHash === undefined ? {} : { summaryHash }),
			...(summary === undefined ? {} : { summaryLength: summary.length }),
			threadId: active.record.threadId,
		})
		void registry.save()
	}

	const finishManualFallback = (active: ActiveTurn, reason: string): void => {
		if (active.stream === undefined) return
		active.stream.text(GENERIC_COMPACT_SUMMARY)
		active.stream.finish('end_turn')
		active.record.messageHashes.push(registry.hash(lineageMessage(active.stream.assistantValue())))
		rememberRebind(active, compactSummary(GENERIC_COMPACT_SUMMARY), false)
		active.record.active = undefined
		active.record.lastUsedAt = Date.now()
		persist(active.record)
		if (active.turnId.length > 0) turns.delete(`${active.record.threadId}:${active.turnId}`)
		options.logger?.('codex.compact.summary_fallback', {
			reason,
			thread_id: registry.hash(active.record.threadId).slice(0, 12),
		})
		void unsubscribe(active.record)
	}

	const runManualCodexCompaction = async (active: ActiveTurn): Promise<void> => {
		const result = await compact(active.record, active, true)
		if (active.record.active !== active) return
		if (!result.ok) {
			if (active.nativeCommitted) {
				rememberRebind(active, undefined, true)
				failTurn(active, result.error.message)
				active.record.active = undefined
				active.record.lastUsedAt = Date.now()
				persist(active.record)
				void unsubscribe(active.record)
				return
			}
			active.record.messageHashes.splice(
				0,
				active.record.messageHashes.length,
				...active.previousMessageHashes,
			)
			active.record.active = undefined
			active.record.lastUsedAt = Date.now()
			persist(active.record)
			failTurn(active, result.error.message)
			void unsubscribe(active.record)
			return
		}
		if (result.value === null) {
			finishManualFallback(active, 'Codex did not return encrypted compaction content')
			return
		}
		active.nativeCommitted = true
		active.stream?.compaction(result.value)
		active.usageBaseline = active.record.totalUsage
		options.logger?.('codex.compact.block', {
			encrypted_content: true,
			thread_id: registry.hash(active.record.threadId).slice(0, 12),
		})
		try {
			await startTurn(active)
		} catch (error) {
			finishManualFallback(
				active,
				error instanceof Error ? error.message : 'Unable to start compatibility summary',
			)
		}
	}

	const createStream = (model: string, active: ActiveTurn): MessageStream => {
		const stream = createMessageStream(model, () => {
			const native = compactions.get(active.record.threadId)
			const committed = active.nativeCommitted || native?.committed === true
			let interrupted = Promise.resolve()
			const turnId = native?.turnId ?? (active.turnId.length > 0 ? active.turnId : undefined)
			if (turnId !== undefined) {
				interrupted = app
					.request(
						{
							method: 'turn/interrupt',
							params: { threadId: active.record.threadId, turnId },
						},
						decodeObjectResponse,
					)
					.then(() => undefined)
					.catch(() => undefined)
			}
			if (active.manualCodex !== undefined && committed) {
				active.nativeCommitted = true
				rememberRebind(active, undefined, true, interrupted)
			} else {
				active.record.messageHashes.splice(
					0,
					active.record.messageHashes.length,
					...active.previousMessageHashes,
				)
			}
			active.record.lastUsedAt = Date.now()
			persist(active.record)
			native?.resolve(fail('Codex history compaction cancelled', 499))
			active.record.active = undefined
			if (active.turnId.length > 0) turns.delete(`${active.record.threadId}:${active.turnId}`)
			retireEphemeralTurn(active)
		})
		for (const encryptedContent of active.record.pendingCompactions.splice(0)) {
			stream.compaction(encryptedContent)
		}
		return stream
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

	const abandonTurn = (active: ActiveTurn, message: string): void => {
		active.bridge.expire()
		active.record.messageHashes.splice(
			0,
			active.record.messageHashes.length,
			...active.previousMessageHashes,
		)
		failTurn(active, message)
		active.record.active = undefined
		active.record.lastUsedAt = Date.now()
		persist(active.record)
		retireEphemeral(active.record)
		void unsubscribe(active.record)
	}

	const recoverTurn = async (active: ActiveTurn): Promise<void> => {
		const compacted = await compact(active.record, active)
		if (!compacted.ok) {
			abandonTurn(active, `Unable to recover Codex context: ${compacted.error.message}`)
			return
		}
		for (const encryptedContent of active.record.pendingCompactions.splice(0)) {
			active.stream?.compaction(encryptedContent)
		}
		active.usageBaseline = active.record.totalUsage
		try {
			await startTurn(active)
			options.logger?.('codex.turn.recovered', {
				attempt_count: active.recoveryAttempts,
				thread_id: registry.hash(active.record.threadId).slice(0, 12),
			})
		} catch (error) {
			abandonTurn(
				active,
				error instanceof Error ? error.message : 'Unable to restart Codex turn after compaction',
			)
		}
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
		const recover =
			!premature &&
			active.allowContextRecovery &&
			turn?.status !== 'completed' &&
			active.recoveryAttempts === 0 &&
			(active.contextRecovery || contextWindowExceeded(turn))
		if (recover) {
			turns.delete(`${active.record.threadId}:${active.turnId}`)
			active.contextRecovery = false
			active.recoveryAttempts += 1
			active.turnId = ''
			void recoverTurn(active)
			return
		}
		if (
			!premature &&
			turn !== undefined &&
			turn.status !== 'completed' &&
			active.manualCodex !== undefined &&
			active.nativeCommitted
		) {
			finishManualFallback(active, turnError(turn))
			return
		}
		if (!premature && turn !== undefined && turn.status === 'completed') {
			if (active.manualCodex !== undefined && active.stream !== undefined) {
				const text = active.stream
					.assistantValue()
					.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
					.join('')
				if (compactSummary(text) === undefined) {
					active.stream.text(GENERIC_COMPACT_SUMMARY)
					options.logger?.('codex.compact.summary_fallback', {
						reason: 'missing_summary_block',
						thread_id: registry.hash(active.record.threadId).slice(0, 12),
					})
				}
			}
			active.stream?.finish('end_turn')
			if (active.manualCodex !== undefined) {
				const before = active.nativeInputTokensBefore
				const after = active.record.lastUsage?.inputTokens
				options.logger?.('codex.compact.usage', {
					input_tokens_after: after ?? null,
					input_tokens_before: before ?? null,
					reduced_tokens:
						before === undefined || after === undefined ? null : Math.max(0, before - after),
					thread_id: registry.hash(active.record.threadId).slice(0, 12),
				})
			}
			if (active.stream !== undefined) {
				active.record.messageHashes.push(
					registry.hash(lineageMessage(active.stream.assistantValue())),
				)
				if (active.manualCodex !== undefined) {
					const summary = compactSummary(
						active.stream
							.assistantValue()
							.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
							.join(''),
					)
					rememberRebind(active, summary, false)
				}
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
		if (!isRecord(params) || !isRecord(params.item)) return
		if (params.item.type === 'contextCompaction') {
			settleCompactionItem(params)
			return
		}
		if (params.item.type === 'agentMessage') activeTurn(params)?.stream?.messageEnd()
	})
	app.onNotification('rawResponseItem/completed', ({ params }) => {
		if (!isRecord(params) || !isRecord(params.item)) return
		if (params.item.type !== 'compaction' && params.item.type !== 'context_compaction') return
		const key = compactionKey(params)
		if (key !== undefined && typeof params.item.encrypted_content === 'string') {
			rawCompactions.set(key, params.item.encrypted_content)
			const ids = eventIds(params)
			const operation = ids === undefined ? undefined : compactions.get(ids.threadId)
			if (ids !== undefined && operation?.manual === true) {
				operation.turnId ??= ids.turnId
				operation.encryptedContent = params.item.encrypted_content
				completeNativeCompaction(ids.threadId)
			}
			while (rawCompactions.size > MAX_SESSION_BINDINGS) {
				const oldest = rawCompactions.keys().next().value
				if (typeof oldest !== 'string') break
				rawCompactions.delete(oldest)
			}
		}
	})
	app.onNotification('turn/started', ({ params }) => {
		const ids = eventIds(params)
		if (ids === undefined) return
		const operation = compactions.get(ids.threadId)
		if (operation !== undefined && operation.turnId === undefined) operation.turnId = ids.turnId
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
		const key = compactionKey(params)
		const ids = eventIds(params)
		const operation = ids === undefined ? undefined : compactions.get(ids.threadId)
		if (
			key !== undefined &&
			operation?.manual !== true &&
			(rawCompactions.has(key) ||
				(isRecord(params) &&
					typeof params.threadId === 'string' &&
					compactions.has(params.threadId)))
		) {
			emitCompaction(params)
		}
		completeCompaction(params)
		completeTurn(params)
	})
	app.onNotification('thread/compacted', ({ params }) => {
		const ids = eventIds(params)
		const operation = ids === undefined ? undefined : compactions.get(ids.threadId)
		if (operation?.manual !== true) emitCompaction(params)
		completeCompactionSuccess(params)
	})
	app.onNotification('error', ({ params }) => {
		const active = activeTurn(params)
		if (active !== undefined && isRecord(params) && params.willRetry !== true) {
			if (
				active.allowContextRecovery &&
				active.recoveryAttempts === 0 &&
				contextWindowExceeded(params)
			) {
				active.contextRecovery = true
			} else if (!(active.manualCodex !== undefined && active.nativeCommitted)) {
				failTurn(active, turnError(params))
				retireEphemeralTurn(active)
			}
		}
		failCompaction(params)
	})
	app.onRequest('item/tool/call', ({ params }) => toolCall(params))

	return { createMessage, getWebSearchMode, usageSnapshot }
}
