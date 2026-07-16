import { type CodexClient, createCodexClient } from './auth.ts'
import { parseAnthropicRequest } from './anthropic.ts'
import { type ClaudeClient, createClaudeClient } from './claude.ts'
import { gatewayModels, withoutContextSuffix } from './model-catalog.ts'
import { collectAnthropicResponse } from './response.ts'
import { type Result, fail, ok } from './result.ts'
import type { AnthropicRequest, ResponsesRequest } from './protocol.ts'
import { createAnthropicStream } from './stream.ts'
import { type TranslationOptions, toResponsesRequest } from './translate.ts'

interface ServerOptions {
	readonly port?: number
	readonly hostname?: string
	readonly authToken?: string
	readonly client?: CodexClient
	readonly claudeClient?: ClaudeClient
	readonly modelOverride?: string
	readonly reasoningOverride?: 'low' | 'medium' | 'high' | 'max'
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
	return (
		normalizedModel.startsWith('claude-') ||
		normalizedModel === 'fable' ||
		normalizedModel === 'haiku' ||
		normalizedModel === 'opus' ||
		normalizedModel === 'sonnet'
	)
}

function modelOverride(options: ServerOptions): string | undefined {
	if (options.modelOverride !== undefined) {
		return options.modelOverride
	}
	const configured = Bun.env.CLAUDEX_MODEL
	return configured === undefined || configured.length === 0 ? undefined : configured
}

function reasoningOverride(options: ServerOptions): ServerOptions['reasoningOverride'] {
	if (options.reasoningOverride !== undefined) {
		return options.reasoningOverride
	}
	const configured = Bun.env.CLAUDEX_REASONING_EFFORT
	return configured === 'low' ||
		configured === 'medium' ||
		configured === 'high' ||
		configured === 'max'
		? configured
		: undefined
}

function upstreamError(response: Response): Promise<Response> {
	const status = response.status >= 500 ? 502 : response.status
	return response.text().then((body) => {
		const detail = body.trim().slice(0, 500)
		const suffix = detail.length === 0 ? '' : `: ${detail}`
		return errorResponse(
			`Codex Responses request failed with HTTP ${response.status}${suffix}`,
			status,
		)
	})
}

function handleMessage(
	request: Request,
	options: ServerOptions,
	client: CodexClient,
	claudeClient: ClaudeClient,
): Promise<Response> {
	const rawBody = request.clone().text()
	return parseBody(request).then((body) => {
		if (!body.ok) {
			return errorResponse(body.error.message, body.error.status)
		}
		const parsed = parseAnthropicRequest(body.value)
		if (!parsed.ok) {
			return errorResponse(parsed.error.message, parsed.error.status)
		}
		if (isClaudeModel(parsed.value.model)) {
			return rawBody.then((raw) =>
				claudeClient.createMessage(raw, request.headers).then((upstream) => {
					if (!upstream.ok) {
						return errorResponse(upstream.error.message, upstream.error.status)
					}
					return new Response(upstream.value.body, {
						headers: downstreamHeaders(upstream.value.headers),
						status: upstream.value.status,
						statusText: upstream.value.statusText,
					})
				}),
			)
		}
		const translationOptions: TranslationOptions = {}
		const selectedModel = modelOverride(options)
		const selectedReasoning = reasoningOverride(options)
		const configuredOptions: TranslationOptions = {
			...(selectedModel === undefined ? {} : { modelOverride: selectedModel }),
			...(selectedReasoning === undefined ? {} : { reasoningOverride: selectedReasoning }),
		}
		Object.assign(translationOptions, configuredOptions)
		const translated = toResponsesRequest(parsed.value, translationOptions)
		if (!translated.ok) {
			return errorResponse(translated.error.message, translated.error.status)
		}
		return sendAnthropicResponse(parsed.value, translated.value, client)
	})
}

function sendAnthropicResponse(
	request: AnthropicRequest,
	translated: ResponsesRequest,
	client: CodexClient,
): Promise<Response> {
	return client.createResponse(translated).then((upstream) => {
		if (!upstream.ok) {
			return errorResponse(upstream.error.message, upstream.error.status)
		}
		if (!upstream.value.ok) {
			return upstreamError(upstream.value)
		}
		const { body } = upstream.value
		if (body === null) {
			return errorResponse('Codex returned an empty response stream', 502)
		}
		if (request.stream) {
			return new Response(createAnthropicStream(body, translated.model), {
				headers: {
					'cache-control': 'no-cache',
					connection: 'keep-alive',
					'content-type': 'text/event-stream',
					'x-accel-buffering': 'no',
				},
				status: 200,
			})
		}
		return collectAnthropicResponse(body, translated.model).then((result) =>
			result.ok
				? jsonResponse(result.value)
				: errorResponse(result.error.message, result.error.status),
		)
	})
}

function handleRequest(
	request: Request,
	options: ServerOptions,
	client: CodexClient,
	claudeClient: ClaudeClient,
): Response | Promise<Response> {
	const url = new URL(request.url)
	if (request.method === 'GET' && url.pathname === '/health') {
		return jsonResponse({ status: 'ok' })
	}
	if (request.method === 'OPTIONS') {
		return new Response(null, { status: 204 })
	}
	const isMessages = url.pathname === '/v1/messages' || url.pathname === '/messages'
	const isModels = url.pathname === '/v1/models'
	if (!isMessages && !isModels) {
		return errorResponse('Not found', 404)
	}
	const token =
		options.authToken === undefined || options.authToken.length === 0 ? 'local' : options.authToken
	if (!authorized(request, token)) {
		return errorResponse('Unauthorized', 401)
	}
	if (isModels && request.method === 'GET') {
		return jsonResponse({
			data: gatewayModels.map((model) => ({
				context_window: model.contextWindow,
				created: 0,
				description: model.description,
				display_name: model.displayName,
				id: model.id,
				object: 'model',
				owned_by: 'openai-codex',
			})),
			object: 'list',
		})
	}
	if (isMessages && request.method === 'POST') {
		return handleMessage(request, options, client, claudeClient)
	}
	return errorResponse('Method not allowed', 405)
}

export function createServer(options: ServerOptions = {}): Bun.Server<unknown> {
	const client = options.client === undefined ? createCodexClient() : options.client
	const claudeClient =
		options.claudeClient === undefined ? createClaudeClient() : options.claudeClient
	const port = options.port === undefined ? Number(Bun.env.PORT ?? '8787') : options.port
	const hostname = options.hostname === undefined ? '127.0.0.1' : options.hostname
	return Bun.serve({
		fetch: (request, server) => {
			server.timeout(request, 0)
			return handleRequest(request, options, client, claudeClient)
		},
		hostname,
		port: Number.isFinite(port) && port > 0 ? port : 8787,
	})
}

export { handleRequest, isClaudeModel }
