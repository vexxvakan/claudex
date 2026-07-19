import { gatewayModel, type ModelPricing } from './model-catalog.ts'

export interface UsageTokens {
	readonly cachedInputTokens: number
	readonly inputTokens: number
	readonly outputTokens: number
}

export interface TurnCost {
	readonly estimated_cost_usd: number
	readonly long_context_pricing: boolean
	readonly model: string
}

export interface ModelUsageSnapshot {
	readonly cache_read_input_tokens: number
	readonly estimated_cost_usd: number
	readonly input_tokens: number
	readonly model: string
	readonly output_tokens: number
	readonly total_input_tokens: number
	readonly turns: number
}

export interface UsageSnapshot {
	readonly cache_read_input_tokens: number
	readonly estimated_cost_usd: number
	readonly input_tokens: number
	readonly models: readonly ModelUsageSnapshot[]
	readonly output_tokens: number
	readonly started_at: string
	readonly total_input_tokens: number
	readonly turns: number
	readonly updated_at: string | null
}

interface MutableUsage {
	cachedInputTokens: number
	estimatedCostUsd: number
	inputTokens: number
	outputTokens: number
	turns: number
}

const emptyUsage = (): MutableUsage => ({
	cachedInputTokens: 0,
	estimatedCostUsd: 0,
	inputTokens: 0,
	outputTokens: 0,
	turns: 0,
})

function roundedUsd(value: number): number {
	return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000
}

export function estimateCost(
	tokens: UsageTokens,
	pricing: ModelPricing,
): {
	readonly estimatedCostUsd: number
	readonly longContextPricing: boolean
} {
	const inputTokens = Math.max(0, tokens.inputTokens)
	const cachedInputTokens = Math.min(inputTokens, Math.max(0, tokens.cachedInputTokens))
	const outputTokens = Math.max(0, tokens.outputTokens)
	const uncachedInputTokens = inputTokens - cachedInputTokens
	const longContextPricing = inputTokens > pricing.longContextThreshold
	const inputMultiplier = longContextPricing ? pricing.longContextInputMultiplier : 1
	const outputMultiplier = longContextPricing ? pricing.longContextOutputMultiplier : 1
	const estimatedCostUsd =
		((uncachedInputTokens * pricing.inputUsdPerMillion +
			cachedInputTokens * pricing.cachedInputUsdPerMillion) *
			inputMultiplier +
			outputTokens * pricing.outputUsdPerMillion * outputMultiplier) /
		1_000_000
	return { estimatedCostUsd: roundedUsd(estimatedCostUsd), longContextPricing }
}

export class UsageAccumulator {
	readonly #models = new Map<string, MutableUsage>()
	readonly #startedAt: string
	readonly #total = emptyUsage()
	#updatedAt: string | null = null

	constructor(startedAt = new Date().toISOString()) {
		this.#startedAt = startedAt
	}

	record(
		model: string,
		tokens: UsageTokens,
		updatedAt = new Date().toISOString(),
	): TurnCost | undefined {
		const profile = gatewayModel(model)
		if (profile === undefined) return undefined
		const cost = estimateCost(tokens, profile.pricing)
		const modelUsage = this.#models.get(profile.id) ?? emptyUsage()
		const cachedInputTokens = Math.min(
			Math.max(0, tokens.inputTokens),
			Math.max(0, tokens.cachedInputTokens),
		)
		const inputTokens = Math.max(0, tokens.inputTokens)
		const outputTokens = Math.max(0, tokens.outputTokens)
		for (const usage of [modelUsage, this.#total]) {
			usage.cachedInputTokens += cachedInputTokens
			usage.estimatedCostUsd = roundedUsd(usage.estimatedCostUsd + cost.estimatedCostUsd)
			usage.inputTokens += inputTokens
			usage.outputTokens += outputTokens
			usage.turns += 1
		}
		this.#models.set(profile.id, modelUsage)
		this.#updatedAt = updatedAt
		return {
			estimated_cost_usd: cost.estimatedCostUsd,
			long_context_pricing: cost.longContextPricing,
			model: profile.id,
		}
	}

	snapshot(): UsageSnapshot {
		return {
			...this.#snapshot(this.#total),
			models: [...this.#models.entries()].map(([model, usage]) =>
				this.#modelSnapshot(model, usage),
			),
			started_at: this.#startedAt,
			updated_at: this.#updatedAt,
		}
	}

	#modelSnapshot(model: string, usage: MutableUsage): ModelUsageSnapshot {
		const snapshot = this.#snapshot(usage)
		return {
			cache_read_input_tokens: snapshot.cache_read_input_tokens,
			estimated_cost_usd: snapshot.estimated_cost_usd,
			input_tokens: snapshot.input_tokens,
			model,
			output_tokens: snapshot.output_tokens,
			total_input_tokens: snapshot.total_input_tokens,
			turns: snapshot.turns,
		}
	}

	#snapshot(usage: MutableUsage): Omit<ModelUsageSnapshot, 'model'> {
		return {
			cache_read_input_tokens: usage.cachedInputTokens,
			estimated_cost_usd: roundedUsd(usage.estimatedCostUsd),
			input_tokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens),
			output_tokens: usage.outputTokens,
			total_input_tokens: usage.inputTokens,
			turns: usage.turns,
		}
	}
}
