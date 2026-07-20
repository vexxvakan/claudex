import { describe, expect, test } from 'bun:test'

import {
	gatewayModel,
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
	test('lists standard and long-context GPT-5.6 picker entries', () => {
		expect(gatewayModels.map((model) => model.upstreamId)).toEqual([
			'gpt-5.6-sol',
			'gpt-5.6-sol',
			'gpt-5.6-terra',
			'gpt-5.6-terra',
			'gpt-5.6-luna',
			'gpt-5.6-luna',
		])
		expect(
			gatewayModels.filter((model) => model.contextWindow === standardContextWindow),
		).toHaveLength(3)
		expect(gatewayModels.filter((model) => model.contextWindow === 1_050_000)).toHaveLength(3)
		for (const model of gatewayModels.filter((entry) => entry.contextWindow === 1_050_000)) {
			expect(model.id.startsWith('claude-gpt-')).toBe(true)
			expect(model.id.startsWith('anthropic-')).toBe(false)
			expect(model.displayName).toContain('GPT 5.6')
			expect(model.displayName).toContain('[1M]')
			expect(model.description).toContain('1.05M context')
			expect(model.description).toContain('272K')
			expect(model.contextWindow).toBe(1_050_000)
			expect(model.maxOutputTokens).toBe(128_000)
		}
		for (const model of gatewayModels.filter(
			(entry) => entry.contextWindow === standardContextWindow,
		)) {
			expect(model.displayName).not.toContain('[1M]')
			expect(model.description).toContain('272K')
			expect(model.maxOutputTokens).toBe(128_000)
		}
	})

	test('resolves only canonical picker aliases to upstream model ids', () => {
		expect(resolveModel('claude-gpt-5.6-sol-1m[1m]')).toBe('gpt-5.6-sol')
		expect(resolveModel('claude-gpt-5.6-sol-1m')).toBe('gpt-5.6-sol')
		expect(resolveModel('claude-gpt-5.6-luna[1m]')).toBe('gpt-5.6-luna')
		expect(resolveModel('claude-gpt-5.6-luna')).toBe('gpt-5.6-luna')
		expect(resolveModel('unknown-model')).toBe('unknown-model')
		expect(resolveModel('unknown-model[1m]')).toBe('unknown-model')
		expect(withoutContextSuffix('claude-opus-4-8[1m]')).toBe('claude-opus-4-8')
	})

	test('keeps standard and 1M picker identities distinct', () => {
		expect(gatewayModel('claude-gpt-5.6-terra')).toEqual(
			expect.objectContaining({
				autoCompactTokenLimit: standardAutoCompactTokenLimit,
				contextWindow: standardContextWindow,
				id: 'claude-gpt-5.6-terra',
				maxOutputTokens,
				upstreamId: 'gpt-5.6-terra',
			}),
		)
		expect(gatewayModel('claude-gpt-5.6-terra-1m')).toEqual(
			expect.objectContaining({
				autoCompactTokenLimit: longAutoCompactTokenLimit,
				contextWindow: longContextWindow,
				id: 'claude-gpt-5.6-terra-1m',
				maxOutputTokens,
				upstreamId: 'gpt-5.6-terra',
			}),
		)
		expect(gatewayModel('claude-gpt-5.6-terra-1m[1m]')).toBe(
			gatewayModel('claude-gpt-5.6-terra-1m'),
		)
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
		expect(gatewayModel('claude-gpt-5.6-terra-1m')?.pricing.inputUsdPerMillion).toBe(2.5)
		expect(gatewayModel('claude-gpt-5.6-luna')?.pricing.outputUsdPerMillion).toBe(6)
		expect(gatewayModels.every((model) => !model.description.includes('$'))).toBe(true)
	})
})
