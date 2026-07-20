import { rm, stat } from 'node:fs/promises'

import { expect, test } from 'bun:test'

import { openSessionControlStore, SessionControlStore } from './control.ts'

const sessionId = '22b6b315-b375-4ca4-84c5-3f1f34d84c6b'

test('requires confirmation before toggling fast mode', () => {
	const controls = new SessionControlStore()
	const warning = controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	expect(warning).toEqual({
		ok: true,
		value: {
			message:
				'Fast mode is OFF. Enabling it selects the Codex priority service tier and can increase usage. Context window will not change. Run /claudex:fast again within 5 minutes to confirm.',
			settings: { compaction: 'claude', contextWindow: 'auto', fast: false },
		},
	})
	expect(controls.settings(sessionId)).toEqual({
		compaction: 'claude',
		contextWindow: 'auto',
		fast: false,
	})

	const enabled = controls.apply({ argument: '', command: 'fast', session_id: sessionId })
	expect(enabled.ok && enabled.value.message).toContain('Fast mode ON')
	expect(controls.settings(sessionId)).toEqual({
		compaction: 'claude',
		contextWindow: 'auto',
		fast: true,
	})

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
	expect(longWarning.ok && longWarning.value.message).toContain(
		'Repeat exactly within 5 minutes to confirm: /claudex:contextwindow 1m',
	)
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
	expect(controls.settings(sessionId)).toEqual({
		compaction: 'claude',
		contextWindow: 'auto',
		fast: false,
	})
})

test('reports and immediately changes the compaction mode', () => {
	const controls = new SessionControlStore()
	const status = controls.apply({ argument: '', command: 'compaction', session_id: sessionId })
	expect(status).toEqual({
		ok: true,
		value: {
			message: 'Compaction mode is claude.',
			settings: { compaction: 'claude', contextWindow: 'auto', fast: false },
		},
	})
	const codex = controls.apply({
		argument: 'codex',
		command: 'compaction',
		session_id: sessionId,
	})
	expect(codex).toEqual({
		ok: true,
		value: {
			message:
				'Compaction mode set to codex. The next built-in /compact will use Codex app-server compaction.',
			settings: { compaction: 'codex', contextWindow: 'auto', fast: false },
		},
	})
	expect(
		controls.apply({ argument: 'native', command: 'compaction', session_id: sessionId }),
	).toEqual(expect.objectContaining({ ok: false }))
})

test('persists confirmed session controls across gateway restarts', async () => {
	const directory = `/tmp/claudex-controls-${crypto.randomUUID()}`
	const path = `${directory}/session-controls.json`
	try {
		const opened = await openSessionControlStore({ path })
		expect(opened.ok).toBe(true)
		if (!opened.ok) return
		opened.value.apply({ argument: '252k', command: 'contextwindow', session_id: sessionId })
		opened.value.apply({ argument: '252k', command: 'contextwindow', session_id: sessionId })
		opened.value.apply({ argument: 'codex', command: 'compaction', session_id: sessionId })
		expect((await opened.value.save()).ok).toBe(true)

		const restarted = await openSessionControlStore({ path })
		expect(restarted.ok).toBe(true)
		if (!restarted.ok) return
		expect(restarted.value.settings(sessionId)).toEqual({
			compaction: 'codex',
			contextWindow: 'standard',
			fast: false,
		})
		expect((await stat(path)).mode & 0o777).toBe(0o600)

		restarted.value.apply({ command: 'session_end', session_id: sessionId })
		expect((await restarted.value.save()).ok).toBe(true)
		const cleared = await openSessionControlStore({ path })
		expect(cleared.ok && cleared.value.settings(sessionId)).toEqual({
			compaction: 'claude',
			contextWindow: 'auto',
			fast: false,
		})
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('migrates schema-1 session controls with Claude compaction as the default', async () => {
	const directory = `/tmp/claudex-controls-${crypto.randomUUID()}`
	const path = `${directory}/session-controls.json`
	try {
		await Bun.write(
			path,
			JSON.stringify({
				sessions: [{ sessionId, settings: { contextWindow: 'long', fast: true } }],
				version: 1,
			}),
		)
		const opened = await openSessionControlStore({ path })
		expect(opened.ok).toBe(true)
		if (!opened.ok) return
		expect(opened.value.settings(sessionId)).toEqual({
			compaction: 'claude',
			contextWindow: 'long',
			fast: true,
		})
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})
