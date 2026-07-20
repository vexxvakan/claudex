import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

export interface GatewayModel {
	readonly id: string
	readonly upstreamId: string
	readonly displayName: string
	readonly description: string
	readonly contextWindow: number
	readonly autoCompactTokenLimit: number
	readonly maxOutputTokens: number
	readonly pricing: ModelPricing
}

export interface ModelPricing {
	readonly cachedInputUsdPerMillion: number
	readonly inputUsdPerMillion: number
	readonly longContextInputMultiplier: number
	readonly longContextOutputMultiplier: number
	readonly longContextThreshold: number
	readonly outputUsdPerMillion: number
}

export type ContextWindowMode = 'auto' | 'standard' | 'long'

const modelTiers = [
	{ cachedInput: 0.5, input: 5, name: 'Sol', output: 30, slug: 'sol' },
	{ cachedInput: 0.25, input: 2.5, name: 'Terra', output: 15, slug: 'terra' },
	{ cachedInput: 0.1, input: 1, name: 'Luna', output: 6, slug: 'luna' },
] as const

export const standardContextWindow = 272_000
export const standardAutoCompactTokenLimit = 244_800
export const longContextWindow = 1_050_000
export const longAutoCompactTokenLimit = 945_000
export const maxOutputTokens = 128_000

export const upstreamModelIds = modelTiers.map(({ slug }) => `gpt-5.6-${slug}`)

function modelPricing(
	cachedInputUsdPerMillion: number,
	inputUsdPerMillion: number,
	outputUsdPerMillion: number,
): ModelPricing {
	return {
		cachedInputUsdPerMillion,
		inputUsdPerMillion,
		longContextInputMultiplier: 2,
		longContextOutputMultiplier: 1.5,
		longContextThreshold: 272_000,
		outputUsdPerMillion,
	}
}

export const gatewayModels: readonly GatewayModel[] = modelTiers.flatMap(
	({ cachedInput, input, name, output, slug }) => {
		const id = `claude-gpt-5.6-${slug}`
		const upstreamId = `gpt-5.6-${slug}`
		const pricing = modelPricing(cachedInput, input, output)
		return [
			{
				autoCompactTokenLimit: standardAutoCompactTokenLimit,
				contextWindow: standardContextWindow,
				description: 'Codex-standard 272K input context.',
				displayName: `GPT 5.6 ${name}`,
				id,
				maxOutputTokens,
				pricing,
				upstreamId,
			},
			{
				autoCompactTokenLimit: longAutoCompactTokenLimit,
				contextWindow: longContextWindow,
				description: '1.05M context with long-context rates above 272K input tokens.',
				displayName: `GPT 5.6 ${name} [1M]`,
				id: `${id}-1m`,
				maxOutputTokens,
				pricing,
				upstreamId,
			},
		]
	},
)

const oneMillionContextSuffix = '[1m]'

export function withoutContextSuffix(model: string): string {
	return model.endsWith(oneMillionContextSuffix)
		? model.slice(0, -oneMillionContextSuffix.length)
		: model
}

const modelsById = new Map<string, GatewayModel>()
for (const model of gatewayModels) {
	modelsById.set(withoutContextSuffix(model.id), model)
}

export function gatewayModel(model: string): GatewayModel | undefined {
	return modelsById.get(withoutContextSuffix(model))
}

export function gatewayModelForContext(
	model: string,
	contextWindow: ContextWindowMode,
): GatewayModel | undefined {
	const selected = gatewayModel(model)
	if (selected === undefined || contextWindow === 'auto') return selected
	const target = contextWindow === 'long' ? longContextWindow : standardContextWindow
	return gatewayModels.find(
		(candidate) =>
			candidate.upstreamId === selected.upstreamId && candidate.contextWindow === target,
	)
}

export function resolveModel(model: string): string {
	const normalizedModel = withoutContextSuffix(model)
	return modelsById.get(normalizedModel)?.upstreamId ?? normalizedModel
}

export function patchModelCatalog(value: unknown): Result<Readonly<Record<string, unknown>>> {
	if (!isRecord(value) || !Array.isArray(value.models) || value.models.length === 0) {
		return fail('Codex returned an invalid model catalog', 502)
	}
	const patched = new Set<string>()
	const models = value.models.map((model) => {
		if (!isRecord(model) || typeof model.slug !== 'string') return model
		if (!upstreamModelIds.includes(model.slug)) return model
		patched.add(model.slug)
		return {
			...model,
			max_context_window: longContextWindow,
		}
	})
	const missing = upstreamModelIds.filter((model) => !patched.has(model))
	if (missing.length > 0) {
		return fail(`Codex model catalog is missing ${missing.join(', ')}`, 502)
	}
	return ok({ ...value, models })
}
