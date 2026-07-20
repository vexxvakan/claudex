import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { contextMeterHint, selectedGatewayModel } from './control.ts'

test('finds the latest canonical gateway model without reading the whole transcript', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'claudex-control-'))
	const path = join(directory, 'session.jsonl')
	try {
		await writeFile(
			path,
			[
				'x'.repeat(300_000),
				JSON.stringify({ message: { model: 'claude-gpt-5.6-sol' }, type: 'assistant' }),
				JSON.stringify({
					message: {
						content:
							'<local-command-stdout>Set model to GPT 5.6 Terra and saved</local-command-stdout>',
					},
					type: 'user',
				}),
			].join('\n'),
		)
		expect(await selectedGatewayModel(path)).toBe('claude-gpt-5.6-terra')
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('explains how to synchronize Claude Code context without inventing an alias', () => {
	expect(contextMeterHint('long', 'claude-gpt-5.6-terra')).toBe(
		' Claude Code cannot update /context from this hook. Run /model claude-gpt-5.6-terra[1m] to make its meter show 1M; [1m] is a client annotation and Claudex still receives claude-gpt-5.6-terra.',
	)
	expect(contextMeterHint('standard', 'claude-gpt-5.6-terra')).toBe(
		' Claude Code cannot update /context from this hook. Run /model claude-gpt-5.6-terra to remove its 1M client annotation. Claude Code will show its 200K fallback; Claudex still uses the reported 272K profile.',
	)
	expect(contextMeterHint('long', undefined)).toContain('reselect the current GPT route with [1m]')
})
