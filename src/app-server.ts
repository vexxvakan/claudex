import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import { patchModelCatalog } from './model-catalog.ts'
import type { RuntimeLogLevel } from './runtime/log.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

type JsonRpcId = number | string
type NotificationHandler = (params: unknown) => void
type RequestHandler = (params: unknown) => unknown | Promise<unknown>
export type WebSearchMode = 'cached' | 'disabled' | 'indexed' | 'live'

export function isWebSearchEnabled(mode: WebSearchMode | undefined): boolean {
	return mode === 'cached' || mode === 'indexed' || mode === 'live'
}

interface JsonRpcError {
	readonly code: number
	readonly message: string
}

interface PendingRequest {
	readonly reject: (error: Error) => void
	readonly resolve: (value: unknown) => void
}

export interface AppServerProcess {
	readonly exited: Promise<number>
	readonly stderr: ReadableStream<Uint8Array> | number | null
	readonly stdout: ReadableStream<Uint8Array>
	readonly stdin: {
		end(): void
		write(value: string): number
	}
	kill(signal?: number | NodeJS.Signals): void
}

export interface AppServerDiagnostic {
	readonly level: RuntimeLogLevel
	readonly message: string
	readonly target: string
}

export interface AppServerOptions {
	readonly executable?: string
	readonly modelCatalog?: unknown
	readonly spawn?: (
		command: readonly string[],
		environment: Readonly<Record<string, string | undefined>>,
	) => AppServerProcess
	readonly onExit?: (code: number) => void
	readonly onStderr?: (diagnostic: AppServerDiagnostic) => void
}

interface PreparedModelCatalog {
	readonly path: string
	remove(): Promise<void>
}

export interface AppServerClient {
	readonly exited: Promise<number>
	readonly threadIsolation: ThreadIsolation
	readonly webSearchMode: WebSearchMode | undefined
	close(): Promise<void>
	notify(method: string, params?: unknown): void
	onNotification(method: string, handler: NotificationHandler): () => void
	onRequest(method: string, handler: RequestHandler): () => void
	refreshConfig(cwd: string): Promise<void>
	request<T>(method: string, params?: unknown): Promise<T>
}

export interface ThreadIsolation {
	readonly mcpServers: Readonly<Record<string, { readonly enabled: false }>>
	readonly plugins: Readonly<Record<string, { readonly enabled: false }>>
}

function platformPackage(): { readonly name: string; readonly triple: string } | undefined {
	const key = `${process.platform}-${process.arch}`
	const targets: Record<string, { readonly name: string; readonly triple: string }> = {
		'darwin-arm64': {
			name: '@openai/codex-darwin-arm64',
			triple: 'aarch64-apple-darwin',
		},
		'darwin-x64': {
			name: '@openai/codex-darwin-x64',
			triple: 'x86_64-apple-darwin',
		},
		'linux-arm64': {
			name: '@openai/codex-linux-arm64',
			triple: 'aarch64-unknown-linux-musl',
		},
		'linux-x64': {
			name: '@openai/codex-linux-x64',
			triple: 'x86_64-unknown-linux-musl',
		},
		'win32-arm64': {
			name: '@openai/codex-win32-arm64',
			triple: 'aarch64-pc-windows-msvc',
		},
		'win32-x64': {
			name: '@openai/codex-win32-x64',
			triple: 'x86_64-pc-windows-msvc',
		},
	}
	return targets[key]
}

export function resolveCodexExecutable(): Result<string> {
	const sidecar = join(
		dirname(process.execPath),
		process.platform === 'win32' ? 'codex.exe' : 'codex',
	)
	if (basename(process.execPath).startsWith('claudex') && Bun.file(sidecar).size > 0) {
		return ok(sidecar)
	}
	const target = platformPackage()
	if (target === undefined)
		return fail(`Codex does not support ${process.platform}-${process.arch}`)
	try {
		const require = createRequire(import.meta.url)
		const manifest = require.resolve(`${target.name}/package.json`)
		return ok(
			join(
				dirname(manifest),
				'vendor',
				target.triple,
				'bin',
				process.platform === 'win32' ? 'codex.exe' : 'codex',
			),
		)
	} catch (error) {
		return fail('Bundled Codex executable is unavailable', 500, error)
	}
}

function defaultSpawn(
	command: readonly string[],
	environment: Readonly<Record<string, string | undefined>>,
): AppServerProcess {
	return Bun.spawn({
		cmd: [...command],
		env: { ...environment },
		stderr: 'pipe',
		stdin: 'pipe',
		stdout: 'pipe',
	}) as AppServerProcess
}

const sensitiveField =
	/^(?:authorization|api[_-]?key|cookie|token|(?:access|auth|bearer|id|refresh|session)[_-]?token|secret|client[_-]?secret|password)$/i

function redactText(value: string): string {
	return value
		.replace(/\s+/g, ' ')
		.replace(
			/((?:authorization|api[_-]?key|cookie|token|secret|password)\s*[:=]\s*)(?:Bearer\s+)?\S+/gi,
			'$1[redacted]',
		)
		.replace(/\b[A-Za-z0-9_-]{24,}(?:\.[A-Za-z0-9_-]{16,}){0,2}\b/g, '[redacted]')
		.trim()
}

function redactJson(value: unknown, field?: string): unknown {
	if (field !== undefined && sensitiveField.test(field)) return '[redacted]'
	if (typeof value === 'string') return redactText(value)
	if (Array.isArray(value)) return value.map((item) => redactJson(item))
	if (!isRecord(value)) return value
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, redactJson(item, key)]),
	)
}

export function redactDiagnostic(value: string): string {
	const compact = stripVTControlCharacters(value).replace(/\s+/g, ' ').trim()
	let redacted = redactText(compact)
	try {
		const parsed: unknown = JSON.parse(compact)
		if (Array.isArray(parsed) || isRecord(parsed)) redacted = JSON.stringify(redactJson(parsed))
	} catch {
		// Plain stderr diagnostics are sanitized as text.
	}
	return redacted.length > 500 ? `${redacted.slice(0, 497)}...` : redacted
}

function rawDiagnostic(line: string): AppServerDiagnostic {
	const message = redactDiagnostic(line)
	return {
		level: 'error',
		message: message.length > 0 ? message : 'Codex emitted an empty stderr diagnostic',
		target: 'unknown',
	}
}

export function parseDiagnostic(line: string): AppServerDiagnostic {
	let value: unknown
	try {
		value = JSON.parse(line)
	} catch {
		return rawDiagnostic(line)
	}
	if (!isRecord(value) || !isRecord(value.fields)) return rawDiagnostic(line)
	const message =
		typeof value.fields.error === 'string'
			? value.fields.error
			: typeof value.fields.message === 'string'
				? value.fields.message
				: undefined
	if (message === undefined) return rawDiagnostic(line)
	const redacted = redactDiagnostic(message)
	return {
		level:
			value.level === 'ERROR'
				? 'error'
				: value.level === 'WARN'
					? 'warning'
					: value.level === 'INFO' || value.level === 'DEBUG' || value.level === 'TRACE'
						? 'info'
						: 'error',
		message: redacted.length > 0 ? redacted : 'Codex emitted an empty stderr diagnostic',
		target: typeof value.target === 'string' ? redactDiagnostic(value.target) : 'unknown',
	}
}

function parseError(value: unknown): JsonRpcError | undefined {
	if (!isRecord(value) || typeof value.code !== 'number' || typeof value.message !== 'string') {
		return undefined
	}
	return { code: value.code, message: value.message }
}

class Connection implements AppServerClient {
	readonly exited: Promise<number>
	threadIsolation: ThreadIsolation = { mcpServers: {}, plugins: {} }
	webSearchMode: WebSearchMode | undefined
	readonly #notifications = new Map<string, Set<NotificationHandler>>()
	readonly #pending = new Map<JsonRpcId, PendingRequest>()
	readonly #process: AppServerProcess
	readonly #removeModelCatalog: () => Promise<void>
	readonly #requests = new Map<string, RequestHandler>()
	#closed = false
	#nextId = 1

	constructor(
		process: AppServerProcess,
		options: AppServerOptions,
		removeModelCatalog: () => Promise<void>,
	) {
		this.#process = process
		this.#removeModelCatalog = removeModelCatalog
		this.exited = process.exited.then(async (code) => {
			const expected = this.#closed
			this.#closed = true
			for (const pending of this.#pending.values()) {
				pending.reject(new Error('Codex app-server exited'))
			}
			this.#pending.clear()
			await removeModelCatalog()
			if (!expected) options.onExit?.(code)
			return code
		})
		void this.#readStdout()
		if (process.stderr instanceof ReadableStream) {
			void this.#readLines(process.stderr, (line) => options.onStderr?.(parseDiagnostic(line)))
		}
	}

	request<T>(method: string, params?: unknown): Promise<T> {
		if (this.#closed) return Promise.reject(new Error('Codex app-server is closed'))
		const id = this.#nextId
		this.#nextId += 1
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, {
				reject,
				resolve: (value) => resolve(value as T),
			})
			this.#write({ id, method, ...(params === undefined ? {} : { params }) })
		})
	}

	notify(method: string, params?: unknown): void {
		this.#write({ method, ...(params === undefined ? {} : { params }) })
	}

	onNotification(method: string, handler: NotificationHandler): () => void {
		const handlers = this.#notifications.get(method) ?? new Set()
		handlers.add(handler)
		this.#notifications.set(method, handlers)
		return () => handlers.delete(handler)
	}

	onRequest(method: string, handler: RequestHandler): () => void {
		if (this.#requests.has(method)) throw new Error(`Handler already registered for ${method}`)
		this.#requests.set(method, handler)
		return () => this.#requests.delete(method)
	}

	async refreshConfig(cwd: string): Promise<void> {
		const config = await this.request<unknown>('config/read', {
			cwd,
			includeLayers: false,
		})
		if (!isRecord(config) || !isRecord(config.config)) {
			throw new Error('Invalid Codex config response')
		}
		const webSearchMode = config.config.web_search
		if (
			webSearchMode !== null &&
			webSearchMode !== undefined &&
			webSearchMode !== 'cached' &&
			webSearchMode !== 'disabled' &&
			webSearchMode !== 'indexed' &&
			webSearchMode !== 'live'
		) {
			throw new Error('Invalid Codex web search mode')
		}
		this.webSearchMode = webSearchMode ?? undefined
		this.threadIsolation = {
			mcpServers: disabledEntries(config.config.mcp_servers),
			plugins: disabledEntries(config.config.plugins),
		}
	}

	async close(): Promise<void> {
		if (this.#closed) return
		this.#closed = true
		await this.#removeModelCatalog()
		this.#process.stdin.end()
		const code = await Promise.race([
			this.exited,
			Bun.sleep(2_000).then(() => {
				this.#process.kill()
				return this.exited
			}),
		])
		await code
	}

	#write(value: unknown): void {
		if (this.#closed) throw new Error('Codex app-server is closed')
		this.#process.stdin.write(`${JSON.stringify(value)}\n`)
	}

	async #readLines(
		stream: ReadableStream<Uint8Array>,
		handle: (line: string) => void | Promise<void>,
	): Promise<void> {
		const reader = stream.getReader()
		const decoder = new TextDecoder()
		let buffer = ''
		try {
			while (true) {
				// Stream framing is ordered; reading or handling lines in parallel would corrupt JSON-RPC.
				// oxlint-disable-next-line no-await-in-loop
				const { done, value } = await reader.read()
				buffer += decoder.decode(value, { stream: !done })
				let newline = buffer.indexOf('\n')
				while (newline >= 0) {
					const line = buffer.slice(0, newline).trim()
					buffer = buffer.slice(newline + 1)
					if (line.length > 0) {
						// oxlint-disable-next-line no-await-in-loop
						await handle(line)
					}
					newline = buffer.indexOf('\n')
				}
				if (done) {
					if (buffer.trim().length > 0) {
						// oxlint-disable-next-line no-await-in-loop
						await handle(buffer.trim())
					}
					return
				}
			}
		} finally {
			reader.releaseLock()
		}
	}

	async #readStdout(): Promise<void> {
		try {
			await this.#readLines(this.#process.stdout, (line) => this.#handleLine(line))
		} catch {
			if (!this.#closed) this.#process.kill()
		}
	}

	#handleLine(line: string): void {
		const message: unknown = JSON.parse(line)
		if (!isRecord(message)) throw new Error('Invalid JSON-RPC message')
		if ('id' in message && ('result' in message || 'error' in message) && !('method' in message)) {
			const id = message.id
			if (typeof id !== 'number' && typeof id !== 'string') {
				throw new Error('Invalid JSON-RPC response id')
			}
			const pending = this.#pending.get(id)
			if (pending === undefined) throw new Error('Unknown JSON-RPC response id')
			this.#pending.delete(id)
			const error = parseError(message.error)
			if (error !== undefined) {
				pending.reject(
					new Error(`Codex app-server request failed (${error.code}): ${error.message}`),
				)
			} else {
				pending.resolve(message.result)
			}
			return
		}
		if (typeof message.method !== 'string') throw new Error('Invalid JSON-RPC method')
		if ('id' in message) {
			const id = message.id
			if (typeof id !== 'number' && typeof id !== 'string') {
				throw new Error('Invalid JSON-RPC request id')
			}
			const handler = this.#requests.get(message.method)
			if (handler === undefined) {
				this.#write({
					error: { code: -32601, message: 'Method not found' },
					id,
				})
				return
			}
			void Promise.resolve()
				.then(() => handler(message.params))
				.then((result) => this.#write({ id, result }))
				.catch(() => {
					this.#write({
						error: { code: -32603, message: 'Client tool failed' },
						id,
					})
				})
			return
		}
		for (const handler of this.#notifications.get(message.method) ?? []) {
			handler(message.params)
		}
	}
}

function disabledEntries(value: unknown): Readonly<Record<string, { readonly enabled: false }>> {
	if (!isRecord(value)) return {}
	return Object.fromEntries(Object.keys(value).map((name) => [name, { enabled: false }]))
}

async function loadModelCatalog(executable: string): Promise<Result<unknown>> {
	try {
		const process = Bun.spawn({
			cmd: [executable, 'debug', 'models'],
			env: { ...Bun.env, LOG_FORMAT: 'json' },
			stderr: 'pipe',
			stdin: 'ignore',
			stdout: 'pipe',
		})
		const [code, stdout, stderr] = await Promise.all([
			process.exited,
			new Response(process.stdout).text(),
			new Response(process.stderr).text(),
		])
		if (code !== 0) {
			const diagnostic = redactDiagnostic(stderr)
			return fail(
				diagnostic.length === 0
					? 'Unable to read the Codex model catalog'
					: `Unable to read the Codex model catalog: ${diagnostic}`,
				502,
			)
		}
		return ok(JSON.parse(stdout) as unknown)
	} catch (error) {
		return fail('Unable to read the Codex model catalog', 502, error)
	}
}

async function prepareModelCatalog(
	executable: string,
	value: unknown | undefined,
): Promise<Result<PreparedModelCatalog>> {
	const loaded = value === undefined ? await loadModelCatalog(executable) : ok(value)
	if (!loaded.ok) return loaded
	const patched = patchModelCatalog(loaded.value)
	if (!patched.ok) return patched
	let directory: string | undefined
	try {
		directory = await mkdtemp(join(tmpdir(), 'claudex-model-catalog-'))
		const createdDirectory = directory
		const path = join(createdDirectory, 'models.json')
		await writeFile(path, JSON.stringify(patched.value), { flag: 'wx', mode: 0o600 })
		return ok({
			path,
			remove: () => rm(createdDirectory, { force: true, recursive: true }),
		})
	} catch (error) {
		if (directory !== undefined) await rm(directory, { force: true, recursive: true })
		return fail('Unable to prepare the Codex model catalog', 502, error)
	}
}

export async function startAppServer(
	options: AppServerOptions = {},
): Promise<Result<AppServerClient>> {
	const resolved =
		options.executable === undefined ? resolveCodexExecutable() : ok(options.executable)
	if (!resolved.ok) return resolved
	const catalog = await prepareModelCatalog(resolved.value, options.modelCatalog)
	if (!catalog.ok) return catalog
	const command = [
		resolved.value,
		'app-server',
		'--stdio',
		'-c',
		'analytics.enabled=false',
		'-c',
		'project_doc_max_bytes=0',
		'-c',
		`model_catalog_json=${JSON.stringify(catalog.value.path)}`,
		'--disable',
		'shell_tool',
		'--disable',
		'unified_exec',
		'--disable',
		'apply_patch_freeform',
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
	]
	let process: AppServerProcess
	try {
		process = (options.spawn ?? defaultSpawn)(command, { ...Bun.env, LOG_FORMAT: 'json' })
	} catch (error) {
		await catalog.value.remove()
		return fail('Unable to start Codex app-server', 502, error)
	}
	const client = new Connection(process, options, catalog.value.remove)
	try {
		await client.request('initialize', {
			capabilities: { experimentalApi: true },
			clientInfo: { name: 'claudex', title: 'Claudex', version: '0.1.0' },
		})
		client.notify('initialized')
		const account = await client.request<{ readonly account: unknown }>('account/read', {
			refreshToken: false,
		})
		if (!isRecord(account) || account.account === null || account.account === undefined) {
			await client.close()
			return fail('Codex app-server has no authenticated account', 401)
		}
		await client.refreshConfig(globalThis.process.cwd())
		return ok(client)
	} catch (error) {
		await client.close().catch(() => undefined)
		return fail('Unable to initialize Codex app-server', 502, error)
	}
}
