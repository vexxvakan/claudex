import { chmod, mkdir, rm } from 'node:fs/promises'

import { expect, test } from 'bun:test'

import { loadClientConfig, parseConfig } from './config.ts'

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'
const CODEX_ID = 'app_ABCDEFGHIJKLMNOPQRSTUVWXYZ'

function tempDirectory(): string {
	return `/tmp/claudex-config-${crypto.randomUUID()}`
}

test('discovers both client IDs and persists a private config file', async () => {
	const directory = tempDirectory()
	const claudePath = `${directory}/claude`
	const codexPath = `${directory}/codex`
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
	await Bun.write(codexPath, `prefix\0${CODEX_ID}\0https://auth.openai.com/oauth/token\0suffix`)
	await Promise.all([chmod(claudePath, 0o700), chmod(codexPath, 0o700)])

	try {
		const result = await loadClientConfig({ claudePath, codexPath, configPath })
		expect(result).toEqual({
			ok: true,
			value: {
				config: { claudeClientId: CLAUDE_ID, codexClientId: CODEX_ID },
				warnings: [],
			},
		})
		expect(await Bun.file(configPath).json()).toEqual({
			claudeClientId: CLAUDE_ID,
			codexClientId: CODEX_ID,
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
		JSON.stringify({ claudeClientId: CLAUDE_ID, codexClientId: CODEX_ID }),
	)

	try {
		const result = await loadClientConfig({
			claudePath: `${directory}/missing-claude`,
			codexPath: `${directory}/missing-codex`,
			configPath,
		})
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.value.config).toEqual({
			claudeClientId: CLAUDE_ID,
			codexClientId: CODEX_ID,
		})
		expect(result.value.warnings).toHaveLength(2)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('rejects invalid saved client IDs', () => {
	expect(parseConfig({ claudeClientId: 'not-a-uuid', codexClientId: 'not-an-app-id' }).ok).toBe(
		false,
	)
})
