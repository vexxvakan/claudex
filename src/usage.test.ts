import { describe, expect, test } from 'bun:test'

import { gatewayModel } from './model-catalog.ts'
import { estimateCost, UsageAccumulator } from './usage.ts'

describe('usage cost accounting', () => {
	test('prices uncached, cached, and output tokens from the model catalog', () => {
		const pricing = gatewayModel('claude-gpt-5.6-terra')?.pricing
		expect(pricing).toBeDefined()
		if (pricing === undefined) return
		expect(
			estimateCost(
				{ cachedInputTokens: 200_000, inputTokens: 1_000_000, outputTokens: 100_000 },
				pricing,
			),
		).toEqual({ estimatedCostUsd: 6.35, longContextPricing: true })
	})

	test('uses standard rates at the long-context threshold', () => {
		const pricing = gatewayModel('claude-gpt-5.6-luna-1m[1m]')?.pricing
		expect(pricing).toBeDefined()
		if (pricing === undefined) return
		expect(
			estimateCost(
				{ cachedInputTokens: 72_000, inputTokens: 272_000, outputTokens: 10_000 },
				pricing,
			),
		).toEqual({ estimatedCostUsd: 0.2672, longContextPricing: false })
	})

	test('accumulates canonical per-model and session snapshots', () => {
		const usage = new UsageAccumulator('2026-07-18T00:00:00.000Z')
		expect(
			usage.record(
				'claude-gpt-5.6-luna-1m[1m]',
				{ cachedInputTokens: 80_000, inputTokens: 100_000, outputTokens: 1_000 },
				'2026-07-18T00:01:00.000Z',
			),
		).toEqual({
			estimated_cost_usd: 0.034,
			long_context_pricing: false,
			model: 'claude-gpt-5.6-luna-1m[1m]',
		})
		expect(
			usage.record(
				'claude-gpt-5.6-sol',
				{ cachedInputTokens: 0, inputTokens: 10_000, outputTokens: 2_000 },
				'2026-07-18T00:02:00.000Z',
			),
		).toEqual({
			estimated_cost_usd: 0.11,
			long_context_pricing: false,
			model: 'claude-gpt-5.6-sol',
		})
		expect(usage.snapshot()).toEqual({
			cache_read_input_tokens: 80_000,
			estimated_cost_usd: 0.144,
			input_tokens: 30_000,
			models: [
				{
					cache_read_input_tokens: 80_000,
					estimated_cost_usd: 0.034,
					input_tokens: 20_000,
					model: 'claude-gpt-5.6-luna-1m[1m]',
					output_tokens: 1_000,
					total_input_tokens: 100_000,
					turns: 1,
				},
				{
					cache_read_input_tokens: 0,
					estimated_cost_usd: 0.11,
					input_tokens: 10_000,
					model: 'claude-gpt-5.6-sol',
					output_tokens: 2_000,
					total_input_tokens: 10_000,
					turns: 1,
				},
			],
			output_tokens: 3_000,
			started_at: '2026-07-18T00:00:00.000Z',
			total_input_tokens: 110_000,
			turns: 2,
			updated_at: '2026-07-18T00:02:00.000Z',
		})
	})

	test('does not invent a price for an unknown model', () => {
		const usage = new UsageAccumulator()
		expect(
			usage.record('unknown', { cachedInputTokens: 0, inputTokens: 10, outputTokens: 10 }),
		).toBeUndefined()
		expect(usage.snapshot().turns).toBe(0)
	})
})
