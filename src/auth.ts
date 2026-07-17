import { chmod, rename, unlink } from 'node:fs/promises'
import OpenAI from 'openai'

import { type Result, fail, ok } from './result.ts'

const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex'
const DEFAULT_REFRESH_ENDPOINT = 'https://auth.openai.com/oauth/token'

interface AuthTokens {
	readonly access_token?: unknown
	readonly refresh_token?: unknown
	readonly account_id?: unknown
}

interface AuthFile {
	readonly tokens?: AuthTokens
	readonly [key: string]: unknown
}

export interface CodexCredentials {
	readonly accessToken: string
	readonly accountId: string
	readonly refreshToken?: string
}

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

interface LoadedAuth {
	readonly path: string
	readonly raw: AuthFile
	readonly credentials: CodexCredentials
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function authPath(): string {
	const configured = Bun.env.CODEX_AUTH_FILE
	if (configured !== undefined && configured.length > 0) {
		return configured
	}
	const home = Bun.env.CODEX_HOME
	if (home !== undefined && home.length > 0) {
		return `${home}/auth.json`
	}
	const userHome = Bun.env.HOME
	return `${userHome === undefined || userHome.length === 0 ? '/root' : userHome}/.codex/auth.json`
}

function parseAuthFile(value: unknown, path: string): Result<CodexCredentials> {
	if (!isRecord(value) || !isRecord(value.tokens)) {
		return fail(`Codex auth file ${path} has no tokens`, 500)
	}
	const accessToken = value.tokens.access_token
	const accountId = value.tokens.account_id
	const refreshToken = value.tokens.refresh_token
	if (typeof accessToken !== 'string' || accessToken.length === 0) {
		return fail('Codex access token is missing', 500)
	}
	if (typeof accountId !== 'string' || accountId.length === 0) {
		return fail('Codex account ID is missing', 500)
	}
	return ok({
		accessToken,
		accountId,
		...(typeof refreshToken === 'string' && refreshToken.length > 0 ? { refreshToken } : {}),
	})
}

function readAuth(path: string): Promise<Result<LoadedAuth>> {
	return Bun.file(path)
		.json()
		.then((value: unknown) => {
			const credentials = parseAuthFile(value, path)
			if (!credentials.ok) {
				return credentials
			}
			if (!isRecord(value)) {
				return fail(`Codex auth file ${path} is invalid`, 500)
			}
			return ok({ credentials: credentials.value, path, raw: value })
		})
		.catch((error: unknown) => fail(`Unable to read Codex auth file ${path}`, 500, error))
}

function tokenExpiresSoon(token: string): boolean {
	const parts = token.split('.')
	if (parts.length < 2) {
		return false
	}
	try {
		const payload = parts[1]
		if (payload === undefined) {
			return false
		}
		const normalized = payload.replaceAll('-', '+').replaceAll('_', '/')
		const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
		const decoded = atob(padded)
		const parsed = JSON.parse(decoded) as unknown
		if (!isRecord(parsed) || typeof parsed.exp !== 'number') {
			return false
		}
		return parsed.exp <= Math.floor(Date.now() / 1000) + 60
	} catch {
		return false
	}
}

function refreshCredentials(
	loaded: LoadedAuth,
	clientId: string,
	fetcher: Fetcher,
): Promise<Result<LoadedAuth>> {
	const { refreshToken } = loaded.credentials
	if (refreshToken === undefined) {
		return Promise.resolve(
			fail('Codex access token is expired and no refresh token is available', 502),
		)
	}
	const refreshEndpoint = Bun.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE
	const body = JSON.stringify({
		client_id: clientId,
		grant_type: 'refresh_token',
		refresh_token: refreshToken,
	})
	return fetcher(
		refreshEndpoint === undefined || refreshEndpoint.length === 0
			? DEFAULT_REFRESH_ENDPOINT
			: refreshEndpoint,
		{
			body,
			headers: { accept: 'application/json', 'content-type': 'application/json' },
			method: 'POST',
		},
	)
		.then((response) => {
			if (!response.ok) {
				return fail(`Codex token refresh failed with HTTP ${response.status}`, 502)
			}
			return response.json().then((value: unknown) => {
				if (
					!isRecord(value) ||
					typeof value.access_token !== 'string' ||
					value.access_token.length === 0
				) {
					return fail('Codex token refresh returned no access token', 502)
				}
				const nextRefreshToken =
					typeof value.refresh_token === 'string' ? value.refresh_token : refreshToken
				const nextTokens = {
					...(isRecord(loaded.raw.tokens) ? loaded.raw.tokens : {}),
					access_token: value.access_token,
					refresh_token: nextRefreshToken,
				}
				const nextRaw: AuthFile = {
					...loaded.raw,
					last_refresh: new Date().toISOString(),
					tokens: nextTokens,
				}
				return persistAuth(loaded.path, nextRaw).then((persisted) => {
					if (!persisted.ok) {
						return persisted
					}
					const credentials = parseAuthFile(nextRaw, loaded.path)
					if (!credentials.ok) {
						return fail('Refreshed Codex credentials could not be parsed', 502)
					}
					return ok({ credentials: credentials.value, path: loaded.path, raw: nextRaw })
				})
			})
		})
		.catch((error: unknown) => fail('Codex token refresh request failed', 502, error))
}

function persistAuth(path: string, value: AuthFile): Promise<Result<void>> {
	const tempPath = `${path}.${process.pid}.tmp`
	return Bun.write(tempPath, `${JSON.stringify(value, null, 2)}\n`)
		.then(() => chmod(tempPath, 0o600))
		.then(() => rename(tempPath, path))
		.then(() => ok(undefined))
		.catch((error: unknown) =>
			unlink(tempPath)
				.catch(() => undefined)
				.then(() => fail('Unable to persist refreshed Codex credentials', 500, error)),
		)
}

function baseURL(): string {
	const configured = Bun.env.CODEX_BASE_URL
	if (configured === undefined || configured.length === 0) {
		return DEFAULT_CODEX_BASE_URL
	}
	const normalized = configured.replace(/\/+$/, '')
	return normalized.endsWith('/responses') ? normalized.slice(0, -'/responses'.length) : normalized
}

function sendRequest(
	credentials: CodexCredentials,
	request: OpenAI.Responses.ResponseCreateParamsStreaming,
	fetcher: Fetcher,
): Promise<Response> {
	const client = new OpenAI({
		apiKey: credentials.accessToken,
		baseURL: baseURL(),
		defaultHeaders: {
			'chatgpt-account-id': credentials.accountId,
			'user-agent': 'codex_cli_rs/0.144.4',
		},
		fetch: fetcher,
		maxRetries: 0,
	})
	return client.responses.create(request).asResponse()
}

export interface CodexClient {
	readonly createResponse: (
		request: OpenAI.Responses.ResponseCreateParamsStreaming,
	) => Promise<Result<Response>>
}

export function createCodexClient(clientId: string, fetcher: Fetcher = fetch): CodexClient {
	let refreshPromise: Promise<Result<LoadedAuth>> | undefined
	const refreshOnce = (loaded: LoadedAuth): Promise<Result<LoadedAuth>> => {
		if (refreshPromise !== undefined) {
			return refreshPromise
		}
		refreshPromise = refreshCredentials(loaded, clientId, fetcher).finally(() => {
			refreshPromise = undefined
		})
		return refreshPromise
	}
	const createResponse = (
		request: OpenAI.Responses.ResponseCreateParamsStreaming,
	): Promise<Result<Response>> =>
		readAuth(authPath()).then((loaded) => {
			if (!loaded.ok) {
				return loaded
			}
			const first = tokenExpiresSoon(loaded.value.credentials.accessToken)
				? refreshOnce(loaded.value)
				: Promise.resolve(ok(loaded.value))
			return first.then((current) => {
				if (!current.ok) {
					return current
				}
				return sendRequest(current.value.credentials, request, fetcher)
					.then((response) => {
						if (response.status !== 401) {
							return ok(response)
						}
						return refreshOnce(current.value).then((refreshed) => {
							if (!refreshed.ok) {
								return refreshed
							}
							return sendRequest(refreshed.value.credentials, request, fetcher).then(ok)
						})
					})
					.catch((error: unknown) => fail('Codex Responses request failed', 502, error))
			})
		})
	return { createResponse }
}

export { parseAuthFile }
