import { realpath } from 'node:fs/promises'

import { type Result, fail, ok } from '../shared/result.ts'
import { isRecord, nonEmpty } from '../shared/value.ts'
import { writePrivateJson } from './private-file.ts'

const CLAUDE_CALLBACK = 'https://platform.claude.com/oauth/code/callback'
const CLAUDE_TOKEN_ENDPOINT = 'https://platform.claude.com/v1/oauth/token'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_SEARCH_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const WINDOW_SIZE = 32 * 1024

export interface ClientConfig {
	readonly claudeClientId: string
}

interface LoadOptions {
	readonly claudePath?: string
	readonly configPath?: string
}

export interface LoadedClientConfig {
	readonly config: ClientConfig
	readonly warnings: readonly string[]
}

export const parseConfig = (value: unknown): Result<ClientConfig> => {
	if (
		!isRecord(value) ||
		typeof value.claudeClientId !== 'string' ||
		!UUID_PATTERN.test(value.claudeClientId)
	) {
		return fail('Claudex client configuration is invalid', 500)
	}
	return ok({ claudeClientId: value.claudeClientId })
}

const defaultConfigPath = (): string => {
	return `${nonEmpty(Bun.env.HOME) ?? '/root'}/.claudex/config.json`
}

const readSavedConfig = (path: string): Promise<ClientConfig | undefined> => {
	return Bun.file(path)
		.json()
		.then((value: unknown) => {
			const parsed = parseConfig(value)
			return parsed.ok ? parsed.value : undefined
		})
		.catch(() => undefined)
}

const executablePath = (configured?: string): Promise<Result<string>> => {
	const path = configured ?? Bun.which('claude')
	if (path === null || path === undefined) {
		return Promise.resolve(fail('claude executable was not found on PATH', 500))
	}
	return realpath(path)
		.then(ok)
		.catch((error: unknown) => fail('Unable to resolve claude executable', 500, error))
}

const findBytes = (haystack: Uint8Array, needle: Uint8Array): readonly number[] => {
	const buffer = Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength)
	const offsets: number[] = []
	let offset = buffer.indexOf(needle)
	while (offset !== -1) {
		offsets.push(offset)
		offset = buffer.indexOf(needle, offset + 1)
	}
	return offsets
}

const endpointOffsets = (path: string, endpoint: string): Promise<Result<readonly number[]>> => {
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

const windowsAround = (path: string, endpoint: string): Promise<Result<readonly string[]>> => {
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

const discoverClaude = (path: string): Promise<Result<string>> => {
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

const persistConfig = (path: string, config: ClientConfig): Promise<Result<void>> => {
	return writePrivateJson(path, config, {
		createDirectory: true,
		error: 'Unable to persist Claudex client configuration',
		pretty: true,
	})
}

export const loadClientConfig = (
	options: LoadOptions = {},
): Promise<Result<LoadedClientConfig>> => {
	const path = options.configPath ?? defaultConfigPath()
	return Promise.all([
		readSavedConfig(path),
		executablePath(options.claudePath).then((resolved) =>
			resolved.ok ? discoverClaude(resolved.value) : resolved,
		),
	]).then(([saved, claude]) => {
		const claudeClientId = claude.ok ? claude.value : saved?.claudeClientId
		if (claudeClientId === undefined) {
			return fail('Unable to discover the Claude OAuth client ID and no saved value exists', 500)
		}
		const config = { claudeClientId }
		const warnings = claude.ok
			? []
			: ['Claude client ID discovery failed; using saved configuration']
		return persistConfig(path, config).then((persisted) =>
			persisted.ok ? ok({ config, warnings }) : persisted,
		)
	})
}
