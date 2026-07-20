import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'

import { createCredentialStore } from './anthropic/credentials.ts'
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

test('Anthropic SDK never sends the ambient Claudex loopback token upstream', async () => {
	const previous = Bun.env.ANTHROPIC_AUTH_TOKEN
	Bun.env.ANTHROPIC_AUTH_TOKEN = 'local'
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
	const captured: { value?: CapturedRequest } = {}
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
})

test('Anthropic SDK refreshes expired Claude OAuth credentials before sending', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'claudex-provider-'))
	const path = join(directory, '.credentials.json')
	const credentialStore = createCredentialStore({
		kind: 'file',
		lockPath: join(directory, '.storage-write.lock'),
		path,
	})
	await writeFile(
		path,
		JSON.stringify({
			claudeAiOauth: {
				accessToken: 'expired-token',
				expiresAt: 0,
				refreshToken: 'refresh-token',
			},
		}),
		{ mode: 0o600 },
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
			credentialStore,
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
		expect((await stat(path)).mode & 0o777).toBe(0o600)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('Anthropic SDK keeps a credential rotated while refresh is in flight', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'claudex-provider-race-'))
	const path = join(directory, '.credentials.json')
	const lockPath = join(directory, '.storage-write.lock')
	const credentialStore = createCredentialStore({ kind: 'file', lockPath, path })
	await writeFile(
		path,
		JSON.stringify({
			claudeAiOauth: {
				accessToken: 'expired-token',
				expiresAt: 0,
				refreshToken: 'original-refresh-token',
			},
		}),
		{ mode: 0o600 },
	)
	const requests: CapturedRequest[] = []
	const newer = {
		claudeAiOauth: {
			accessToken: 'newer-access-token',
			expiresAt: Date.now() + 3_600_000,
			refreshToken: 'newer-refresh-token',
		},
	}
	const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = {
			body: typeof init?.body === 'string' ? init.body : '',
			headers: new Headers(init?.headers),
			url: String(input),
		}
		requests.push(request)
		if (request.url === 'https://refresh.example.test/token') {
			await writeFile(path, JSON.stringify(newer), { mode: 0o600 })
			return Response.json({
				access_token: 'stale-refreshed-token',
				expires_in: 3600,
				refresh_token: 'stale-rotated-refresh-token',
			})
		}
		return new Response('event: done\ndata: [DONE]\n\n', {
			headers: { 'content-type': 'text/event-stream' },
		})
	}
	try {
		const result = await createClaudeClient('11111111-2222-4333-8444-555555555555', {
			credentialStore,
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
		expect(requests[1]?.headers.get('authorization')).toBe('Bearer newer-access-token')
		expect(await Bun.file(path).json()).toEqual(newer)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})
