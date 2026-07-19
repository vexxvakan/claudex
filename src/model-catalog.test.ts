import { describe, expect, test } from 'bun:test'

import { gatewayModel, gatewayModels, resolveModel, withoutContextSuffix } from './model-catalog.ts'

describe('gateway model catalog', () => {
	test('lists compact and long-context GPT-5.6 picker entries', () => {
		expect(gatewayModels.map((model) => model.upstreamId)).toEqual([
			'gpt-5.6-sol',
			'gpt-5.6-sol',
			'gpt-5.6-terra',
			'gpt-5.6-terra',
			'gpt-5.6-luna',
			'gpt-5.6-luna',
		])
		expect(gatewayModels.filter((model) => model.contextWindow === 200_000)).toHaveLength(3)
		expect(gatewayModels.filter((model) => model.contextWindow === 1_050_000)).toHaveLength(3)
		for (const model of gatewayModels.filter((entry) => entry.contextWindow === 1_050_000)) {
			expect(model.id.startsWith('gpt-')).toBe(true)
			expect(model.id.startsWith('anthropic-')).toBe(false)
			expect(model.displayName).toContain('GPT 5.6')
			expect(model.displayName).toContain('[1M]')
			expect(model.description).toContain('1.05M context')
			expect(model.description).toContain('272K')
			expect(model.contextWindow).toBe(1_050_000)
		}
		for (const model of gatewayModels.filter((entry) => entry.contextWindow === 200_000)) {
			expect(model.displayName).not.toContain('[1M]')
			expect(model.description).toContain('compacts')
		}
	})

	test('resolves only canonical picker aliases to upstream model ids', () => {
		expect(resolveModel('gpt-5.6-sol-1m[1m]')).toBe('gpt-5.6-sol')
		expect(resolveModel('gpt-5.6-sol-1m')).toBe('gpt-5.6-sol')
		expect(resolveModel('anthropic-gpt-5.6-sol')).toBe('anthropic-gpt-5.6-sol')
		expect(resolveModel('anthropic-gpt-5.6-sol-1m[1m]')).toBe('anthropic-gpt-5.6-sol-1m')
		expect(resolveModel('gpt-5.6-luna[1m]')).toBe('gpt-5.6-luna')
		expect(resolveModel('gpt-5.6-luna')).toBe('gpt-5.6-luna')
		expect(resolveModel('unknown-model')).toBe('unknown-model')
		expect(resolveModel('unknown-model[1m]')).toBe('unknown-model')
		expect(withoutContextSuffix('claude-opus-4-8[1m]')).toBe('claude-opus-4-8')
	})

	test('keeps compact and 1M picker identities distinct', () => {
		expect(gatewayModel('gpt-5.6-terra')?.autoCompactTokenLimit).toBe(200_000)
		expect(gatewayModel('gpt-5.6-terra-1m[1m]')).toEqual(
			expect.objectContaining({
				autoCompactTokenLimit: 1_000_000,
				contextWindow: 1_050_000,
				id: 'gpt-5.6-terra-1m[1m]',
				upstreamId: 'gpt-5.6-terra',
			}),
		)
		expect(gatewayModel('anthropic-gpt-5.6-terra-1m[1m]')).toBeUndefined()
	})

	test('stores price rates as structured catalog data', () => {
		expect(gatewayModel('gpt-5.6-sol')?.pricing).toEqual({
			cachedInputUsdPerMillion: 0.5,
			inputUsdPerMillion: 5,
			longContextInputMultiplier: 2,
			longContextOutputMultiplier: 1.5,
			longContextThreshold: 272_000,
			outputUsdPerMillion: 30,
		})
		expect(gatewayModel('gpt-5.6-terra-1m[1m]')?.pricing.inputUsdPerMillion).toBe(2.5)
		expect(gatewayModel('gpt-5.6-luna')?.pricing.outputUsdPerMillion).toBe(6)
		expect(gatewayModels.every((model) => !model.description.includes('$'))).toBe(true)
	})
})
