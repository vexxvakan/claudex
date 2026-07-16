export interface GatewayModel {
	readonly id: string
	readonly upstreamId: string
	readonly displayName: string
	readonly description: string
	readonly contextWindow: number
}

export const gatewayModels: readonly GatewayModel[] = [
	{
		contextWindow: 200_000,
		description:
			'Standard compact context. $5/$30 per 1M; compacts before >272K long-context pricing.',
		displayName: 'GPT 5.6 Sol',
		id: 'anthropic-gpt-5.6-sol',
		upstreamId: 'gpt-5.6-sol',
	},
	{
		contextWindow: 1_050_000,
		description: '1.05M context. $5/$30 per 1M; >272K input is 2x input and 1.5x output.',
		displayName: 'GPT 5.6 Sol [1M]',
		id: 'anthropic-gpt-5.6-sol-1m[1m]',
		upstreamId: 'gpt-5.6-sol',
	},
	{
		contextWindow: 200_000,
		description:
			'Standard compact context. $2.50/$15 per 1M; compacts before >272K long-context pricing.',
		displayName: 'GPT 5.6 Terra',
		id: 'anthropic-gpt-5.6-terra',
		upstreamId: 'gpt-5.6-terra',
	},
	{
		contextWindow: 1_050_000,
		description: '1.05M context. $2.50/$15 per 1M; >272K input is 2x input and 1.5x output.',
		displayName: 'GPT 5.6 Terra [1M]',
		id: 'anthropic-gpt-5.6-terra-1m[1m]',
		upstreamId: 'gpt-5.6-terra',
	},
	{
		contextWindow: 200_000,
		description:
			'Standard compact context. $1/$6 per 1M; compacts before >272K long-context pricing.',
		displayName: 'GPT 5.6 Luna',
		id: 'anthropic-gpt-5.6-luna',
		upstreamId: 'gpt-5.6-luna',
	},
	{
		contextWindow: 1_050_000,
		description: '1.05M context. $1/$6 per 1M; >272K input is 2x input and 1.5x output.',
		displayName: 'GPT 5.6 Luna [1M]',
		id: 'anthropic-gpt-5.6-luna-1m[1m]',
		upstreamId: 'gpt-5.6-luna',
	},
]

const oneMillionContextSuffix = '[1m]'

export function withoutContextSuffix(model: string): string {
	return model.endsWith(oneMillionContextSuffix)
		? model.slice(0, -oneMillionContextSuffix.length)
		: model
}

const upstreamModels = new Map<string, string>()
for (const model of gatewayModels) {
	upstreamModels.set(model.id, model.upstreamId)
	upstreamModels.set(withoutContextSuffix(model.id), model.upstreamId)
}

export function resolveModel(model: string): string {
	const normalizedModel = withoutContextSuffix(model)
	return upstreamModels.get(model) ?? upstreamModels.get(normalizedModel) ?? normalizedModel
}
