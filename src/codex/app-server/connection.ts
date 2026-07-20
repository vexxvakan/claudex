import type { ClientNotification } from '../../../generated/app-server/ClientNotification.ts'
import type { ClientRequest } from '../../../generated/app-server/ClientRequest.ts'
import type { ServerNotification } from '../../../generated/app-server/ServerNotification.ts'
import type { ServerRequest } from '../../../generated/app-server/ServerRequest.ts'
import type { JsonValue } from '../../../generated/app-server/serde_json/JsonValue.ts'
import { isRecord } from '../../shared/value.ts'
import { parseDiagnostic, redactDiagnostic, type AppServerDiagnostic } from './diagnostics.ts'
import type { AppServerProcess } from './process.ts'

type JsonRpcId = number | string
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never

export type ClientRequestInput = WithoutId<ClientRequest>
export type Decoder<T> = (value: unknown) => T
export type NotificationFor<M extends ServerNotification['method']> = Extract<
	ServerNotification,
	{ method: M }
>
export type ServerRequestFor<M extends ServerRequest['method']> = Extract<
	ServerRequest,
	{ method: M }
>

interface JsonRpcError {
	readonly code: number
	readonly message: string
}

interface PendingRequest {
	readonly reject: (error: Error) => void
	readonly resolve: (value: unknown) => void
}

interface JsonlConnectionOptions {
	readonly onExit?: (code: number) => void
	readonly onStderr?: (diagnostic: AppServerDiagnostic) => void
	readonly removeModelCatalog: () => Promise<void>
}

export interface JsonlConnection {
	readonly exited: Promise<number>
	readonly close: () => Promise<void>
	readonly notify: (message: ClientNotification) => void
	readonly request: <T>(message: ClientRequestInput, decode: Decoder<T>) => Promise<T>
	readonly onNotification: <M extends ServerNotification['method']>(
		method: M,
		handler: (message: NotificationFor<M>) => void,
	) => () => void
	readonly onRequest: <M extends ServerRequest['method']>(
		method: M,
		handler: (message: ServerRequestFor<M>) => JsonValue | Promise<JsonValue>,
	) => () => void
}

const parseError = (value: unknown): JsonRpcError | undefined => {
	if (!isRecord(value) || typeof value.code !== 'number' || typeof value.message !== 'string') {
		return undefined
	}
	return { code: value.code, message: value.message }
}

const readLines = async (
	stream: ReadableStream<Uint8Array>,
	handle: (line: string) => void | Promise<void>,
): Promise<void> => {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let buffer = ''
	try {
		while (true) {
			// Stream framing is ordered; parallel reads or handlers would corrupt JSON-RPC.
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

export const createJsonlConnection = (
	process: AppServerProcess,
	options: JsonlConnectionOptions,
): JsonlConnection => {
	const notifications = new Map<string, Set<(message: unknown) => void>>()
	const pending = new Map<JsonRpcId, PendingRequest>()
	const requests = new Map<string, (message: unknown) => JsonValue | Promise<JsonValue>>()
	let closed = false
	let nextId = 1

	const write = (value: unknown): void => {
		if (closed) throw new Error('Codex app-server is closed')
		process.stdin.write(`${JSON.stringify(value)}\n`)
		void process.stdin.flush()
	}

	const handleLine = (line: string): void => {
		const message: unknown = JSON.parse(line)
		if (!isRecord(message)) throw new Error('Invalid JSON-RPC message')
		if ('id' in message && ('result' in message || 'error' in message) && !('method' in message)) {
			const id = message.id
			if (typeof id !== 'number' && typeof id !== 'string') {
				throw new Error('Invalid JSON-RPC response id')
			}
			const correlated = pending.get(id)
			if (correlated === undefined) throw new Error('Unknown JSON-RPC response id')
			pending.delete(id)
			const error = parseError(message.error)
			if (error !== undefined) {
				correlated.reject(
					new Error(`Codex app-server request failed (${error.code}): ${error.message}`),
				)
			} else {
				correlated.resolve(message.result)
			}
			return
		}
		if (typeof message.method !== 'string') throw new Error('Invalid JSON-RPC method')
		if ('id' in message) {
			const id = message.id
			if (typeof id !== 'number' && typeof id !== 'string') {
				throw new Error('Invalid JSON-RPC request id')
			}
			const handler = requests.get(message.method)
			if (handler === undefined) {
				write({ error: { code: -32601, message: 'Method not found' }, id })
				return
			}
			void Promise.resolve()
				.then(() => handler(message))
				.then((result) => write({ id, result }))
				.catch((error: unknown) => {
					const detail = redactDiagnostic(error instanceof Error ? error.message : String(error))
					write({
						error: {
							code: -32603,
							data: {
								message: detail,
								reason: 'client_tool_exception',
							},
							message: 'Client tool failed',
						},
						id,
					})
				})
			return
		}
		for (const handler of notifications.get(message.method) ?? []) handler(message)
	}

	const readStdout = async (): Promise<void> => {
		try {
			await readLines(process.stdout, handleLine)
		} catch {
			if (!closed) process.kill()
		}
	}

	const exited = process.exited.then(async (code) => {
		const expected = closed
		closed = true
		for (const correlated of pending.values()) {
			correlated.reject(new Error('Codex app-server exited'))
		}
		pending.clear()
		await options.removeModelCatalog()
		if (!expected) options.onExit?.(code)
		return code
	})

	const request = <T>(message: ClientRequestInput, decode: Decoder<T>): Promise<T> => {
		if (closed) return Promise.reject(new Error('Codex app-server is closed'))
		const id = nextId
		nextId += 1
		return new Promise<T>((resolve, reject) => {
			pending.set(id, {
				reject,
				resolve: (value) => {
					try {
						resolve(decode(value))
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)))
					}
				},
			})
			write({ id, ...message })
		})
	}

	const notify = (message: ClientNotification): void => write(message)

	const onNotification = <M extends ServerNotification['method']>(
		method: M,
		handler: (message: NotificationFor<M>) => void,
	): (() => void) => {
		const handlers = notifications.get(method) ?? new Set()
		const wrapped = (message: unknown): void => handler(message as NotificationFor<M>)
		handlers.add(wrapped)
		notifications.set(method, handlers)
		return () => {
			handlers.delete(wrapped)
		}
	}

	const onRequest = <M extends ServerRequest['method']>(
		method: M,
		handler: (message: ServerRequestFor<M>) => JsonValue | Promise<JsonValue>,
	): (() => void) => {
		if (requests.has(method)) throw new Error(`Handler already registered for ${method}`)
		const wrapped = (message: unknown): JsonValue | Promise<JsonValue> =>
			handler(message as ServerRequestFor<M>)
		requests.set(method, wrapped)
		return () => requests.delete(method)
	}

	const close = async (): Promise<void> => {
		if (closed) return
		closed = true
		await options.removeModelCatalog()
		process.stdin.end()
		const code = await Promise.race([
			exited,
			Bun.sleep(2_000).then(() => {
				process.kill()
				return exited
			}),
		])
		await code
	}

	void readStdout()
	if (process.stderr instanceof ReadableStream) {
		void readLines(process.stderr, (line) => options.onStderr?.(parseDiagnostic(line)))
	}

	return { close, exited, notify, onNotification, onRequest, request }
}
