import { unlink } from 'node:fs/promises'

import type Anthropic from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'
import type OpenAI from 'openai'

import { createClaudeClient } from './claude.ts'
import { createCodexClient } from './auth.ts'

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

const codexRequest: OpenAI.Responses.ResponseCreateParamsStreaming = {
	include: [],
	input: [{ content: [{ text: 'Hello', type: 'input_text' }], role: 'user' }],
	instructions: '',
	model: 'gpt-5.6-luna',
	parallel_tool_calls: true,
	reasoning: { effort: 'low', summary: 'concise' },
	store: false,
	stream: true,
	tool_choice: 'auto',
}

test('OpenAI SDK sends a typed Responses request through Codex auth', async () => {
	const path = `/tmp/claudex-provider-${crypto.randomUUID()}.json`
	const previous = Bun.env.CODEX_AUTH_FILE
	Bun.env.CODEX_AUTH_FILE = path
	await Bun.write(
		path,
		JSON.stringify({
			tokens: { access_token: 'codex-token', account_id: 'account-id' },
		}),
	)
	const captured: { value?: CapturedRequest } = {}
	try {
		const result = await createCodexClient(
			'app_test-client-id-000000',
			captureResponse(captured),
		).createResponse(codexRequest)
		expect(result.ok).toBe(true)
		expect(captured.value?.url).toBe('https://chatgpt.com/backend-api/codex/responses')
		expect(captured.value?.headers.get('authorization')).toBe('Bearer codex-token')
		expect(captured.value?.headers.get('chatgpt-account-id')).toBe('account-id')
		expect(JSON.parse(captured.value?.body ?? '').model).toBe('gpt-5.6-luna')
	} finally {
		if (previous === undefined) delete Bun.env.CODEX_AUTH_FILE
		else Bun.env.CODEX_AUTH_FILE = previous
		await unlink(path).catch(() => undefined)
	}
})

test('OpenAI SDK refreshes Codex OAuth with the discovered client ID', async () => {
	const path = `/tmp/claudex-codex-provider-${crypto.randomUUID()}.json`
	const previousAuthFile = Bun.env.CODEX_AUTH_FILE
	const previousRefreshEndpoint = Bun.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE
	Bun.env.CODEX_AUTH_FILE = path
	Bun.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = 'https://refresh.example.test/token'
	const expiredPayload = btoa(JSON.stringify({ exp: 0 })).replaceAll('=', '')
	await Bun.write(
		path,
		JSON.stringify({
			tokens: {
				access_token: `header.${expiredPayload}.signature`,
				account_id: 'account-id',
				refresh_token: 'refresh-token',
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
				refresh_token: 'rotated-refresh-token',
			})
		}
		return new Response('event: done\ndata: [DONE]\n\n', {
			headers: { 'content-type': 'text/event-stream' },
		})
	}

	try {
		const result = await createCodexClient('app_discovered-client-id', fetcher).createResponse(
			codexRequest,
		)
		expect(result.ok).toBe(true)
		expect(requests.map((request) => request.url)).toEqual([
			'https://refresh.example.test/token',
			'https://chatgpt.com/backend-api/codex/responses',
		])
		expect(JSON.parse(requests[0]?.body ?? '').client_id).toBe('app_discovered-client-id')
	} finally {
		if (previousAuthFile === undefined) delete Bun.env.CODEX_AUTH_FILE
		else Bun.env.CODEX_AUTH_FILE = previousAuthFile
		if (previousRefreshEndpoint === undefined) delete Bun.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE
		else Bun.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = previousRefreshEndpoint
		await unlink(path).catch(() => undefined)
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
		const result = await createClaudeClient(
			'11111111-2222-4333-8444-555555555555',
			captureResponse(captured),
		).createMessage(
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
		const result = await createClaudeClient(
			'11111111-2222-4333-8444-555555555555',
			fetcher,
		).createMessage(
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
		const persisted = await Bun.file(path).json()
		expect(persisted.claudeAiOauth.accessToken).toBe('refreshed-token')
		expect(persisted.claudeAiOauth.refreshToken).toBe('rotated-refresh-token')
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
