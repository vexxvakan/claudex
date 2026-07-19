export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const nonEmpty = (value: string | undefined): string | undefined => {
	return value === undefined || value.length === 0 ? undefined : value
}
