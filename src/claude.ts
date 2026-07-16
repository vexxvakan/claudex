import Anthropic from '@anthropic-ai/sdk'

import { type Result, fail, ok } from './result.ts'

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
const OAUTH_BETA = 'oauth-2025-04-20'

const nativeModelAliases: Readonly<Record<string, Anthropic.Model>> = {
	fable: 'claude-fable-5',
	haiku: 'claude-haiku-4-5',
	opus: 'claude-opus-4-8',
	sonnet: 'claude-sonnet-5',
}

type ClaudeCredential =
	| { readonly apiKey: string; readonly authToken?: never }
	| { readonly authToken: string; readonly apiKey?: never }

export type ClaudeFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function credentialsPath(): string {
	const configured = Bun.env.CLAUDEX_ANTHROPIC_AUTH_FILE
	if (configured !== undefined && configured.length > 0) {
		return configured
	}
	const configDirectory = Bun.env.CLAUDE_CONFIG_DIR
	if (configDirectory !== undefined && configDirectory.length > 0) {
		return `${configDirectory}/.credentials.json`
	}
	const home = Bun.env.HOME === undefined || Bun.env.HOME.length === 0 ? '/root' : Bun.env.HOME
	return `${home}/.claude/.credentials.json`
}

function baseURL(): string {
	const configured = Bun.env.CLAUDEX_ANTHROPIC_BASE_URL
	if (configured === undefined || configured.length === 0) {
		return DEFAULT_ANTHROPIC_BASE_URL
	}
	const normalized = configured.replace(/\/+$/, '')
	const withoutMessages = normalized.endsWith('/messages')
		? normalized.slice(0, -'/messages'.length)
		: normalized
	return withoutMessages.endsWith('/v1') ? withoutMessages.slice(0, -'/v1'.length) : withoutMessages
}

function parseOAuthFile(value: unknown): Result<ClaudeCredential> {
	if (!isRecord(value) || !isRecord(value.claudeAiOauth)) {
		return fail('Claude subscription credentials are missing', 502)
	}
	const accessToken = value.claudeAiOauth.accessToken
	if (typeof accessToken !== 'string' || accessToken.length === 0) {
		return fail('Claude subscription access token is missing', 502)
	}
	return ok({ authToken: accessToken })
}

function readCredential(): Promise<Result<ClaudeCredential>> {
	const apiKey = Bun.env.CLAUDEX_ANTHROPIC_API_KEY
	if (apiKey !== undefined && apiKey.length > 0) {
		return Promise.resolve(ok({ apiKey }))
	}
	const accessToken = Bun.env.CLAUDEX_ANTHROPIC_ACCESS_TOKEN
	if (accessToken !== undefined && accessToken.length > 0) {
		return Promise.resolve(ok({ authToken: accessToken }))
	}
	return Bun.file(credentialsPath())
		.json()
		.then((value: unknown) => parseOAuthFile(value))
		.catch((error: unknown) => fail('Unable to read Claude subscription credentials', 502, error))
}

function requestParams(body: string): Result<Anthropic.MessageCreateParams> {
	try {
		const value = JSON.parse(body) as unknown
		return isRecord(value)
			? ok(value as unknown as Anthropic.MessageCreateParams)
			: fail('Anthropic request body must be an object', 400)
	} catch (error: unknown) {
		return fail('Anthropic request body is not valid JSON', 400, error)
	}
}

function normalizeModel(params: Anthropic.MessageCreateParams): Anthropic.MessageCreateParams {
	const model = nativeModelAliases[params.model]
	return model === undefined ? params : { ...params, model }
}

function defaultHeaders(incoming: Headers, credential: ClaudeCredential): Record<string, string> {
	const beta = incoming.get('anthropic-beta')
	const headers: Record<string, string> = {
		'anthropic-version': incoming.get('anthropic-version') ?? '2023-06-01',
		'user-agent': 'claudex/0.1.0',
	}
	if (beta !== null) {
		headers['anthropic-beta'] = beta
	}
	if ('authToken' in credential) {
		headers['anthropic-beta'] = beta === null ? OAUTH_BETA : `${beta},${OAUTH_BETA}`
	}
	return headers
}

export interface ClaudeClient {
	readonly createMessage: (body: string, incoming: Headers) => Promise<Result<Response>>
}

export function createClaudeClient(fetcher: ClaudeFetcher = fetch): ClaudeClient {
	const createMessage = (body: string, incoming: Headers): Promise<Result<Response>> =>
		readCredential().then((credential) => {
			if (!credential.ok) {
				return credential
			}
			const params = requestParams(body)
			if (!params.ok) {
				return params
			}
			const normalizedParams = normalizeModel(params.value)
			const client = new Anthropic({
				...credential.value,
				baseURL: baseURL(),
				defaultHeaders: defaultHeaders(incoming, credential.value),
				fetch: fetcher,
				maxRetries: 0,
			})
			return client.messages
				.create(normalizedParams)
				.asResponse()
				.then(ok)
				.catch((error: unknown) => fail('Anthropic request failed', 502, error))
		})
	return { createMessage }
}

export { parseOAuthFile }
