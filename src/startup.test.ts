import { expect, test } from 'bun:test'

import { fail, ok } from './shared/result.ts'
import { startUpstreams } from './startup.ts'

test('starts Codex before checking Claude authentication', async () => {
	const events: string[] = []
	const appServer = { close: () => Promise.resolve() }
	const claudeAuth = { source: 'keychain' as const }

	const result = await startUpstreams({
		checkClaudeAuth: () => {
			events.push('claude')
			return Promise.resolve(ok(claudeAuth))
		},
		startAppServer: () => {
			events.push('codex')
			return Promise.resolve(ok(appServer))
		},
	})

	expect(events).toEqual(['codex', 'claude'])
	expect(result).toEqual({ ok: true, value: { appServer, claudeAuth } })
})

test('does not check Claude when Codex startup fails', async () => {
	let checkedClaude = false
	const result = await startUpstreams({
		checkClaudeAuth: () => {
			checkedClaude = true
			return Promise.resolve(ok({ source: 'file' as const }))
		},
		startAppServer: () => Promise.resolve(fail('Codex failed')),
	})

	expect(checkedClaude).toBe(false)
	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.boundary).toBe('codex')
})

test('closes Codex when the subsequent Claude check fails', async () => {
	let closeCount = 0
	const result = await startUpstreams({
		checkClaudeAuth: () => Promise.resolve(fail('Claude failed')),
		startAppServer: () =>
			Promise.resolve(
				ok({
					close: () => {
						closeCount += 1
						return Promise.resolve()
					},
				}),
			),
	})

	expect(closeCount).toBe(1)
	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.boundary).toBe('claude')
})
