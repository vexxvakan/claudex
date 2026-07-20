import { describe, expect, test } from 'bun:test'

import {
	gatewayModel,
	gatewayModelForContext,
	gatewayModels,
	longAutoCompactTokenLimit,
	longContextWindow,
	maxOutputTokens,
	patchModelCatalog,
	resolveModel,
	standardAutoCompactTokenLimit,
	standardContextWindow,
	upstreamModelIds,
	withoutContextSuffix,
} from './model-catalog.ts'

describe('gateway model catalog', () => {
	test('lists exactly three standard GPT-5.6 picker entries', () => {
		expect(gatewayModels.map((model) => model.upstreamId)).toEqual([
			'gpt-5.6-sol',
			'gpt-5.6-terra',
			'gpt-5.6-luna',
		])
		expect(gatewayModels).toHaveLength(3)
		for (const model of gatewayModels) {
			expect(model.id.startsWith('claude-gpt-')).toBe(true)
			expect(model.id.startsWith('anthropic-')).toBe(false)
			expect(model.id.endsWith('-1m')).toBe(false)
			expect(model.displayName).toContain('GPT 5.6')
			expect(model.displayName).not.toContain('[1M]')
			expect(model.description).toContain('272K')
			expect(model.contextWindow).toBe(standardContextWindow)
			expect(model.autoCompactTokenLimit).toBe(standardAutoCompactTokenLimit)
			expect(model.maxOutputTokens).toBe(128_000)
		}
	})

	test('resolves only exact canonical picker ids to upstream model ids', () => {
		expect(resolveModel('claude-gpt-5.6-luna')).toBe('gpt-5.6-luna')
		expect(resolveModel('claude-gpt-5.6-luna-1m')).toBe('claude-gpt-5.6-luna-1m')
		expect(resolveModel('claude-gpt-5.6-luna[1m]')).toBe('claude-gpt-5.6-luna[1m]')
		expect(resolveModel('unknown-model')).toBe('unknown-model')
		expect(gatewayModel('claude-gpt-5.6-luna-1m')).toBeUndefined()
		expect(withoutContextSuffix('claude-opus-4-8[1m]')).toBe('claude-opus-4-8')
	})

	test('selects runtime context profiles without changing the public identity', () => {
		expect(gatewayModel('claude-gpt-5.6-terra')).toEqual(
			expect.objectContaining({
				autoCompactTokenLimit: standardAutoCompactTokenLimit,
				contextWindow: standardContextWindow,
				id: 'claude-gpt-5.6-terra',
				maxOutputTokens,
				upstreamId: 'gpt-5.6-terra',
			}),
		)
		expect(gatewayModelForContext('claude-gpt-5.6-terra', 'long')).toEqual(
			expect.objectContaining({
				autoCompactTokenLimit: longAutoCompactTokenLimit,
				contextWindow: longContextWindow,
				id: 'claude-gpt-5.6-terra',
				maxOutputTokens,
				upstreamId: 'gpt-5.6-terra',
			}),
		)
		expect(gatewayModelForContext('claude-gpt-5.6-terra-1m', 'standard')).toBeUndefined()
	})

	test('patches every GPT-5.6 maximum without changing other model metadata', () => {
		const catalog = {
			models: [
				...upstreamModelIds.map((slug) => ({
					context_window: 272_000,
					label: `metadata:${slug}`,
					max_context_window: 272_000,
					slug,
				})),
				{ context_window: 1_000_000, slug: 'gpt-5.4' },
			],
		}
		const patched = patchModelCatalog(catalog)
		expect(patched.ok).toBe(true)
		if (!patched.ok) return
		expect(patched.value.models).toEqual([
			...upstreamModelIds.map((slug) => ({
				context_window: standardContextWindow,
				label: `metadata:${slug}`,
				max_context_window: longContextWindow,
				slug,
			})),
			{ context_window: 1_000_000, slug: 'gpt-5.4' },
		])
		expect(catalog.models[0]?.context_window).toBe(272_000)
	})

	test('rejects incomplete Codex catalogs instead of silently retaining the clamp', () => {
		const patched = patchModelCatalog({
			models: [{ context_window: 272_000, slug: 'gpt-5.6-luna' }],
		})
		expect(patched.ok).toBe(false)
		if (patched.ok) return
		expect(patched.error.message).toContain('gpt-5.6-sol')
		expect(patched.error.message).toContain('gpt-5.6-terra')
	})

	test('stores price rates as structured catalog data', () => {
		expect(gatewayModel('claude-gpt-5.6-sol')?.pricing).toEqual({
			cachedInputUsdPerMillion: 0.5,
			inputUsdPerMillion: 5,
			longContextInputMultiplier: 2,
			longContextOutputMultiplier: 1.5,
			longContextThreshold: 272_000,
			outputUsdPerMillion: 30,
		})
		expect(gatewayModel('claude-gpt-5.6-terra')?.pricing.inputUsdPerMillion).toBe(2.5)
		expect(gatewayModel('claude-gpt-5.6-luna')?.pricing.outputUsdPerMillion).toBe(6)
		expect(gatewayModels.every((model) => !model.description.includes('$'))).toBe(true)
	})
})
