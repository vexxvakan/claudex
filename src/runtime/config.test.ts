import { chmod, mkdir, rm } from 'node:fs/promises'

import { expect, test } from 'bun:test'

import { loadClientConfig, parseConfig } from './config.ts'

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'

const tempDirectory = (): string => {
	return `/tmp/claudex-config-${crypto.randomUUID()}`
}

test('discovers the Claude client ID and persists a private config file', async () => {
	const directory = tempDirectory()
	const claudePath = `${directory}/claude`
	const configPath = `${directory}/home/.claudex/config.json`
	await mkdir(directory, { recursive: true })
	await Bun.write(
		claudePath,
		[
			'https://platform.claude.com/v1/oauth/token',
			'https://platform.claude.com/oauth/code/callback',
			CLAUDE_ID,
			'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
		].join('\0'),
	)
	await chmod(claudePath, 0o700)

	try {
		const result = await loadClientConfig({ claudePath, configPath })
		expect(result).toEqual({
			ok: true,
			value: {
				config: { claudeClientId: CLAUDE_ID },
				warnings: [],
			},
		})
		expect(await Bun.file(configPath).json()).toEqual({
			claudeClientId: CLAUDE_ID,
		})
		expect((await Bun.file(configPath).stat()).mode & 0o777).toBe(0o600)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('uses the last valid config when executable discovery fails', async () => {
	const directory = tempDirectory()
	const configPath = `${directory}/.claudex/config.json`
	await mkdir(`${directory}/.claudex`, { recursive: true })
	await Bun.write(
		configPath,
		JSON.stringify({ claudeClientId: CLAUDE_ID, codexClientId: 'legacy-value-is-ignored' }),
	)

	try {
		const result = await loadClientConfig({
			claudePath: `${directory}/missing-claude`,
			configPath,
		})
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.value.config).toEqual({
			claudeClientId: CLAUDE_ID,
		})
		expect(result.value.warnings).toHaveLength(1)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('rejects an invalid saved Claude client ID', () => {
	expect(parseConfig({ claudeClientId: 'not-a-uuid' }).ok).toBe(false)
})
