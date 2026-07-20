import { expect, test } from 'bun:test'

import { SessionControlStore } from './control.ts'

const sessionId = '22b6b315-b375-4ca4-84c5-3f1f34d84c6b'

test('requires confirmation before toggling fast mode', () => {
	const controls = new SessionControlStore()
	const warning = controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	expect(warning).toEqual({
		ok: true,
		value: {
			message:
				'Fast mode is OFF. Enabling it selects the Codex priority service tier and can increase usage. Context window will not change. Run /claudex:fast again within 5 minutes to confirm.',
			settings: { contextWindow: 'auto', fast: false },
		},
	})
	expect(controls.settings(sessionId)).toEqual({ contextWindow: 'auto', fast: false })

	const enabled = controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	expect(enabled.ok && enabled.value.message).toContain('Fast mode ON')
	expect(controls.settings(sessionId)).toEqual({ contextWindow: 'auto', fast: true })

	const disableWarning = controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	expect(disableWarning.ok && disableWarning.value.settings.fast).toBe(true)
	const disabled = controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	expect(disabled.ok && disabled.value.settings.fast).toBe(false)
})

test('offers only 1m and 252k and confirms each context change', () => {
	const controls = new SessionControlStore()
	const longWarning = controls.apply({
		argument: '1m',
		command: 'contextwindow',
		session_id: sessionId,
	})
	expect(longWarning.ok && longWarning.value.settings.contextWindow).toBe('auto')
	expect(longWarning.ok && longWarning.value.message).toContain('full current history')
	const long = controls.apply({
		argument: '1m',
		command: 'contextwindow',
		session_id: sessionId,
	})
	expect(long.ok && long.value.settings.contextWindow).toBe('long')
	expect(long.ok && long.value.message).toContain('new Codex thread')

	const standardWarning = controls.apply({
		argument: '252k',
		command: 'contextwindow',
		session_id: sessionId,
	})
	expect(standardWarning.ok && standardWarning.value.settings.contextWindow).toBe('long')
	expect(standardWarning.ok && standardWarning.value.message).toContain(
		'272,000 configured, 258,400 effective, and compacts at 244,800',
	)
	const standard = controls.apply({
		argument: '252k',
		command: 'contextwindow',
		session_id: sessionId,
	})
	expect(standard.ok && standard.value.settings.contextWindow).toBe('standard')
	expect(standard.ok && standard.value.message).toBe(
		'Context set to 252K. A new Codex thread will receive the full current history on the next independent turn. Fast mode unchanged.',
	)
	for (const argument of ['', '272k', 'auto', 'status']) {
		expect(controls.apply({ argument, command: 'contextwindow', session_id: sessionId })).toEqual(
			expect.objectContaining({ ok: false }),
		)
	}
})

test('rejects invalid controls and clears ended sessions', () => {
	const controls = new SessionControlStore()
	expect(controls.apply({ argument: 'turbo', command: 'fast', session_id: sessionId })).toEqual(
		expect.objectContaining({ ok: false }),
	)
	expect(
		controls.apply({ argument: '1m', command: 'contextwindow', session_id: '../bad' }),
	).toEqual(expect.objectContaining({ ok: false }))
	controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	controls.apply({ command: 'session_end', session_id: sessionId })
	expect(controls.settings(sessionId)).toEqual({ contextWindow: 'auto', fast: false })
})
