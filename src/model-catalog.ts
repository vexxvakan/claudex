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

const pricing = {
	luna: {
		cachedInputUsdPerMillion: 0.1,
		inputUsdPerMillion: 1,
		longContextInputMultiplier: 2,
		longContextOutputMultiplier: 1.5,
		longContextThreshold: 272_000,
		outputUsdPerMillion: 6,
	},
	sol: {
		cachedInputUsdPerMillion: 0.5,
		inputUsdPerMillion: 5,
		longContextInputMultiplier: 2,
		longContextOutputMultiplier: 1.5,
		longContextThreshold: 272_000,
		outputUsdPerMillion: 30,
	},
	terra: {
		cachedInputUsdPerMillion: 0.25,
		inputUsdPerMillion: 2.5,
		longContextInputMultiplier: 2,
		longContextOutputMultiplier: 1.5,
		longContextThreshold: 272_000,
		outputUsdPerMillion: 15,
	},
} as const satisfies Record<string, ModelPricing>

export const gatewayModels: readonly GatewayModel[] = [
	{
		autoCompactTokenLimit: 200_000,
		contextWindow: 200_000,
		description: 'Standard compact context; compacts before the long-context threshold.',
		displayName: 'GPT 5.6 Sol',
		id: 'claude-gpt-5.6-sol',
		pricing: pricing.sol,
		upstreamId: 'gpt-5.6-sol',
	},
	{
		autoCompactTokenLimit: 1_000_000,
		contextWindow: 1_050_000,
		description: '1.05M context with long-context rates above 272K input tokens.',
		displayName: 'GPT 5.6 Sol [1M]',
		id: 'claude-gpt-5.6-sol-1m[1m]',
		pricing: pricing.sol,
		upstreamId: 'gpt-5.6-sol',
	},
	{
		autoCompactTokenLimit: 200_000,
		contextWindow: 200_000,
		description: 'Standard compact context; compacts before the long-context threshold.',
		displayName: 'GPT 5.6 Terra',
		id: 'claude-gpt-5.6-terra',
		pricing: pricing.terra,
		upstreamId: 'gpt-5.6-terra',
	},
	{
		autoCompactTokenLimit: 1_000_000,
		contextWindow: 1_050_000,
		description: '1.05M context with long-context rates above 272K input tokens.',
		displayName: 'GPT 5.6 Terra [1M]',
		id: 'claude-gpt-5.6-terra-1m[1m]',
		pricing: pricing.terra,
		upstreamId: 'gpt-5.6-terra',
	},
	{
		autoCompactTokenLimit: 200_000,
		contextWindow: 200_000,
		description: 'Standard compact context; compacts before the long-context threshold.',
		displayName: 'GPT 5.6 Luna',
		id: 'claude-gpt-5.6-luna',
		pricing: pricing.luna,
		upstreamId: 'gpt-5.6-luna',
	},
	{
		autoCompactTokenLimit: 1_000_000,
		contextWindow: 1_050_000,
		description: '1.05M context with long-context rates above 272K input tokens.',
		displayName: 'GPT 5.6 Luna [1M]',
		id: 'claude-gpt-5.6-luna-1m[1m]',
		pricing: pricing.luna,
		upstreamId: 'gpt-5.6-luna',
	},
]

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
