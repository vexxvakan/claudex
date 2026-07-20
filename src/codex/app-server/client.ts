import { type Result, fail, ok } from '../../shared/result.ts'
import { isRecord } from '../../shared/value.ts'
import { prepareModelCatalog } from './catalog.ts'
import { type AppServerConfigProjection, decodeConfigProjection } from './config.ts'
import { createJsonlConnection, type Decoder, type JsonlConnection } from './connection.ts'
import type { AppServerDiagnostic } from './diagnostics.ts'
import { resolveCodexExecutable } from './executable.ts'
import { createAppServerCommand, spawnAppServerProcess, type AppServerSpawn } from './process.ts'

export interface AppServerOptions {
	readonly executable?: string
	readonly modelCatalog?: unknown
	readonly spawn?: AppServerSpawn
	readonly onExit?: (code: number) => void
	readonly onStderr?: (diagnostic: AppServerDiagnostic) => void
}

export type AppServerClient = JsonlConnection & {
	readonly getConfig: () => AppServerConfigProjection
	readonly refreshConfig: (cwd: string) => Promise<void>
}

export const decodeObjectResponse: Decoder<void> = (value) => {
	if (!isRecord(value)) throw new Error('Invalid Codex app-server response')
}

export const decodeAccountAvailable: Decoder<boolean> = (value) => {
	if (!isRecord(value) || !('account' in value)) {
		throw new Error('Invalid Codex account response')
	}
	return value.account !== null && value.account !== undefined
}

export const decodeThreadId: Decoder<string> = (value) => {
	if (!isRecord(value) || !isRecord(value.thread) || typeof value.thread.id !== 'string') {
		throw new Error('Invalid Codex thread response')
	}
	return value.thread.id
}

export const decodeTurnId: Decoder<string> = (value) => {
	if (!isRecord(value) || !isRecord(value.turn) || typeof value.turn.id !== 'string') {
		throw new Error('Invalid Codex turn response')
	}
	return value.turn.id
}

const withConfigProjection = (connection: JsonlConnection): AppServerClient => {
	let config: AppServerConfigProjection = {
		threadIsolation: { mcpServers: {}, plugins: {} },
		webSearchMode: undefined,
	}
	const getConfig = (): AppServerConfigProjection => config
	const refreshConfig = async (cwd: string): Promise<void> => {
		config = await connection.request(
			{ method: 'config/read', params: { cwd, includeLayers: false } },
			decodeConfigProjection,
		)
	}
	return { ...connection, getConfig, refreshConfig }
}

export const createAppServerClient = async (
	options: AppServerOptions = {},
): Promise<Result<AppServerClient>> => {
	const resolved =
		options.executable === undefined ? resolveCodexExecutable() : ok(options.executable)
	if (!resolved.ok) return resolved
	const catalog = await prepareModelCatalog(options.modelCatalog)
	if (!catalog.ok) return catalog
	let process
	try {
		process = (options.spawn ?? spawnAppServerProcess)(
			createAppServerCommand(resolved.value, catalog.value.path),
			{ ...Bun.env, LOG_FORMAT: 'json' },
		)
	} catch (error) {
		await catalog.value.remove()
		return fail('Unable to start Codex app-server', 502, error)
	}
	const connection = createJsonlConnection(process, {
		removeModelCatalog: catalog.value.remove,
		...(options.onExit === undefined ? {} : { onExit: options.onExit }),
		...(options.onStderr === undefined ? {} : { onStderr: options.onStderr }),
	})
	const client = withConfigProjection(connection)
	try {
		await client.request(
			{
				method: 'initialize',
				params: {
					capabilities: { experimentalApi: true, requestAttestation: false },
					clientInfo: { name: 'claudex', title: 'Claudex', version: '0.1.0' },
				},
			},
			decodeObjectResponse,
		)
		client.notify({ method: 'initialized' })
		const accountAvailable = await client.request(
			{ method: 'account/read', params: { refreshToken: false } },
			decodeAccountAvailable,
		)
		if (!accountAvailable) {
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
