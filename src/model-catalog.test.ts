import { describe, expect, test } from 'bun:test'

import { gatewayModels, resolveModel, withoutContextSuffix } from './model-catalog.ts'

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
			expect(model.id.startsWith('anthropic-')).toBe(true)
			expect(model.displayName).toContain('GPT 5.6')
			expect(model.displayName).toContain('[1M]')
			expect(model.description).toContain('1.05M context')
			expect(model.description).toContain('>272K')
			expect(model.contextWindow).toBe(1_050_000)
		}
		for (const model of gatewayModels.filter((entry) => entry.contextWindow === 200_000)) {
			expect(model.displayName).not.toContain('[1M]')
			expect(model.description).toContain('compacts')
		}
	})

	test('resolves picker aliases to private upstream model ids', () => {
		expect(resolveModel('anthropic-gpt-5.6-sol')).toBe('gpt-5.6-sol')
		expect(resolveModel('anthropic-gpt-5.6-sol-1m[1m]')).toBe('gpt-5.6-sol')
		expect(resolveModel('anthropic-gpt-5.6-sol-1m')).toBe('gpt-5.6-sol')
		expect(resolveModel('anthropic-gpt-5.6-sol[1m]')).toBe('gpt-5.6-sol')
		expect(resolveModel('gpt-5.6-luna[1m]')).toBe('gpt-5.6-luna')
		expect(resolveModel('gpt-5.6-luna')).toBe('gpt-5.6-luna')
		expect(resolveModel('unknown-model')).toBe('unknown-model')
		expect(resolveModel('unknown-model[1m]')).toBe('unknown-model')
		expect(withoutContextSuffix('claude-opus-4-8[1m]')).toBe('claude-opus-4-8')
	})
})
