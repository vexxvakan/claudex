import { expect, test } from 'bun:test'

import { formatLog } from './log.ts'

const timestamp = '2026-07-18T00:00:00.000Z'

test('formats the stable JSON runtime schema', () => {
	expect(
		JSON.parse(
			formatLog(
				'request.complete',
				{ cache_hit: true, input_tokens: 2814, request_id: 'request-1' },
				{ format: 'json', timestamp },
			),
		),
	).toEqual({
		cache_hit: true,
		event: 'request.complete',
		input_tokens: 2814,
		request_id: 'request-1',
		timestamp,
	})
})

test('formats compact pretty events with optional color', () => {
	expect(
		formatLog(
			'codex.turn.complete',
			{ cache_hit: true, input_tokens: 12 },
			{ colors: false, timestamp },
		),
	).toBe(
		[
			`${timestamp} ◆ info claudex › codex turn.complete`,
			'  ├─ cache_hit: true',
			'  └─ input_tokens: 12',
		].join('\n'),
	)
	expect(
		formatLog(
			'config.warning',
			{ warning: 'careful' },
			{ colors: true, level: 'warning', timestamp },
		),
	).toContain('\u001b[1m\u001b[3m\u001b[38;2;251;191;36mclaudex › config\u001b[0m')
})
