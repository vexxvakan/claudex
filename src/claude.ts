import Anthropic from '@anthropic-ai/sdk'

import {
	type ClaudeCredentialStore,
	type LoadedClaudeCredential,
	createDefaultCredentialStore,
	shouldRefreshClaudeCredential,
} from './anthropic/credentials.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
const DEFAULT_REFRESH_ENDPOINT = 'https://platform.claude.com/v1/oauth/token'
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

type LoadedCredential =
	| { readonly credential: ClaudeCredential; readonly source: 'injected' }
	| {
			readonly credential: ClaudeCredential
			readonly source: 'store'
			readonly stored: LoadedClaudeCredential
	  }

export type ClaudeFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface ClaudeClientOptions {
	readonly baseURL?: string
	readonly credential?: ClaudeCredential
	readonly credentialStore?: ClaudeCredentialStore
	readonly fetcher?: ClaudeFetcher
	readonly refreshEndpoint?: string
}

function normalizeBaseURL(configured: string | undefined): string {
	if (configured === undefined) return DEFAULT_ANTHROPIC_BASE_URL
	const normalized = configured.replace(/\/+$/, '')
	const withoutMessages = normalized.endsWith('/messages')
		? normalized.slice(0, -'/messages'.length)
		: normalized
	return withoutMessages.endsWith('/v1') ? withoutMessages.slice(0, -'/v1'.length) : withoutMessages
}

const loadedFromStore = (stored: LoadedClaudeCredential): LoadedCredential => ({
	credential: { authToken: stored.accessToken },
	source: 'store',
	stored,
})

const readCredential = (
	store: Result<ClaudeCredentialStore> | undefined,
	injectedCredential: ClaudeCredential | undefined,
): Promise<Result<LoadedCredential>> => {
	if (injectedCredential !== undefined) {
		return Promise.resolve(ok({ credential: injectedCredential, source: 'injected' }))
	}
	if (store === undefined) {
		return Promise.resolve(fail('Claude credential store is unavailable', 502))
	}
	if (!store.ok) return Promise.resolve(store)
	return store.value
		.read()
		.then((loaded) => (loaded.ok ? ok(loadedFromStore(loaded.value)) : loaded))
}

function expiresSoon(credential: LoadedCredential): boolean {
	return credential.source === 'store' && shouldRefreshClaudeCredential(credential.stored)
}

function refreshCredential(
	loaded: LoadedCredential,
	clientId: string,
	fetcher: ClaudeFetcher,
	endpoint: string,
): Promise<Result<LoadedCredential>> {
	if (loaded.source !== 'store' || loaded.stored.refreshToken === undefined) {
		return Promise.resolve(
			fail('Claude access token is expired and no refresh token is available', 502),
		)
	}
	const currentRefreshToken = loaded.stored.refreshToken
	if (
		loaded.stored.refreshTokenExpiresAt !== undefined &&
		loaded.stored.refreshTokenExpiresAt <= Date.now()
	) {
		return Promise.resolve(fail('Claude refresh token is expired; re-authenticate', 502))
	}
	return fetcher(endpoint, {
		body: JSON.stringify({
			client_id: clientId,
			grant_type: 'refresh_token',
			refresh_token: currentRefreshToken,
		}),
		headers: { accept: 'application/json', 'content-type': 'application/json' },
		method: 'POST',
	})
		.then((response) => {
			if (!response.ok) {
				return fail(`Claude token refresh failed with HTTP ${response.status}`, 502)
			}
			return response.json().then((value: unknown): Promise<Result<LoadedCredential>> => {
				if (
					!isRecord(value) ||
					typeof value.access_token !== 'string' ||
					value.access_token.length === 0
				) {
					return Promise.resolve(fail('Claude token refresh returned no access token', 502))
				}
				const accessToken = value.access_token
				const refreshToken =
					typeof value.refresh_token === 'string' && value.refresh_token.length > 0
						? value.refresh_token
						: currentRefreshToken
				const now = Date.now()
				const expiresAt =
					typeof value.expires_in === 'number'
						? now + value.expires_in * 1000
						: loaded.stored.expiresAt
				const refreshTokenExpiresAt =
					typeof value.refresh_token_expires_in === 'number'
						? now + value.refresh_token_expires_in * 1000
						: loaded.stored.refreshTokenExpiresAt
				return loaded.stored
					.update(currentRefreshToken, {
						accessToken,
						refreshToken,
						...(expiresAt === undefined ? {} : { expiresAt }),
						...(refreshTokenExpiresAt === undefined ? {} : { refreshTokenExpiresAt }),
					})
					.then((updated) => (updated.ok ? ok(loadedFromStore(updated.value)) : updated))
			})
		})
		.catch((error: unknown) => fail('Claude token refresh request failed', 502, error))
}

function errorStatus(error: unknown): number | undefined {
	return isRecord(error) && typeof error.status === 'number' ? error.status : undefined
}

function normalizeModel<T extends { readonly model: string }>(params: T): T {
	const model = nativeModelAliases[params.model]
	return model === undefined ? params : ({ ...params, model } as T)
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
	readonly createMessage: (
		params: Anthropic.MessageCreateParams,
		incoming: Headers,
	) => Promise<Result<Response>>
}

export function createClaudeClient(
	clientId: string,
	options: ClaudeClientOptions = {},
): ClaudeClient {
	const injectedCredential = options.credential
	const credentialStore =
		injectedCredential === undefined
			? options.credentialStore === undefined
				? createDefaultCredentialStore()
				: ok(options.credentialStore)
			: undefined
	const baseURL = normalizeBaseURL(options.baseURL)
	const fetcher = options.fetcher ?? fetch
	const refreshEndpoint = options.refreshEndpoint ?? DEFAULT_REFRESH_ENDPOINT
	let refreshPromise: Promise<Result<LoadedCredential>> | undefined
	const refreshOnce = (loaded: LoadedCredential): Promise<Result<LoadedCredential>> => {
		if (refreshPromise !== undefined) return refreshPromise
		refreshPromise = refreshCredential(loaded, clientId, fetcher, refreshEndpoint).finally(() => {
			refreshPromise = undefined
		})
		return refreshPromise
	}
	const requestFailure = (error: unknown): Result<never> => {
		const status = errorStatus(error)
		return fail(
			status === undefined
				? 'Anthropic request failed'
				: `Anthropic request failed with HTTP ${status}`,
			502,
			error,
		)
	}
	const clientFor = (loaded: LoadedCredential, incoming: Headers): Anthropic =>
		new Anthropic({
			...loaded.credential,
			apiKey: 'apiKey' in loaded.credential ? loaded.credential.apiKey : null,
			authToken: 'authToken' in loaded.credential ? loaded.credential.authToken : null,
			baseURL,
			defaultHeaders: defaultHeaders(incoming, loaded.credential),
			fetch: fetcher,
			maxRetries: 0,
		})
	const sendMessage = (
		loaded: LoadedCredential,
		params: Anthropic.MessageCreateParams,
		incoming: Headers,
	): Promise<Response> =>
		clientFor(loaded, incoming).messages.create(normalizeModel(params)).asResponse()
	const authenticatedRequest = (
		send: (loaded: LoadedCredential) => Promise<Response>,
	): Promise<Result<Response>> =>
		readCredential(credentialStore, injectedCredential).then((loaded) => {
			if (!loaded.ok) return loaded
			const refreshFirst = expiresSoon(loaded.value)
			const current = refreshFirst ? refreshOnce(loaded.value) : Promise.resolve(ok(loaded.value))
			return current.then((credential) => {
				if (!credential.ok) return credential
				return send(credential.value)
					.then(ok)
					.catch((error: unknown) => {
						if (refreshFirst || errorStatus(error) !== 401 || credential.value.source !== 'store') {
							return requestFailure(error)
						}
						return refreshOnce(credential.value).then((refreshed) => {
							if (!refreshed.ok) return refreshed
							return send(refreshed.value).then(ok).catch(requestFailure)
						})
					})
			})
		})
	const createMessage = (
		params: Anthropic.MessageCreateParams,
		incoming: Headers,
	): Promise<Result<Response>> =>
		authenticatedRequest((loaded) => sendMessage(loaded, params, incoming))
	return { createMessage }
}
