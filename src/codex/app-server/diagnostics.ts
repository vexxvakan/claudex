import { stripVTControlCharacters } from 'node:util'

import type { RuntimeLogLevel } from '../../runtime/log.ts'
import { isRecord } from '../../shared/value.ts'

export interface AppServerDiagnostic {
	readonly level: RuntimeLogLevel
	readonly message: string
	readonly target: string
}

const sensitiveField =
	/^(?:authorization|api[_-]?key|cookie|token|(?:access|auth|bearer|id|refresh|session)[_-]?token|secret|client[_-]?secret|password)$/i

const redactText = (value: string): string =>
	value
		.replace(/\s+/g, ' ')
		.replace(
			/((?:authorization|api[_-]?key|cookie|token|secret|password)\s*[:=]\s*)(?:Bearer\s+)?\S+/gi,
			'$1[redacted]',
		)
		.replace(/\b[A-Za-z0-9_-]{24,}(?:\.[A-Za-z0-9_-]{16,}){0,2}\b/g, '[redacted]')
		.trim()

const redactJson = (value: unknown, field?: string): unknown => {
	if (field !== undefined && sensitiveField.test(field)) return '[redacted]'
	if (typeof value === 'string') return redactText(value)
	if (Array.isArray(value)) return value.map((item) => redactJson(item))
	if (!isRecord(value)) return value
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, redactJson(item, key)]),
	)
}

export const redactDiagnostic = (value: string): string => {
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

const rawDiagnostic = (line: string): AppServerDiagnostic => {
	const message = redactDiagnostic(line)
	return {
		level: 'error',
		message: message.length > 0 ? message : 'Codex emitted an empty stderr diagnostic',
		target: 'unknown',
	}
}

export const parseDiagnostic = (line: string): AppServerDiagnostic => {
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
