export type Result<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: ProxyError }

export class ProxyError extends Error {
	readonly reason: string | undefined
	readonly status: number

	constructor(message: string, status = 500, cause?: unknown, reason?: string) {
		super(message, { cause })
		this.name = 'ProxyError'
		this.reason = reason
		this.status = status
	}
}

export const ok = <T>(value: T): Result<T> => {
	return { ok: true, value }
}

export const fail = (
	message: string,
	status = 500,
	cause?: unknown,
	reason?: string,
): Result<never> => {
	return { error: new ProxyError(message, status, cause, reason), ok: false }
}
