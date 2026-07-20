import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import {
	type CredentialProcessResult,
	createCredentialStore,
	credentialLocation,
	checkClaudeAuth,
	parseClaudeCredential,
} from './credentials.ts'

test('resolves the Claude Code credential file on Linux', () => {
	expect(
		credentialLocation({
			configDirectory: undefined,
			home: '/home/alice',
			platform: 'linux',
			username: 'alice',
		}),
	).toEqual({
		ok: true,
		value: {
			kind: 'file',
			lockPath: '/home/alice/.claude/.storage-write.lock',
			path: '/home/alice/.claude/.credentials.json',
		},
	})
})

test('resolves CLAUDE_CONFIG_DIR on Linux', () => {
	expect(
		credentialLocation({
			configDirectory: '/srv/claude',
			home: '/home/alice',
			platform: 'linux',
			username: 'alice',
		}),
	).toEqual({
		ok: true,
		value: {
			kind: 'file',
			lockPath: '/srv/claude/.storage-write.lock',
			path: '/srv/claude/.credentials.json',
		},
	})
})

test('uses native Windows profile paths', () => {
	expect(
		credentialLocation({
			configDirectory: undefined,
			home: 'C:\\Users\\Alice',
			platform: 'win32',
			username: 'Alice',
		}),
	).toEqual({
		ok: true,
		value: {
			kind: 'file',
			lockPath: 'C:\\Users\\Alice\\.claude\\.storage-write.lock',
			path: 'C:\\Users\\Alice\\.claude\\.credentials.json',
		},
	})
})

test('resolves CLAUDE_CONFIG_DIR with native Windows path semantics', () => {
	expect(
		credentialLocation({
			configDirectory: 'D:\\Claude',
			home: 'C:\\Users\\Alice',
			platform: 'win32',
			username: 'Alice',
		}),
	).toEqual({
		ok: true,
		value: {
			kind: 'file',
			lockPath: 'D:\\Claude\\.storage-write.lock',
			path: 'D:\\Claude\\.credentials.json',
		},
	})
})

test('resolves the default macOS Claude Code Keychain item', () => {
	expect(
		credentialLocation({
			configDirectory: undefined,
			home: '/Users/alice',
			platform: 'darwin',
			username: 'alice',
		}),
	).toEqual({
		ok: true,
		value: {
			account: 'alice',
			fallbackPath: '/Users/alice/.claude/.credentials.json',
			kind: 'keychain',
			lockPath: '/Users/alice/.claude/.storage-write.lock',
			service: 'Claude Code-credentials',
		},
	})
})

test('namespaces a macOS Keychain item for CLAUDE_CONFIG_DIR', () => {
	expect(
		credentialLocation({
			configDirectory: '/custom/claude',
			home: '/Users/alice',
			platform: 'darwin',
			username: 'alice',
		}),
	).toEqual({
		ok: true,
		value: {
			account: 'alice',
			fallbackPath: '/custom/claude/.credentials.json',
			kind: 'keychain',
			lockPath: '/custom/claude/.storage-write.lock',
			service: 'Claude Code-credentials-7427f042',
		},
	})
})

test('uses a bounded fallback account for unsafe macOS usernames', () => {
	const result = credentialLocation({
		configDirectory: undefined,
		home: '/Users/alice',
		platform: 'darwin',
		username: 'alice with spaces',
	})
	expect(result.ok).toBe(true)
	if (result.ok && result.value.kind === 'keychain') {
		expect(result.value.account).toBe('claude-code-user')
	}
})

test('rejects unsupported credential platforms', () => {
	const result = credentialLocation({
		configDirectory: undefined,
		home: '/home/alice',
		platform: 'freebsd',
		username: 'alice',
	})
	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.message).toBe('Claude credentials are unsupported on freebsd')
})

test('parses Claude Code OAuth credentials without changing the document', () => {
	const document = {
		claudeAiOauth: {
			accessToken: 'access-token',
			expiresAt: 1234,
			refreshToken: 'refresh-token',
			refreshTokenExpiresAt: 5678,
		},
		mcpOAuth: { server: { token: 'mcp-token' } },
	}
	const result = parseClaudeCredential(document)
	expect(result.ok).toBe(true)
	if (result.ok) {
		expect(result.value).toEqual({
			accessToken: 'access-token',
			document,
			expiresAt: 1234,
			refreshToken: 'refresh-token',
			refreshTokenExpiresAt: 5678,
		})
		expect(result.value.document).toBe(document)
	}
})

test('rejects a Claude Code credential document without an access token', () => {
	const result = parseClaudeCredential({ claudeAiOauth: { refreshToken: 'refresh-token' } })
	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.message).toBe('Claude subscription access token is missing')
})

test('startup auth accepts a usable access token without exposing it', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		const document = {
			claudeAiOauth: {
				accessToken: 'startup-access-token',
				expiresAt: 1_200_000,
			},
		}
		await writeFile(path, JSON.stringify(document), { mode: 0o600 })
		const credentialStore = createCredentialStore({
			kind: 'file',
			lockPath: join(directory, '.storage-write.lock'),
			path,
		})

		const result = await checkClaudeAuth({ ok: true, value: credentialStore }, 1_000_000)

		expect(result.ok).toBe(true)
		if (result.ok) {
			expect(result.value).toEqual({ credentialStore, source: 'file' })
			expect(JSON.stringify(result.value)).not.toContain('startup-access-token')
		}
		expect(await readFile(path, 'utf8')).toBe(JSON.stringify(document))
	})
})

test('startup auth accepts an expired access token with a usable refresh token', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		await writeFile(
			path,
			JSON.stringify({
				claudeAiOauth: {
					accessToken: 'expired-access-token',
					expiresAt: 900_000,
					refreshToken: 'usable-refresh-token',
					refreshTokenExpiresAt: 1_100_000,
				},
			}),
			{ mode: 0o600 },
		)
		const credentialStore = createCredentialStore({
			kind: 'file',
			lockPath: join(directory, '.storage-write.lock'),
			path,
		})

		const result = await checkClaudeAuth({ ok: true, value: credentialStore }, 1_000_000)

		expect(result.ok).toBe(true)
	})
})

test('startup auth rejects an expiring access token without a refresh token', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		await writeFile(
			path,
			JSON.stringify({
				claudeAiOauth: { accessToken: 'expiring-access-token', expiresAt: 1_030_000 },
			}),
			{ mode: 0o600 },
		)
		const credentialStore = createCredentialStore({
			kind: 'file',
			lockPath: join(directory, '.storage-write.lock'),
			path,
		})

		const result = await checkClaudeAuth({ ok: true, value: credentialStore }, 1_000_000)

		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.error.message).toBe(
				'Claude access token is expired and no refresh token is available; run `claude auth login`',
			)
		}
	})
})

test('startup auth rejects an expired refresh token', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		await writeFile(
			path,
			JSON.stringify({
				claudeAiOauth: {
					accessToken: 'expired-access-token',
					expiresAt: 900_000,
					refreshToken: 'expired-refresh-token',
					refreshTokenExpiresAt: 999_999,
				},
			}),
			{ mode: 0o600 },
		)
		const credentialStore = createCredentialStore({
			kind: 'file',
			lockPath: join(directory, '.storage-write.lock'),
			path,
		})

		const result = await checkClaudeAuth({ ok: true, value: credentialStore }, 1_000_000)

		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.error.message).toBe('Claude refresh token is expired; run `claude auth login`')
		}
	})
})

test('startup auth reports an unreadable Claude store before server startup', async () => {
	await withTemporaryDirectory(async (directory) => {
		const credentialStore = createCredentialStore({
			kind: 'file',
			lockPath: join(directory, '.storage-write.lock'),
			path: join(directory, '.credentials.json'),
		})

		const result = await checkClaudeAuth({ ok: true, value: credentialStore }, 1_000_000)

		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.error.message).toBe(
				'Unable to read Claude subscription credentials; run `claude auth login`',
			)
		}
	})
})

const credentialDocument = (accessToken = 'access-token', refreshToken = 'refresh-token') => ({
	claudeAiOauth: {
		accessToken,
		expiresAt: Date.now() + 60_000,
		refreshToken,
		refreshTokenExpiresAt: Date.now() + 120_000,
	},
	mcpOAuth: { example: { accessToken: 'mcp-access-token' } },
})

const withTemporaryDirectory = async (run: (directory: string) => Promise<void>): Promise<void> => {
	const directory = await mkdtemp(join(tmpdir(), 'claudex-credentials-'))
	try {
		await run(directory)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
}

test('file store refuses a missing Claude Code credential file', async () => {
	await withTemporaryDirectory(async (directory) => {
		const store = createCredentialStore({
			kind: 'file',
			lockPath: join(directory, '.storage-write.lock'),
			path: join(directory, '.credentials.json'),
		})
		const result = await store.read()
		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.error.message).toBe('Unable to read Claude subscription credentials')
		}
		expect(await readdir(directory)).toEqual([])
	})
})

test('file store conditionally updates the existing document as mode 0600', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		const lockPath = join(directory, '.storage-write.lock')
		const original = credentialDocument()
		await writeFile(path, JSON.stringify(original), { mode: 0o644 })
		const store = createCredentialStore({ kind: 'file', lockPath, path })
		const loaded = await store.read()
		expect(loaded.ok).toBe(true)
		if (!loaded.ok) return

		const updated = await loaded.value.update('refresh-token', {
			accessToken: 'rotated-access-token',
			expiresAt: 42,
			refreshToken: 'rotated-refresh-token',
			refreshTokenExpiresAt: 84,
		})

		expect(updated.ok).toBe(true)
		if (updated.ok) expect(updated.value.accessToken).toBe('rotated-access-token')
		const persisted = JSON.parse(await readFile(path, 'utf8'))
		expect(persisted).toEqual({
			claudeAiOauth: {
				accessToken: 'rotated-access-token',
				expiresAt: 42,
				refreshToken: 'rotated-refresh-token',
				refreshTokenExpiresAt: 84,
			},
			mcpOAuth: original.mcpOAuth,
		})
		expect((await stat(path)).mode & 0o777).toBe(0o600)
		expect(await readdir(directory)).toEqual(['.credentials.json'])
	})
})

test('file store keeps a credential rotated by another process', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		const lockPath = join(directory, '.storage-write.lock')
		const current = credentialDocument('newer-access-token', 'newer-refresh-token')
		await writeFile(path, JSON.stringify(current), { mode: 0o600 })
		const store = createCredentialStore({ kind: 'file', lockPath, path })
		const loaded = await store.read()
		expect(loaded.ok).toBe(true)
		if (!loaded.ok) return

		const updated = await loaded.value.update('stale-refresh-token', {
			accessToken: 'stale-access-token',
			refreshToken: 'stale-rotated-token',
		})

		expect(updated.ok).toBe(true)
		if (updated.ok) expect(updated.value.accessToken).toBe('newer-access-token')
		expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(current)
	})
})

test('file store does not write when the Claude Code storage lock is held', async () => {
	await withTemporaryDirectory(async (directory) => {
		const path = join(directory, '.credentials.json')
		const lockPath = join(directory, '.storage-write.lock')
		const original = credentialDocument()
		await writeFile(path, JSON.stringify(original), { mode: 0o600 })
		await mkdir(lockPath)
		const store = createCredentialStore(
			{ kind: 'file', lockPath, path },
			{ lockAttempts: 1, sleep: () => Promise.resolve() },
		)
		const loaded = await store.read()
		expect(loaded.ok).toBe(true)
		if (!loaded.ok) return

		const updated = await loaded.value.update('refresh-token', {
			accessToken: 'rotated-access-token',
			refreshToken: 'rotated-refresh-token',
		})

		expect(updated.ok).toBe(false)
		if (!updated.ok) {
			expect(updated.error.message).toBe('Unable to lock Claude credential storage')
		}
		expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(original)
	})
})

interface CapturedSecurityCall {
	readonly args: readonly string[]
	readonly input: string | undefined
}

const keychainLocation = (directory: string) => ({
	account: 'alice',
	fallbackPath: join(directory, '.credentials.json'),
	kind: 'keychain' as const,
	lockPath: join(directory, '.storage-write.lock'),
	service: 'Claude Code-credentials',
})

test('keychain store reads the exact Claude Code service without a shell', async () => {
	await withTemporaryDirectory(async (directory) => {
		const calls: CapturedSecurityCall[] = []
		const runSecurity = (
			args: readonly string[],
			input?: string,
		): Promise<CredentialProcessResult> => {
			calls.push({ args, input })
			return Promise.resolve({
				exitCode: 0,
				stderr: '',
				stdout: JSON.stringify(credentialDocument()),
				timedOut: false,
			})
		}
		const result = await createCredentialStore(keychainLocation(directory), {
			runSecurity,
		}).read()

		expect(result.ok).toBe(true)
		expect(calls).toEqual([
			{
				args: ['find-generic-password', '-a', 'alice', '-w', '-s', 'Claude Code-credentials'],
				input: undefined,
			},
		])
	})
})

test('keychain store uses only an existing Claude Code file fallback when the item is absent', async () => {
	await withTemporaryDirectory(async (directory) => {
		const location = keychainLocation(directory)
		await writeFile(location.fallbackPath, JSON.stringify(credentialDocument()), { mode: 0o600 })
		const result = await createCredentialStore(location, {
			runSecurity: () =>
				Promise.resolve({ exitCode: 44, stderr: 'secret diagnostic', stdout: '', timedOut: false }),
		}).read()

		expect(result.ok).toBe(true)
		if (result.ok) expect(result.value.source).toBe('file')
	})
})

test('keychain store uses an existing file fallback when Keychain is unavailable', async () => {
	await withTemporaryDirectory(async (directory) => {
		const location = keychainLocation(directory)
		await writeFile(location.fallbackPath, JSON.stringify(credentialDocument()), { mode: 0o600 })
		const result = await createCredentialStore(location, {
			runSecurity: () =>
				Promise.resolve({ exitCode: 36, stderr: 'secret diagnostic', stdout: '', timedOut: false }),
		}).read()

		expect(result.ok).toBe(true)
		if (result.ok) expect(result.value.source).toBe('file')
	})
})

test('keychain store re-reads and updates the existing item through stdin', async () => {
	await withTemporaryDirectory(async (directory) => {
		const calls: CapturedSecurityCall[] = []
		const runSecurity = (
			args: readonly string[],
			input?: string,
		): Promise<CredentialProcessResult> => {
			calls.push({ args, input })
			return Promise.resolve({
				exitCode: 0,
				stderr: '',
				stdout: args[0] === 'find-generic-password' ? JSON.stringify(credentialDocument()) : '',
				timedOut: false,
			})
		}
		const store = createCredentialStore(keychainLocation(directory), { runSecurity })
		const loaded = await store.read()
		expect(loaded.ok).toBe(true)
		if (!loaded.ok) return

		const updated = await loaded.value.update('refresh-token', {
			accessToken: 'rotated-access-token',
			refreshToken: 'rotated-refresh-token',
		})

		expect(updated.ok).toBe(true)
		expect(calls).toHaveLength(3)
		expect(calls[2]?.args).toEqual(['-i'])
		expect(calls[2]?.input).toContain('add-generic-password -U -a "alice"')
		expect(calls[2]?.input).toContain(Buffer.from('rotated-access-token').toString('hex'))
	})
})

test('keychain store suppresses raw diagnostics when an update fails', async () => {
	await withTemporaryDirectory(async (directory) => {
		let calls = 0
		const runSecurity = (): Promise<CredentialProcessResult> => {
			calls += 1
			return Promise.resolve(
				calls < 3
					? {
							exitCode: 0,
							stderr: '',
							stdout: JSON.stringify(credentialDocument()),
							timedOut: false,
						}
					: {
							exitCode: 1,
							stderr: 'access-token secret diagnostic',
							stdout: '',
							timedOut: false,
						},
			)
		}
		const store = createCredentialStore(keychainLocation(directory), { runSecurity })
		const loaded = await store.read()
		expect(loaded.ok).toBe(true)
		if (!loaded.ok) return
		const updated = await loaded.value.update('refresh-token', {
			accessToken: 'rotated-access-token',
			refreshToken: 'rotated-refresh-token',
		})

		expect(updated.ok).toBe(false)
		if (!updated.ok) {
			expect(updated.error.message).toBe('Unable to update Claude credentials in macOS Keychain')
			expect(updated.error.cause).toBeUndefined()
		}
	})
})

test('keychain store uses Claude Code direct arguments for a large existing item', async () => {
	await withTemporaryDirectory(async (directory) => {
		const calls: CapturedSecurityCall[] = []
		const document = {
			...credentialDocument(),
			mcpOAuth: { large: { accessToken: 'x'.repeat(5000) } },
		}
		const runSecurity = (
			args: readonly string[],
			input?: string,
		): Promise<CredentialProcessResult> => {
			calls.push({ args, input })
			return Promise.resolve({
				exitCode: 0,
				stderr: '',
				stdout: args[0] === 'find-generic-password' ? JSON.stringify(document) : '',
				timedOut: false,
			})
		}
		const store = createCredentialStore(keychainLocation(directory), { runSecurity })
		const loaded = await store.read()
		expect(loaded.ok).toBe(true)
		if (!loaded.ok) return

		const updated = await loaded.value.update('refresh-token', {
			accessToken: 'rotated-access-token',
			refreshToken: 'rotated-refresh-token',
		})

		expect(updated.ok).toBe(true)
		expect(calls[2]?.args[0]).toBe('add-generic-password')
		expect(calls[2]?.args.at(-2)).toBe('-X')
		expect(calls[2]?.input).toBeUndefined()
	})
})
