import { stat, unlink } from 'node:fs/promises'

import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'

import { createClaudeClient } from './claude.ts'

interface CapturedRequest {
	readonly body: string
	readonly headers: Headers
	readonly url: string
}

function captureResponse(captured: { value?: CapturedRequest }) {
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		captured.value = {
			body: typeof init?.body === 'string' ? init.body : '',
			headers: new Headers(init?.headers),
			url: String(input),
		}
		return new Response('event: done\ndata: [DONE]\n\n', {
			headers: { 'content-type': 'text/event-stream' },
		})
	}
}

test('Anthropic SDK sends only provider API-key authentication despite an ambient auth token', async () => {
	const previous = Bun.env.ANTHROPIC_AUTH_TOKEN
	Bun.env.ANTHROPIC_AUTH_TOKEN = 'ambient-token'
	const captured: { value?: CapturedRequest } = {}
	try {
		const result = await createClaudeClient('11111111-2222-4333-8444-555555555555', {
			credential: { apiKey: 'provider-key' },
			fetcher: captureResponse(captured),
		}).createMessage(
			{
				max_tokens: 64,
				messages: [{ content: 'Hello', role: 'user' }],
				model: 'haiku',
				stream: true,
			},
			new Headers({
				'anthropic-beta': 'context-1m',
				'anthropic-version': '2023-06-01',
				authorization: 'Bearer gateway-token',
				'x-api-key': 'gateway-key',
			}),
		)
		expect(result.ok).toBe(true)
		expect(captured.value?.headers.get('x-api-key')).toBe('provider-key')
		expect(captured.value?.headers.get('authorization')).toBeNull()
		expect(captured.value?.headers.get('anthropic-beta')).toBe('context-1m')
		expect(captured.value?.headers.get('anthropic-version')).toBe('2023-06-01')
	} finally {
		if (previous === undefined) delete Bun.env.ANTHROPIC_AUTH_TOKEN
		else Bun.env.ANTHROPIC_AUTH_TOKEN = previous
	}
})

test('Anthropic SDK preserves the Messages request and OAuth headers', async () => {
	const previous = Bun.env.CLAUDEX_ANTHROPIC_ACCESS_TOKEN
	Bun.env.CLAUDEX_ANTHROPIC_ACCESS_TOKEN = 'claude-token'
	const captured: { value?: CapturedRequest } = {}
	try {
		const params: Anthropic.MessageCreateParams = {
			max_tokens: 64,
			messages: [{ content: 'Hello', role: 'user' }],
			model: 'haiku',
			stream: true,
		}
		const result = await createClaudeClient('11111111-2222-4333-8444-555555555555', {
			credential: { authToken: 'claude-token' },
			fetcher: captureResponse(captured),
		}).createMessage(
			params,
			new Headers({ 'anthropic-beta': 'context-1m', 'anthropic-version': '2023-06-01' }),
		)
		expect(result.ok).toBe(true)
		expect(captured.value?.url).toBe('https://api.anthropic.com/v1/messages')
		expect(captured.value?.headers.get('authorization')).toBe('Bearer claude-token')
		expect(captured.value?.headers.get('anthropic-beta')).toBe('context-1m,oauth-2025-04-20')
		const sent = JSON.parse(captured.value?.body ?? '')
		expect(sent.model).toBe('claude-haiku-4-5')
		expect(sent.messages[0].content).toBe('Hello')
	} finally {
		if (previous === undefined) delete Bun.env.CLAUDEX_ANTHROPIC_ACCESS_TOKEN
		else Bun.env.CLAUDEX_ANTHROPIC_ACCESS_TOKEN = previous
	}
})

test('Anthropic SDK refreshes expired Claude OAuth credentials before sending', async () => {
	const path = `/tmp/claudex-claude-provider-${crypto.randomUUID()}.json`
	const previousAuthFile = Bun.env.CLAUDEX_ANTHROPIC_AUTH_FILE
	const previousRefreshEndpoint = Bun.env.CLAUDEX_ANTHROPIC_REFRESH_TOKEN_URL_OVERRIDE
	Bun.env.CLAUDEX_ANTHROPIC_AUTH_FILE = path
	Bun.env.CLAUDEX_ANTHROPIC_REFRESH_TOKEN_URL_OVERRIDE = 'https://refresh.example.test/token'
	await Bun.write(
		path,
		JSON.stringify({
			claudeAiOauth: {
				accessToken: 'expired-token',
				expiresAt: 0,
				refreshToken: 'refresh-token',
			},
		}),
	)
	const requests: CapturedRequest[] = []
	const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = {
			body: typeof init?.body === 'string' ? init.body : '',
			headers: new Headers(init?.headers),
			url: String(input),
		}
		requests.push(request)
		if (request.url === 'https://refresh.example.test/token') {
			return Response.json({
				access_token: 'refreshed-token',
				expires_in: 3600,
				refresh_token: 'rotated-refresh-token',
			})
		}
		return new Response('event: done\ndata: [DONE]\n\n', {
			headers: { 'content-type': 'text/event-stream' },
		})
	}
	try {
		const result = await createClaudeClient('11111111-2222-4333-8444-555555555555', {
			credentialsPath: path,
			fetcher,
			refreshEndpoint: 'https://refresh.example.test/token',
		}).createMessage(
			{
				max_tokens: 64,
				messages: [{ content: 'Hello', role: 'user' }],
				model: 'haiku',
				stream: true,
			},
			new Headers(),
		)
		expect(result.ok).toBe(true)
		expect(requests.map((request) => request.url)).toEqual([
			'https://refresh.example.test/token',
			'https://api.anthropic.com/v1/messages',
		])
		expect(JSON.parse(requests[0]?.body ?? '').client_id).toBe(
			'11111111-2222-4333-8444-555555555555',
		)
		expect(requests[1]?.headers.get('authorization')).toBe('Bearer refreshed-token')
		expect(requests[1]?.headers.get('x-api-key')).toBeNull()
		const persisted = await Bun.file(path).json()
		expect(persisted.claudeAiOauth.accessToken).toBe('refreshed-token')
		expect(persisted.claudeAiOauth.refreshToken).toBe('rotated-refresh-token')
		expect((await stat(path)).mode & 0o777).toBe(0o660)
	} finally {
		if (previousAuthFile === undefined) delete Bun.env.CLAUDEX_ANTHROPIC_AUTH_FILE
		else Bun.env.CLAUDEX_ANTHROPIC_AUTH_FILE = previousAuthFile
		if (previousRefreshEndpoint === undefined) {
			delete Bun.env.CLAUDEX_ANTHROPIC_REFRESH_TOKEN_URL_OVERRIDE
		} else {
			Bun.env.CLAUDEX_ANTHROPIC_REFRESH_TOKEN_URL_OVERRIDE = previousRefreshEndpoint
		}
		await unlink(path).catch(() => undefined)
	}
})
