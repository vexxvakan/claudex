import { access } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'bun:test'
import type { JsonValue } from '../../../generated/app-server/serde_json/JsonValue.ts'

import { createAppServerClient } from './client.ts'
import { parseDiagnostic } from './diagnostics.ts'
import { resolveCodexExecutable } from './executable.ts'
import type { AppServerProcess } from './process.ts'

const encode = (value: unknown): Uint8Array =>
	new TextEncoder().encode(`${JSON.stringify(value)}\n`)

const decodeString = (value: unknown): string => {
	if (typeof value !== 'string') throw new Error('invalid string response')
	return value
}

interface FakeProcess extends AppServerProcess {
	flushCount: number
	readonly notify: (method: string, params: unknown) => Promise<void>
	readonly request: (id: number, method: string, params: unknown) => Promise<void>
	readonly respond: (id: number | undefined, result: unknown) => Promise<void>
	readonly writes: unknown[]
}

const createFakeProcess = (): FakeProcess => {
	const output = new TransformStream<Uint8Array, Uint8Array>()
	const stderr = new TransformStream<Uint8Array, Uint8Array>()
	const writer = output.writable.getWriter()
	const writes: unknown[] = []
	let exit!: (code: number) => void
	const exited = new Promise<number>((resolve) => {
		exit = resolve
	})
	const respond = async (id: number | undefined, result: unknown): Promise<void> => {
		await writer.write(encode({ id, result }))
	}
	const fake: FakeProcess = {
		exited,
		flushCount: 0,
		stderr: stderr.readable,
		stdout: output.readable,
		writes,
		kill: () => exit(1),
		notify: async (method, params) => writer.write(encode({ method, params })),
		request: async (id, method, params) => writer.write(encode({ id, method, params })),
		respond,
		stdin: {
			end: () => exit(0),
			flush: () => {
				fake.flushCount += 1
				return 0
			},
			write: (value) => {
				writes.push(JSON.parse(value))
				const message = writes.at(-1) as { id?: number; method?: string }
				if (message.method === 'initialize') void respond(message.id, { userAgent: 'fake' })
				if (message.method === 'account/read') {
					void respond(message.id, { account: { type: 'chatgpt' } })
				}
				if (message.method === 'config/read') {
					void respond(message.id, {
						config: {
							mcp_servers: { standalone: { command: 'server' } },
							plugins: {
								'local-plugin@example': { enabled: true },
								'remote-plugin@example': { enabled: false },
							},
							web_search: 'disabled',
						},
					})
				}
				if (message.method === 'thread/unsubscribe') void respond(message.id, { pong: true })
				return value.length
			},
		},
	}
	return fake
}

const modelCatalog = {
	models: ['sol', 'terra', 'luna'].map((tier) => ({
		context_window: 272_000,
		max_context_window: 1_050_000,
		slug: `gpt-5.6-${tier}`,
	})),
}

test('resolves the native executable from the pinned Codex package', () => {
	const result = resolveCodexExecutable()
	const targets: Readonly<Record<string, string>> = {
		'darwin-arm64': 'aarch64-apple-darwin',
		'darwin-x64': 'x86_64-apple-darwin',
		'linux-arm64': 'aarch64-unknown-linux-musl',
		'linux-x64': 'x86_64-unknown-linux-musl',
		'win32-x64': 'x86_64-pc-windows-msvc',
	}
	const target = targets[`${process.platform}-${process.arch}`]
	expect(result.ok).toBe(true)
	expect(target).toBeDefined()
	if (result.ok && target !== undefined) {
		expect(result.value).toContain(
			join('vendor', target, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex'),
		)
	}
})

const forkError =
	'Full-history forked agents inherit the parent agent type, model, and reasoning effort; omit agent_type, model, and reasoning_effort, or spawn without a full-history fork.'
const codexLog = (
	level: string,
	fields: Readonly<Record<string, string>>,
	target: string,
): string => JSON.stringify({ fields, level, target })

test.each([
	[
		codexLog('ERROR', { error: forkError, input: 'private prompt' }, 'codex_core::tools::router'),
		{ level: 'error', message: forkError, target: 'codex_core::tools::router' },
	],
	[
		codexLog(
			'WARN',
			{ message: 'Model personality requested', token: 'private' },
			'codex_protocol::openai_models',
		),
		{
			level: 'warning',
			message: 'Model personality requested',
			target: 'codex_protocol::openai_models',
		},
	],
	[
		codexLog(
			'ERROR',
			{
				error:
					'failed Authorization: Bearer private token=private at /root/private/file with "prompt"',
			},
			'codex_core::tools::router',
		),
		{
			level: 'error',
			message:
				'failed Authorization: [redacted] token=[redacted] at /root/private/file with "prompt"',
			target: 'codex_core::tools::router',
		},
	],
	[
		codexLog(
			'ERROR',
			{
				error:
					'{"type":"invalid_request_error","code":400,"error":{"type":"model_not_found","message":"The requested model does not exist"}}',
			},
			'codex_core::client',
		),
		{
			level: 'error',
			message:
				'{"type":"invalid_request_error","code":400,"error":{"type":"model_not_found","message":"The requested model does not exist"}}',
			target: 'codex_core::client',
		},
	],
	[
		codexLog(
			'ERROR',
			{
				error:
					'{"type":"invalid_request_error","code":401,"input_tokens":12,"error":{"message":"Unauthorized","token":"private"}}',
			},
			'codex_core::client',
		),
		{
			level: 'error',
			message:
				'{"type":"invalid_request_error","code":401,"input_tokens":12,"error":{"message":"Unauthorized","token":"[redacted]"}}',
			target: 'codex_core::client',
		},
	],
	[
		'private prompt token=private',
		{
			level: 'error',
			message: 'private prompt token=[redacted]',
			target: 'unknown',
		},
	],
	[
		`2026-07-19T10:17:43.813702591Z ERROR codex_core::tools::router: error=${forkError}`,
		{
			level: 'error',
			message: `2026-07-19T10:17:43.813702591Z ERROR codex_core::tools::router: error=${forkError}`,
			target: 'unknown',
		},
	],
] as const)('returns safe Codex stderr details with their severity', (line, expected) => {
	expect(parseDiagnostic(line)).toEqual(expected)
})

test('initializes experimental app-server and handles a suspended server request', async () => {
	const process = createFakeProcess()
	let spawnArguments: readonly string[] = []
	let spawnEnvironment: Readonly<Record<string, string | undefined>> = {}
	let catalogPath = ''
	let spawnCount = 0
	let writtenCatalog!: {
		models: { context_window: number; max_context_window: number; slug: string }[]
	}
	const started = await createAppServerClient({
		executable: '/fake/codex',
		spawn: (argv, environment) => {
			spawnCount += 1
			spawnArguments = argv
			spawnEnvironment = environment
			const catalogConfig = argv.find((argument) => argument.startsWith('model_catalog_json='))
			catalogPath = JSON.parse(catalogConfig?.slice('model_catalog_json='.length) ?? 'null')
			writtenCatalog = JSON.parse(readFileSync(catalogPath, 'utf8'))
			return process
		},
	})
	expect(started.ok).toBe(true)
	if (!started.ok) return
	expect(spawnCount).toBe(1)
	expect(spawnArguments.slice(0, 3)).toEqual(['/fake/codex', 'app-server', '--stdio'])
	expect(process.flushCount).toBe(process.writes.length)
	expect(spawnEnvironment.LOG_FORMAT).toBe('json')
	expect(spawnArguments).not.toContain('web_search="disabled"')
	const patchedModels = writtenCatalog.models.filter((model) => model.slug.startsWith('gpt-5.6-'))
	expect(
		patchedModels.every(
			(model) => model.context_window === 272_000 && model.max_context_window === 1_050_000,
		),
	).toBe(true)
	await access(catalogPath)
	expect(spawnArguments).toEqual(
		expect.arrayContaining([
			'--disable',
			'apps',
			'--disable',
			'plugins',
			'--disable',
			'remote_plugin',
			'--disable',
			'multi_agent',
			'--disable',
			'multi_agent_v2',
		]),
	)
	expect(process.writes.slice(0, 3)).toEqual([
		{
			id: 1,
			method: 'initialize',
			params: {
				capabilities: { experimentalApi: true, requestAttestation: false },
				clientInfo: { name: 'claudex', title: 'Claudex', version: '0.1.0' },
			},
		},
		{ method: 'initialized' },
		{ id: 2, method: 'account/read', params: { refreshToken: false } },
	])
	expect(process.writes[3]).toEqual({
		id: 3,
		method: 'config/read',
		params: { cwd: globalThis.process.cwd(), includeLayers: false },
	})
	expect(started.value.getConfig().webSearchMode).toBe('disabled')
	expect(started.value.getConfig().threadIsolation).toEqual({
		mcpServers: { standalone: { enabled: false } },
		plugins: {
			'local-plugin@example': { enabled: false },
			'remote-plugin@example': { enabled: false },
		},
	})
	let resume!: (value: JsonValue | PromiseLike<JsonValue>) => void
	const stop = started.value.onRequest(
		'item/tool/call',
		() =>
			new Promise((resolve) => {
				resume = resolve
			}),
	)
	await process.request(60, 'item/tool/call', { tool: 'claude_parallel' })
	await Bun.sleep(0)
	expect(process.writes.some((value) => JSON.stringify(value).includes('"id":60'))).toBe(false)
	expect(
		await started.value.request(
			{ method: 'thread/unsubscribe', params: { threadId: 'thread-1' } },
			(value) => {
				if (
					typeof value !== 'object' ||
					value === null ||
					!('pong' in value) ||
					value.pong !== true
				) {
					throw new Error('invalid pong')
				}
				return { pong: true }
			},
		),
	).toEqual({ pong: true })
	resume({ contentItems: [{ text: 'done', type: 'inputText' }], success: true })
	await Bun.sleep(0)
	expect(process.writes.at(-1)).toEqual({
		id: 60,
		result: { contentItems: [{ text: 'done', type: 'inputText' }], success: true },
	})
	stop()
	started.value.onRequest('item/tool/call', () => {
		throw new Error('unregistered_tool')
	})
	await process.request(61, 'item/tool/call', { tool: 'private' })
	await Bun.sleep(0)
	expect(process.writes.at(-1)).toEqual({
		error: {
			code: -32603,
			data: { message: 'unregistered_tool', reason: 'client_tool_exception' },
			message: 'Client tool failed',
		},
		id: 61,
	})
	await started.value.close()
	await expect(access(catalogPath)).rejects.toThrow()
})

test('correlates out-of-order responses and dispatches notifications and unknown methods', async () => {
	const process = createFakeProcess()
	const started = await createAppServerClient({
		executable: '/fake/codex',
		modelCatalog,
		spawn: () => process,
	})
	expect(started.ok).toBe(true)
	if (!started.ok) return

	const first = started.value.request(
		{ method: 'thread/compact/start', params: { threadId: 'thread-1' } },
		decodeString,
	)
	const second = started.value.request(
		{ method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-1' } },
		decodeString,
	)
	const firstWrite = process.writes.at(-2) as { id: number }
	const secondWrite = process.writes.at(-1) as { id: number }
	await process.respond(secondWrite.id, 'second-response')
	await process.respond(firstWrite.id, 'first-response')
	expect(await Promise.all([first, second])).toEqual(['first-response', 'second-response'])

	let notification: unknown
	const unsubscribe = started.value.onNotification('item/agentMessage/delta', (message) => {
		notification = message
	})
	await process.notify('item/agentMessage/delta', {
		delta: 'done',
		itemId: 'item-1',
		threadId: 'thread-1',
		turnId: 'turn-1',
	})
	await Bun.sleep(0)
	expect(notification).toEqual({
		method: 'item/agentMessage/delta',
		params: {
			delta: 'done',
			itemId: 'item-1',
			threadId: 'thread-1',
			turnId: 'turn-1',
		},
	})
	unsubscribe()

	await process.request(72, 'unknown/method', { private: true })
	await Bun.sleep(0)
	expect(process.writes.at(-1)).toEqual({
		error: { code: -32601, message: 'Method not found' },
		id: 72,
	})
	await started.value.close()
})

test('rejects pending requests when the app-server process exits', async () => {
	const process = createFakeProcess()
	let unexpectedExit: number | undefined
	const started = await createAppServerClient({
		executable: '/fake/codex',
		modelCatalog,
		onExit: (code) => {
			unexpectedExit = code
		},
		spawn: () => process,
	})
	expect(started.ok).toBe(true)
	if (!started.ok) return

	const pending = started.value.request(
		{ method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-1' } },
		() => undefined,
	)
	process.kill()
	const outcome = await Promise.race([
		pending.then(
			() => 'resolved',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		),
		Bun.sleep(100).then(() => 'timed out'),
	])
	expect(outcome).toBe('Codex app-server exited')
	expect(await started.value.exited).toBe(1)
	expect(unexpectedExit).toBe(1)
	await expect(
		started.value.request(
			{ method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-1' } },
			() => undefined,
		),
	).rejects.toThrow('Codex app-server is closed')
})
