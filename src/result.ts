export type Result<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: ProxyError }

export class ProxyError extends Error {
	readonly status: number

	constructor(message: string, status = 500, cause?: unknown) {
		super(message, { cause })
		this.name = 'ProxyError'
		this.status = status
	}
}

export function ok<T>(value: T): Result<T> {
	return { ok: true, value }
}

export function fail(message: string, status = 500, cause?: unknown): Result<never> {
	return { error: new ProxyError(message, status, cause), ok: false }
}
