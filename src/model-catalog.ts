export interface GatewayModel {
	readonly id: string
	readonly upstreamId: string
	readonly displayName: string
	readonly description: string
	readonly contextWindow: number
	readonly autoCompactTokenLimit: number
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

const modelTiers = [
	{ cachedInput: 0.5, input: 5, name: 'Sol', output: 30, slug: 'sol' },
	{ cachedInput: 0.25, input: 2.5, name: 'Terra', output: 15, slug: 'terra' },
	{ cachedInput: 0.1, input: 1, name: 'Luna', output: 6, slug: 'luna' },
] as const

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
				autoCompactTokenLimit: 200_000,
				contextWindow: 200_000,
				description: 'Standard compact context; compacts before the long-context threshold.',
				displayName: `GPT 5.6 ${name}`,
				id,
				pricing,
				upstreamId,
			},
			{
				autoCompactTokenLimit: 1_000_000,
				contextWindow: 1_050_000,
				description: '1.05M context with long-context rates above 272K input tokens.',
				displayName: `GPT 5.6 ${name} [1M]`,
				id: `${id}-1m[1m]`,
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

export function resolveModel(model: string): string {
	const normalizedModel = withoutContextSuffix(model)
	return modelsById.get(normalizedModel)?.upstreamId ?? normalizedModel
}
