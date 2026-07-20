import { parseAnthropicRequest, parseTokenCountRequest } from './anthropic.ts'
import { isWebSearchEnabled } from './codex/app-server/config.ts'
import type { ClaudeClient } from './claude.ts'
import type { CodexBridge } from './codex/bridge/bridge.ts'
import { isSessionId, SessionControlStore } from './control.ts'
import { gatewayModels, withoutContextSuffix } from './model-catalog.ts'
import { type RuntimeLogger, writeLog } from './runtime/log.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord, nonEmpty } from './shared/value.ts'
import { roughInputTokenEstimate } from './token-count.ts'

export interface ServerOptions {
	readonly claudeClient: ClaudeClient
	readonly codexBridge: Pick<CodexBridge, 'createMessage' | 'getWebSearchMode' | 'usageSnapshot'>
	readonly port?: number
	readonly hostname?: string
	readonly authToken?: string
	readonly logger?: RuntimeLogger
	readonly sessionControls?: SessionControlStore
}

interface RequestLogContext {
	readonly id: string
	readonly logger: RuntimeLogger
	readonly startedAt: number
}

type MessageProvider = 'claude' | 'claude-web-search' | 'codex'

export function toolLogFields(tools: readonly unknown[] | undefined): {
	readonly client_tool_search: boolean
	readonly client_tool_search_deferred: boolean
	readonly client_web_search: boolean
	readonly deferred_tool_count: number
	readonly hosted_tool_count: number
	readonly hosted_tool_search_count: number
	readonly hosted_web_search_count: number
} {
	let clientToolSearch = false
	let clientToolSearchDeferred = false
	let clientWebSearch = false
	let deferredToolCount = 0
	let hostedToolCount = 0
	let hostedToolSearchCount = 0
	let hostedWebSearchCount = 0
	for (const tool of tools ?? []) {
		if (!isRecord(tool)) continue
		const type = typeof tool.type === 'string' ? tool.type : 'custom'
		if (tool.defer_loading === true) deferredToolCount += 1
		if (type === 'custom') {
			if (tool.name === 'ToolSearch') {
				clientToolSearch = true
				clientToolSearchDeferred = tool.defer_loading === true
			}
			if (tool.name === 'WebSearch') clientWebSearch = true
			continue
		}
		hostedToolCount += 1
		if (type.startsWith('tool_search_tool_')) hostedToolSearchCount += 1
		if (type.startsWith('web_search_')) hostedWebSearchCount += 1
	}
	return {
		client_tool_search: clientToolSearch,
		client_tool_search_deferred: clientToolSearchDeferred,
		client_web_search: clientWebSearch,
		deferred_tool_count: deferredToolCount,
		hosted_tool_count: hostedToolCount,
		hosted_tool_search_count: hostedToolSearchCount,
		hosted_web_search_count: hostedWebSearchCount,
	}
}

function jsonResponse(value: unknown, status = 200): Response {
	return Response.json(value, { headers: { 'content-type': 'application/json' }, status })
}

function errorResponse(message: string, status: number): Response {
	return jsonResponse(
		{
			error: { message, type: status >= 500 ? 'api_error' : 'invalid_request_error' },
			type: 'error',
		},
		status,
	)
}

function downstreamHeaders(upstream: Headers): Headers {
	const headers = new Headers(upstream)
	for (const name of [
		'connection',
		'content-encoding',
		'content-length',
		'keep-alive',
		'transfer-encoding',
	]) {
		headers.delete(name)
	}
	return headers
}

function parseBody(request: Request): Promise<Result<unknown>> {
	return request
		.json()
		.then((value: unknown) => ok(value))
		.catch((error: unknown) => fail('Request body is not valid JSON', 400, error))
}

function authorized(request: Request, token: string): boolean {
	const authorization = request.headers.get('authorization')
	if (authorization === `Bearer ${token}`) {
		return true
	}
	return request.headers.get('x-api-key') === token
}

function isClaudeModel(model: string): boolean {
	const normalizedModel = withoutContextSuffix(model)
	if (normalizedModel.startsWith('claude-gpt-')) return false
	return (
		normalizedModel.startsWith('claude-') ||
		normalizedModel === 'fable' ||
		normalizedModel === 'haiku' ||
		normalizedModel === 'opus' ||
		normalizedModel === 'sonnet'
	)
}

export function messageProvider(
	request: { readonly model: string; readonly tools?: readonly unknown[] },
	webSearchMode: ReturnType<CodexBridge['getWebSearchMode']>,
): MessageProvider {
	if (isClaudeModel(request.model)) return 'claude'
	if (
		!isWebSearchEnabled(webSearchMode) &&
		request.tools?.some(
			(tool) =>
				isRecord(tool) && typeof tool.type === 'string' && tool.type.startsWith('web_search_'),
		) === true
	) {
		return 'claude-web-search'
	}
	return 'codex'
}

export function claudeWebSearchHeaders(incoming: Headers): Headers {
	return new Headers({
		'anthropic-version': incoming.get('anthropic-version') ?? '2023-06-01',
	})
}

export function claudeWebSearchRequest<T extends { readonly output_config?: unknown }>(
	request: T,
): Omit<T, 'output_config'> & { readonly model: 'haiku' } {
	const { output_config: _outputConfig, ...withoutOutputConfig } = request
	return { ...withoutOutputConfig, model: 'haiku' }
}

export function modelList(): unknown {
	const supported = { supported: true }
	const unsupported = { supported: false }
	const data = gatewayModels.map((model) => ({
		capabilities: {
			batch: unsupported,
			citations: unsupported,
			code_execution: unsupported,
			context_management: {
				clear_thinking_20251015: unsupported,
				clear_tool_uses_20250919: unsupported,
				compact_20260112: supported,
				supported: true,
			},
			effort: {
				high: supported,
				low: supported,
				max: supported,
				medium: supported,
				supported: true,
				xhigh: supported,
			},
			image_input: supported,
			pdf_input: supported,
			structured_outputs: supported,
			thinking: {
				supported: true,
				types: { adaptive: supported, enabled: supported },
			},
		},
		created_at: '1970-01-01T00:00:00Z',
		description: model.description,
		display_name: model.displayName,
		id: model.id,
		max_input_tokens: model.contextWindow,
		max_tokens: model.maxOutputTokens,
		type: 'model',
	}))
	return {
		data,
		first_id: data[0]?.id ?? null,
		has_more: false,
		last_id: data.at(-1)?.id ?? null,
	}
}

function handleMessage(
	request: Request,
	options: ServerOptions,
	codexBridge: Pick<CodexBridge, 'createMessage' | 'getWebSearchMode'>,
	claudeClient: ClaudeClient,
	sessionControls: SessionControlStore,
): Promise<Response> {
	const context = {
		id: crypto.randomUUID(),
		logger: options.logger ?? writeLog,
		startedAt: performance.now(),
	}
	return parseBody(request).then((body) => {
		if (!body.ok) {
			logError(context, 'unknown', body.error.status, body.error.message, 0)
			return errorResponse(body.error.message, body.error.status)
		}
		const parsed = parseAnthropicRequest(body.value)
		if (!parsed.ok) {
			logError(context, 'unknown', parsed.error.status, parsed.error.message, 0)
			return errorResponse(parsed.error.message, parsed.error.status)
		}
		const provider = messageProvider(parsed.value, codexBridge.getWebSearchMode())
		context.logger('request.start', {
			...toolLogFields(parsed.value.tools),
			max_tokens: parsed.value.max_tokens,
			message_count: parsed.value.messages.length,
			message_roles: parsed.value.messages.map((message) => message.role).join(','),
			messages_json_chars: JSON.stringify(parsed.value.messages).length,
			metadata_present: parsed.value.metadata !== undefined,
			model: parsed.value.model,
			provider,
			request_json_chars: JSON.stringify(body.value).length,
			request_id: context.id,
			stream: parsed.value.stream ?? false,
			system_json_chars: JSON.stringify(parsed.value.system ?? '').length,
			tool_count: parsed.value.tools?.length ?? 0,
		})
		if (provider !== 'codex') {
			const outputConfig = parsed.value.output_config
			const claudeRequest =
				provider === 'claude-web-search' ? claudeWebSearchRequest(parsed.value) : parsed.value
			const headers =
				provider === 'claude-web-search' ? claudeWebSearchHeaders(request.headers) : request.headers
			if (provider === 'claude-web-search') {
				context.logger('claude.web_search.fallback', {
					incoming_beta_present: request.headers.has('anthropic-beta'),
					output_effort_removed: outputConfig?.effort !== undefined,
				})
			}
			return claudeClient.createMessage(claudeRequest, headers).then((upstream) => {
				if (!upstream.ok) {
					logError(context, provider, upstream.error.status, upstream.error.message, 1)
					return errorResponse(upstream.error.message, upstream.error.status)
				}
				context.logger('request.proxied', {
					attempt_count: 1,
					duration_ms: elapsed(context),
					model: parsed.value.model,
					provider,
					request_id: context.id,
					status: upstream.value.status,
					stream: parsed.value.stream ?? false,
				})
				return new Response(upstream.value.body, {
					headers: downstreamHeaders(upstream.value.headers),
					status: upstream.value.status,
					statusText: upstream.value.statusText,
				})
			})
		}
		context.logger('codex.attempt', {
			attempt: 1,
			model: parsed.value.model,
			request_id: context.id,
		})
		const sessionId = request.headers.get('x-claude-code-session-id') ?? undefined
		const controls = sessionControls.settings(sessionId)
		return codexBridge
			.createMessage(parsed.value, {
				...controls,
				...(isSessionId(sessionId) ? { sessionId } : {}),
				signal: request.signal,
			})
			.then((upstream) => {
				if (!upstream.ok) {
					logError(context, provider, upstream.error.status, upstream.error.message, 1)
					return errorResponse(upstream.error.message, upstream.error.status)
				}
				context.logger('request.proxied', {
					attempt_count: 1,
					duration_ms: elapsed(context),
					model: parsed.value.model,
					provider,
					request_id: context.id,
					status: upstream.value.status,
					stream: parsed.value.stream ?? false,
				})
				return upstream.value
			})
	})
}

function handleSessionControl(
	request: Request,
	sessionControls: SessionControlStore,
): Promise<Response> {
	return parseBody(request).then((body) => {
		if (!body.ok) return errorResponse(body.error.message, body.error.status)
		const result = sessionControls.apply(body.value)
		if (!result.ok) return errorResponse(result.error.message, result.error.status)
		return sessionControls
			.save()
			.then((saved) =>
				saved.ok
					? jsonResponse(result.value)
					: errorResponse(saved.error.message, saved.error.status),
			)
	})
}

function handleTokenCount(request: Request, options: ServerOptions): Promise<Response> {
	const context = {
		id: crypto.randomUUID(),
		logger: options.logger ?? writeLog,
		startedAt: performance.now(),
	}
	return parseBody(request).then((body) => {
		if (!body.ok) {
			logError(context, 'local-token-estimate', body.error.status, body.error.message, 0)
			return errorResponse(body.error.message, body.error.status)
		}
		const parsed = parseTokenCountRequest(body.value)
		if (!parsed.ok) {
			logError(context, 'local-token-estimate', parsed.error.status, parsed.error.message, 0)
			return errorResponse(parsed.error.message, parsed.error.status)
		}
		const estimate = roughInputTokenEstimate(parsed.value)
		context.logger('token_count.estimated', {
			duration_ms: elapsed(context),
			estimated_input_tokens: estimate.inputTokens,
			estimator: 'o200k_base',
			message_count: parsed.value.messages.length,
			model: parsed.value.model,
			provider: 'local-token-estimate',
			request_json_chars: JSON.stringify(body.value).length,
			request_id: context.id,
			rough_estimate: true,
			serialized_input_chars: estimate.serializedCharacters,
			system_json_chars: JSON.stringify(parsed.value.system ?? '').length,
			tool_count: parsed.value.tools?.length ?? 0,
		})
		return roughEstimateResponse({ input_tokens: estimate.inputTokens })
	})
}

export function roughEstimateResponse(value: unknown): Response {
	const response = jsonResponse(value)
	// Keep the Anthropic-compatible body while making the approximation visible to local clients.
	response.headers.set('x-claudex-token-count', 'rough-estimate')
	return response
}

function elapsed(context: RequestLogContext): number {
	return Math.round(performance.now() - context.startedAt)
}

function logError(
	context: RequestLogContext,
	provider: string,
	status: number,
	message: string,
	attemptCount: number,
): void {
	context.logger(
		'request.error',
		{
			attempt_count: attemptCount,
			duration_ms: elapsed(context),
			error: message,
			provider,
			request_id: context.id,
			status,
		},
		'error',
	)
}

function handleRequest(
	request: Request,
	options: ServerOptions,
	codexBridge: Pick<CodexBridge, 'createMessage' | 'getWebSearchMode'>,
	claudeClient: ClaudeClient,
	sessionControls: SessionControlStore,
): Response | Promise<Response> {
	const url = new URL(request.url)
	if (request.method === 'GET' && url.pathname === '/health') {
		return jsonResponse({ status: 'ok' })
	}
	if (request.method === 'OPTIONS') {
		return new Response(null, { status: 204 })
	}
	const isMessages = url.pathname === '/v1/messages' || url.pathname === '/messages'
	const isTokenCount =
		url.pathname === '/v1/messages/count_tokens' || url.pathname === '/messages/count_tokens'
	const isModels = url.pathname === '/v1/models'
	const isSessionControl = url.pathname === '/v1/claudex/session-control'
	const isUsage = url.pathname === '/v1/claudex/usage'
	if (!isMessages && !isTokenCount && !isModels && !isSessionControl && !isUsage) {
		return errorResponse('Not found', 404)
	}
	const token = nonEmpty(options.authToken) ?? 'local'
	if (!authorized(request, token)) {
		return errorResponse('Unauthorized', 401)
	}
	if (isModels && request.method === 'GET') {
		return jsonResponse(modelList())
	}
	if (isUsage && request.method === 'GET') {
		return jsonResponse(options.codexBridge.usageSnapshot())
	}
	if (isSessionControl && request.method === 'POST') {
		return handleSessionControl(request, sessionControls)
	}
	if (isMessages && request.method === 'POST') {
		return handleMessage(request, options, codexBridge, claudeClient, sessionControls)
	}
	if (isTokenCount && request.method === 'POST') {
		return handleTokenCount(request, options)
	}
	return errorResponse('Method not allowed', 405)
}

export function createServer(options: ServerOptions): Bun.Server<unknown> {
	const { claudeClient, codexBridge } = options
	const port = options.port === undefined ? Number(Bun.env.PORT ?? '8787') : options.port
	const hostname = options.hostname === undefined ? '127.0.0.1' : options.hostname
	const sessionControls = options.sessionControls ?? new SessionControlStore()
	return Bun.serve({
		fetch: (request, server) => {
			server.timeout(request, 0)
			return handleRequest(request, options, codexBridge, claudeClient, sessionControls)
		},
		hostname,
		port: Number.isFinite(port) && port > 0 ? port : 8787,
	})
}
