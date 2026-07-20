import type { JsonValue } from '../../generated/app-server/serde_json/JsonValue.ts'
import { isRecord } from './value.ts'

export const toJsonValue = (value: unknown): JsonValue => {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
	if (typeof value === 'number') {
		if (Number.isFinite(value)) return value
		throw new Error('JSON numbers must be finite')
	}
	if (Array.isArray(value)) return value.map((item) => toJsonValue(item))
	if (!isRecord(value)) throw new Error('Value is not JSON serializable')
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.map(([key, item]) => [key, toJsonValue(item)]),
	)
}

export const toJsonObject = (value: unknown): { [key in string]?: JsonValue } => {
	const converted = toJsonValue(value)
	if (converted === null || Array.isArray(converted) || typeof converted !== 'object') {
		throw new Error('Value is not a JSON object')
	}
	return converted
}
