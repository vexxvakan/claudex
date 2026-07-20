import type { UsageTokens } from '../../usage.ts'
import { redactDiagnostic } from '../app-server/diagnostics.ts'
import { isRecord } from '../../shared/value.ts'

interface ThreadTokenUsage {
	readonly last: UsageTokens
	readonly total: UsageTokens
}

export const eventIds = (
	value: unknown,
): { readonly threadId: string; readonly turnId: string } | undefined => {
	if (!isRecord(value) || typeof value.threadId !== 'string') return undefined
	if (typeof value.turnId === 'string') return { threadId: value.threadId, turnId: value.turnId }
	if (isRecord(value.turn) && typeof value.turn.id === 'string') {
		return { threadId: value.threadId, turnId: value.turn.id }
	}
	return undefined
}

export const turnError = (value: unknown): string => {
	const message = isRecord(value) && isRecord(value.error) ? value.error.message : undefined
	return typeof message === 'string'
		? redactDiagnostic(message) || 'Codex turn failed'
		: 'Codex turn failed'
}

const usageBreakdown = (value: unknown): UsageTokens | undefined => {
	if (!isRecord(value)) return undefined
	if (
		typeof value.inputTokens !== 'number' ||
		typeof value.cachedInputTokens !== 'number' ||
		typeof value.outputTokens !== 'number'
	) {
		return undefined
	}
	return {
		cachedInputTokens: value.cachedInputTokens,
		inputTokens: value.inputTokens,
		outputTokens: value.outputTokens,
	}
}

export const tokenUsage = (value: unknown): ThreadTokenUsage | undefined => {
	if (!isRecord(value) || !isRecord(value.tokenUsage)) return undefined
	const last = usageBreakdown(value.tokenUsage.last)
	const total = usageBreakdown(value.tokenUsage.total)
	return last === undefined || total === undefined ? undefined : { last, total }
}

export const subtractUsage = (total: UsageTokens, baseline: UsageTokens): UsageTokens => ({
	cachedInputTokens: Math.max(0, total.cachedInputTokens - baseline.cachedInputTokens),
	inputTokens: Math.max(0, total.inputTokens - baseline.inputTokens),
	outputTokens: Math.max(0, total.outputTokens - baseline.outputTokens),
})
