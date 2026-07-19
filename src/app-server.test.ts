import { expect, test } from 'bun:test'

import { type AppServerProcess, resolveCodexExecutable, startAppServer } from './app-server.ts'

class FakeProcess implements AppServerProcess {
	readonly #output = new TransformStream<Uint8Array, Uint8Array>()
	readonly #stderr = new TransformStream<Uint8Array, Uint8Array>()
	readonly exited: Promise<number>
	readonly stderr = this.#stderr.readable
	readonly stdout = this.#output.readable
	readonly stdin
	readonly writes: unknown[] = []
	#exit!: (code: number) => void
	readonly #writer = this.#output.writable.getWriter()

	constructor() {
		this.exited = new Promise((resolve) => {
			this.#exit = resolve
		})
		const decoder = new TextDecoder()
		this.stdin = {
			end: () => this.#exit(0),
			write: (value: string) => {
				this.writes.push(JSON.parse(value))
				const message = this.writes.at(-1) as { id?: number; method?: string }
				if (message.method === 'initialize') void this.respond(message.id, { userAgent: 'fake' })
				if (message.method === 'account/read') {
					void this.respond(message.id, { account: { type: 'chatgpt' } })
				}
				if (message.method === 'config/read') {
					void this.respond(message.id, {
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
				if (message.method === 'ping') void this.respond(message.id, { pong: true })
				return decoder.decode(new TextEncoder().encode(value)).length
			},
		}
	}

	kill(): void {
		this.#exit(1)
	}

	async respond(id: number | undefined, result: unknown): Promise<void> {
		await this.#writer.write(new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`))
	}

	async request(id: number, method: string, params: unknown): Promise<void> {
		await this.#writer.write(
			new TextEncoder().encode(`${JSON.stringify({ id, method, params })}\n`),
		)
	}
}

test('resolves the native executable from the pinned Codex package', () => {
	const result = resolveCodexExecutable()
	expect(result.ok).toBe(true)
	if (result.ok) expect(result.value).toContain('vendor/x86_64-unknown-linux-musl/bin/codex')
})

test('initializes experimental app-server and handles a suspended server request', async () => {
	const process = new FakeProcess()
	let spawnArguments: readonly string[] = []
	const started = await startAppServer({
		executable: '/fake/codex',
		spawn: (argv) => {
			spawnArguments = argv
			return process
		},
	})
	expect(started.ok).toBe(true)
	if (!started.ok) return
	expect(spawnArguments).not.toContain('web_search="disabled"')
	expect(spawnArguments).toEqual(
		expect.arrayContaining([
			'--disable',
			'apps',
			'--disable',
			'plugins',
			'--disable',
			'remote_plugin',
		]),
	)
	expect(process.writes.slice(0, 3)).toEqual([
		{
			id: 1,
			method: 'initialize',
			params: {
				capabilities: { experimentalApi: true },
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
	expect(started.value.webSearchMode).toBe('disabled')
	expect(started.value.threadIsolation).toEqual({
		mcpServers: { standalone: { enabled: false } },
		plugins: {
			'local-plugin@example': { enabled: false },
			'remote-plugin@example': { enabled: false },
		},
	})
	let resume!: (value: unknown) => void
	started.value.onRequest(
		'item/tool/call',
		() =>
			new Promise((resolve) => {
				resume = resolve
			}),
	)
	await process.request(60, 'item/tool/call', { tool: 'claude_parallel' })
	await Bun.sleep(0)
	expect(process.writes.some((value) => JSON.stringify(value).includes('"id":60'))).toBe(false)
	expect(await started.value.request<{ readonly pong: boolean }>('ping')).toEqual({ pong: true })
	resume({ contentItems: [{ text: 'done', type: 'inputText' }], success: true })
	await Bun.sleep(0)
	expect(process.writes.at(-1)).toEqual({
		id: 60,
		result: { contentItems: [{ text: 'done', type: 'inputText' }], success: true },
	})
	await started.value.close()
})
