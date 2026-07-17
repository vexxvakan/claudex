import { chmod, mkdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, parse } from 'node:path'

import { type Result, fail, ok } from './result.ts'

const CLAUDE_CALLBACK = 'https://platform.claude.com/oauth/code/callback'
const CLAUDE_TOKEN_ENDPOINT = 'https://platform.claude.com/v1/oauth/token'
const CODEX_TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_SEARCH_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const CODEX_ID_PATTERN = /app_[A-Za-z0-9]{20,}/g
const WINDOW_SIZE = 32 * 1024

export interface ClientConfig {
	readonly claudeClientId: string
	readonly codexClientId: string
}

interface LoadOptions {
	readonly claudePath?: string
	readonly codexPath?: string
	readonly configPath?: string
}

export interface LoadedClientConfig {
	readonly config: ClientConfig
	readonly warnings: readonly string[]
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseConfig(value: unknown): Result<ClientConfig> {
	if (
		!isRecord(value) ||
		typeof value.claudeClientId !== 'string' ||
		!UUID_PATTERN.test(value.claudeClientId) ||
		typeof value.codexClientId !== 'string' ||
		!/^app_[A-Za-z0-9]{20,}$/.test(value.codexClientId)
	) {
		return fail('Claudex client configuration is invalid', 500)
	}
	return ok({
		claudeClientId: value.claudeClientId,
		codexClientId: value.codexClientId,
	})
}

function defaultConfigPath(): string {
	const home = Bun.env.HOME === undefined || Bun.env.HOME.length === 0 ? '/root' : Bun.env.HOME
	return `${home}/.claudex/config.json`
}

function readSavedConfig(path: string): Promise<ClientConfig | undefined> {
	return Bun.file(path)
		.json()
		.then((value: unknown) => {
			const parsed = parseConfig(value)
			return parsed.ok ? parsed.value : undefined
		})
		.catch(() => undefined)
}

function executablePath(name: 'claude' | 'codex', configured?: string): Promise<Result<string>> {
	const path = configured ?? Bun.which(name)
	if (path === null || path === undefined) {
		return Promise.resolve(fail(`${name} executable was not found on PATH`, 500))
	}
	return realpath(path)
		.then(ok)
		.catch((error: unknown) => fail(`Unable to resolve ${name} executable`, 500, error))
}

function findBytes(haystack: Uint8Array, needle: Uint8Array): readonly number[] {
	const offsets: number[] = []
	for (let start = 0; start <= haystack.length - needle.length; start += 1) {
		let matched = true
		for (let index = 0; index < needle.length; index += 1) {
			if (haystack[start + index] !== needle[index]) {
				matched = false
				break
			}
		}
		if (matched) offsets.push(start)
	}
	return offsets
}

function endpointOffsets(path: string, endpoint: string): Promise<Result<readonly number[]>> {
	const reader = Bun.file(path).stream().getReader()
	const needle = new TextEncoder().encode(endpoint)
	const offsets = new Set<number>()
	let carry = new Uint8Array()
	let consumed = 0

	const readNext = (): Promise<Result<readonly number[]>> =>
		reader
			.read()
			.then(({ done, value }) => {
				if (done) return ok([...offsets])
				const chunk = new Uint8Array(carry.length + value.length)
				chunk.set(carry)
				chunk.set(value, carry.length)
				const base = consumed - carry.length
				for (const offset of findBytes(chunk, needle)) offsets.add(base + offset)
				consumed += value.length
				carry = chunk.slice(Math.max(0, chunk.length - needle.length + 1))
				return readNext()
			})
			.catch((error: unknown) => fail(`Unable to scan ${path}`, 500, error))

	return readNext().finally(() => reader.releaseLock())
}

function windowsAround(path: string, endpoint: string): Promise<Result<readonly string[]>> {
	return endpointOffsets(path, endpoint).then((offsets) => {
		if (!offsets.ok) return offsets
		const file = Bun.file(path)
		return Promise.all(
			offsets.value.map((offset) => {
				const start = Math.max(0, offset - WINDOW_SIZE)
				return file.slice(start, Math.min(file.size, offset + WINDOW_SIZE)).text()
			}),
		)
			.then(ok)
			.catch((error: unknown) => fail(`Unable to inspect ${path}`, 500, error))
	})
}

function discoverClaude(path: string): Promise<Result<string>> {
	return windowsAround(path, CLAUDE_TOKEN_ENDPOINT).then((windows) => {
		if (!windows.ok) return windows
		const candidates = new Set<string>()
		for (const window of windows.value) {
			const callback = window.indexOf(CLAUDE_CALLBACK)
			if (callback < 0) continue
			const afterCallback = window.slice(
				callback + CLAUDE_CALLBACK.length,
				callback + CLAUDE_CALLBACK.length + 512,
			)
			const candidate = afterCallback.match(UUID_SEARCH_PATTERN)?.[0]
			if (candidate !== undefined) candidates.add(candidate)
		}
		return candidates.size === 1
			? ok([...candidates][0] as string)
			: fail('Claude OAuth client ID discovery was missing or ambiguous', 500)
	})
}

interface CodexTarget {
	readonly packageName: string
	readonly triple: string
}

function codexTarget(): CodexTarget | undefined {
	if ((process.platform === 'linux' || process.platform === 'android') && process.arch === 'x64') {
		return { packageName: 'codex-linux-x64', triple: 'x86_64-unknown-linux-musl' }
	}
	if (
		(process.platform === 'linux' || process.platform === 'android') &&
		process.arch === 'arm64'
	) {
		return { packageName: 'codex-linux-arm64', triple: 'aarch64-unknown-linux-musl' }
	}
	if (process.platform === 'darwin' && process.arch === 'x64') {
		return { packageName: 'codex-darwin-x64', triple: 'x86_64-apple-darwin' }
	}
	if (process.platform === 'darwin' && process.arch === 'arm64') {
		return { packageName: 'codex-darwin-arm64', triple: 'aarch64-apple-darwin' }
	}
	if (process.platform === 'win32' && process.arch === 'x64') {
		return { packageName: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' }
	}
	if (process.platform === 'win32' && process.arch === 'arm64') {
		return { packageName: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' }
	}
	return undefined
}

function codexPaths(entrypoint: string): readonly string[] {
	const paths = [entrypoint]
	const target = codexTarget()
	if (target === undefined) return paths
	let current = dirname(entrypoint)
	const root = parse(current).root
	while (current !== root) {
		if (current.endsWith(`${process.platform === 'win32' ? '\\' : '/'}node_modules`)) {
			paths.push(
				join(
					current,
					'@openai',
					target.packageName,
					'vendor',
					target.triple,
					'bin',
					process.platform === 'win32' ? 'codex.exe' : 'codex',
				),
			)
			break
		}
		current = dirname(current)
	}
	paths.push(
		join(
			dirname(entrypoint),
			'..',
			'vendor',
			target.triple,
			'bin',
			process.platform === 'win32' ? 'codex.exe' : 'codex',
		),
	)
	return [...new Set(paths)]
}

function discoverCodex(entrypoint: string): Promise<Result<string>> {
	const paths = codexPaths(entrypoint)
	const candidates = new Set<string>()
	const inspect = (index: number): Promise<Result<string>> => {
		const path = paths[index]
		if (path === undefined) {
			return Promise.resolve(
				candidates.size === 1
					? ok([...candidates][0] as string)
					: fail('Codex OAuth client ID discovery was missing or ambiguous', 500),
			)
		}
		return Bun.file(path)
			.exists()
			.then((exists) => (exists ? windowsAround(path, CODEX_TOKEN_ENDPOINT) : ok([])))
			.then((windows) => {
				if (windows.ok) {
					for (const window of windows.value) {
						for (const candidate of window.match(CODEX_ID_PATTERN) ?? []) candidates.add(candidate)
					}
				}
				return inspect(index + 1)
			})
	}
	return inspect(0)
}

function persistConfig(path: string, config: ClientConfig): Promise<Result<void>> {
	const directory = dirname(path)
	const temporary = `${path}.${process.pid}.tmp`
	return mkdir(directory, { mode: 0o700, recursive: true })
		.then(() => chmod(directory, 0o700))
		.then(() => Bun.write(temporary, `${JSON.stringify(config, null, 2)}\n`))
		.then(() => chmod(temporary, 0o600))
		.then(() => rename(temporary, path))
		.then(() => ok(undefined))
		.catch((error: unknown) =>
			unlink(temporary)
				.catch(() => undefined)
				.then(() => fail('Unable to persist Claudex client configuration', 500, error)),
		)
}

export function loadClientConfig(options: LoadOptions = {}): Promise<Result<LoadedClientConfig>> {
	const path = options.configPath ?? defaultConfigPath()
	return Promise.all([
		readSavedConfig(path),
		executablePath('claude', options.claudePath).then((resolved) =>
			resolved.ok ? discoverClaude(resolved.value) : resolved,
		),
		executablePath('codex', options.codexPath).then((resolved) =>
			resolved.ok ? discoverCodex(resolved.value) : resolved,
		),
	]).then(([saved, claude, codex]) => {
		const claudeClientId = claude.ok ? claude.value : saved?.claudeClientId
		const codexClientId = codex.ok ? codex.value : saved?.codexClientId
		if (claudeClientId === undefined || codexClientId === undefined) {
			return fail(
				'Unable to discover OAuth client IDs and no complete saved configuration exists',
				500,
			)
		}
		const config = { claudeClientId, codexClientId }
		const warnings = [
			...(claude.ok ? [] : ['Claude client ID discovery failed; using saved configuration']),
			...(codex.ok ? [] : ['Codex client ID discovery failed; using saved configuration']),
		]
		return persistConfig(path, config).then((persisted) =>
			persisted.ok ? ok({ config, warnings }) : persisted,
		)
	})
}

export { parseConfig }
