import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { posix, win32 } from 'node:path'

import { writePrivateJson } from '../runtime/private-file.ts'
import { type Result, fail, ok } from '../shared/result.ts'
import { isRecord, nonEmpty } from '../shared/value.ts'

const KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/
const KEYCHAIN_COMMAND_LIMIT = 4032
const KEYCHAIN_ITEM_MISSING = 44
const KEYCHAIN_UNAVAILABLE = 36
const KEYCHAIN_TIMEOUT_MS = 2000
const REFRESH_WINDOW_MS = 60_000

export interface CredentialDocument {
	readonly claudeAiOauth?: Readonly<Record<string, unknown>>
	readonly [key: string]: unknown
}

export interface StoredClaudeCredential {
	readonly accessToken: string
	readonly document: CredentialDocument
	readonly expiresAt?: number
	readonly refreshToken?: string
	readonly refreshTokenExpiresAt?: number
}

export interface OAuthCredentialUpdate {
	readonly accessToken: string
	readonly expiresAt?: number
	readonly refreshToken: string
	readonly refreshTokenExpiresAt?: number
}

export interface LoadedClaudeCredential extends StoredClaudeCredential {
	readonly source: 'file' | 'keychain'
	readonly update: (
		expectedRefreshToken: string,
		next: OAuthCredentialUpdate,
	) => Promise<Result<LoadedClaudeCredential>>
}

export interface ClaudeCredentialStore {
	readonly read: () => Promise<Result<LoadedClaudeCredential>>
}

export interface ClaudeAuthStatus {
	readonly credentialStore: ClaudeCredentialStore
	readonly source: LoadedClaudeCredential['source']
}

export const shouldRefreshClaudeCredential = (
	credential: StoredClaudeCredential,
	now = Date.now(),
): boolean => credential.expiresAt !== undefined && credential.expiresAt <= now + REFRESH_WINDOW_MS

export interface CredentialProcessResult {
	readonly exitCode: number
	readonly stderr: string
	readonly stdout: string
	readonly timedOut: boolean
}

export type CredentialProcessRunner = (
	args: readonly string[],
	input?: string,
) => Promise<CredentialProcessResult>

interface CredentialDependencies {
	readonly lockAttempts?: number
	readonly runSecurity?: CredentialProcessRunner
	readonly sleep?: (milliseconds: number) => Promise<void>
}

export type CredentialLocation =
	| {
			readonly kind: 'file'
			readonly lockPath: string
			readonly path: string
	  }
	| {
			readonly account: string
			readonly fallbackPath: string
			readonly kind: 'keychain'
			readonly lockPath: string
			readonly service: string
	  }

interface CredentialLocationOptions {
	readonly configDirectory: string | undefined
	readonly home: string
	readonly platform: NodeJS.Platform
	readonly username: string
}

export const credentialLocation = (
	options: CredentialLocationOptions,
): Result<CredentialLocation> => {
	if (!['darwin', 'linux', 'win32'].includes(options.platform)) {
		return fail(`Claude credentials are unsupported on ${options.platform}`, 500)
	}
	const path = options.platform === 'win32' ? win32 : posix
	const directory =
		options.configDirectory === undefined
			? path.join(options.home, '.claude')
			: options.configDirectory.normalize('NFC')
	const credentialsPath = path.join(directory, '.credentials.json')
	const lockPath = path.join(directory, '.storage-write.lock')
	if (options.platform !== 'darwin') {
		return ok({ kind: 'file', lockPath, path: credentialsPath })
	}
	const account = KEYCHAIN_ACCOUNT_PATTERN.test(options.username)
		? options.username
		: 'claude-code-user'
	const suffix =
		options.configDirectory === undefined
			? ''
			: `-${createHash('sha256').update(directory).digest('hex').slice(0, 8)}`
	return ok({
		account,
		fallbackPath: credentialsPath,
		kind: 'keychain',
		lockPath,
		service: `Claude Code-credentials${suffix}`,
	})
}

export const parseClaudeCredential = (value: unknown): Result<StoredClaudeCredential> => {
	if (!isRecord(value) || !isRecord(value.claudeAiOauth)) {
		return fail('Claude subscription credentials are missing', 502)
	}
	const accessToken = value.claudeAiOauth.accessToken
	if (typeof accessToken !== 'string' || accessToken.length === 0) {
		return fail('Claude subscription access token is missing', 502)
	}
	const expiresAt = value.claudeAiOauth.expiresAt
	const refreshToken = value.claudeAiOauth.refreshToken
	const refreshTokenExpiresAt = value.claudeAiOauth.refreshTokenExpiresAt
	return ok({
		accessToken,
		document: value,
		...(typeof expiresAt === 'number' ? { expiresAt } : {}),
		...(typeof refreshToken === 'string' && refreshToken.length > 0 ? { refreshToken } : {}),
		...(typeof refreshTokenExpiresAt === 'number' ? { refreshTokenExpiresAt } : {}),
	})
}

interface CredentialBackend {
	readonly readStored: () => Promise<Result<StoredClaudeCredential>>
	readonly source: 'file' | 'keychain'
	readonly updateStored: (
		expectedRefreshToken: string,
		next: OAuthCredentialUpdate,
	) => Promise<Result<StoredClaudeCredential>>
}

const bindCredential = (
	backend: CredentialBackend,
	credential: StoredClaudeCredential,
): LoadedClaudeCredential => ({
	...credential,
	source: backend.source,
	update: (expectedRefreshToken, next) =>
		backend
			.updateStored(expectedRefreshToken, next)
			.then((updated) => (updated.ok ? ok(bindCredential(backend, updated.value)) : updated)),
})

const readFileCredential = (path: string): Promise<Result<StoredClaudeCredential>> =>
	Bun.file(path)
		.json()
		.then(parseClaudeCredential)
		.catch((error: unknown) => fail('Unable to read Claude subscription credentials', 502, error))

const mergeCredential = (
	current: StoredClaudeCredential,
	next: OAuthCredentialUpdate,
): Result<StoredClaudeCredential> => {
	const nextOAuth = {
		...current.document.claudeAiOauth,
		accessToken: next.accessToken,
		refreshToken: next.refreshToken,
		...(next.expiresAt === undefined ? {} : { expiresAt: next.expiresAt }),
		...(next.refreshTokenExpiresAt === undefined
			? {}
			: { refreshTokenExpiresAt: next.refreshTokenExpiresAt }),
	}
	return parseClaudeCredential({ ...current.document, claudeAiOauth: nextOAuth })
}

const errorCode = (error: unknown): string | undefined =>
	isRecord(error) && typeof error.code === 'string' ? error.code : undefined

const withStorageLock = async <T>(
	lockPath: string,
	dependencies: CredentialDependencies,
	operation: () => Promise<Result<T>>,
): Promise<Result<T>> => {
	const attempts = dependencies.lockAttempts ?? 10
	const sleep = dependencies.sleep ?? ((milliseconds) => Bun.sleep(milliseconds))
	const acquire = async (attempt: number): Promise<Result<void>> => {
		try {
			await mkdir(lockPath)
			return ok(undefined)
		} catch (error) {
			if (errorCode(error) !== 'EEXIST') {
				return fail('Unable to lock Claude credential storage', 502, error)
			}
			if (attempt + 1 >= attempts) {
				return fail('Unable to lock Claude credential storage', 502)
			}
			await sleep(Math.min(100 * (attempt + 1), 1000))
			return acquire(attempt + 1)
		}
	}
	const acquired = await acquire(0)
	if (!acquired.ok) return acquired
	try {
		return await operation()
	} finally {
		await rm(lockPath, { force: true, recursive: true }).catch(() => undefined)
	}
}

const createFileBackend = (
	path: string,
	lockPath: string,
	dependencies: CredentialDependencies,
): CredentialBackend => {
	const backend: CredentialBackend = {
		readStored: () => readFileCredential(path),
		source: 'file',
		updateStored: (expectedRefreshToken, next) =>
			withStorageLock(lockPath, dependencies, async () => {
				const current = await readFileCredential(path)
				if (!current.ok) return current
				if (current.value.refreshToken !== expectedRefreshToken) return current
				const merged = mergeCredential(current.value, next)
				if (!merged.ok) return merged
				const persisted = await writePrivateJson(path, merged.value.document, {
					error: 'Unable to update Claude subscription credentials',
					mode: 0o600,
				})
				return persisted.ok ? merged : persisted
			}),
	}
	return backend
}

const defaultSecurityRunner: CredentialProcessRunner = async (args, input) => {
	const subprocess = Bun.spawn({
		cmd: ['/usr/bin/security', ...args],
		stderr: 'pipe',
		stdin: input === undefined ? 'ignore' : 'pipe',
		stdout: 'pipe',
	})
	if (input !== undefined && subprocess.stdin !== undefined && subprocess.stdin !== null) {
		subprocess.stdin.write(input)
		subprocess.stdin.end()
	}
	let timedOut = false
	const timeout = setTimeout(() => {
		timedOut = true
		subprocess.kill()
	}, KEYCHAIN_TIMEOUT_MS)
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			subprocess.exited,
			new Response(subprocess.stdout).text(),
			new Response(subprocess.stderr).text(),
		])
		return { exitCode, stderr, stdout, timedOut }
	} finally {
		clearTimeout(timeout)
	}
}

type OptionalCredential = Result<StoredClaudeCredential | undefined>

const createKeychainBackend = (
	location: Extract<CredentialLocation, { readonly kind: 'keychain' }>,
	dependencies: CredentialDependencies,
): CredentialBackend & { readonly readOptional: () => Promise<OptionalCredential> } => {
	const runSecurity = dependencies.runSecurity ?? defaultSecurityRunner
	const readOptional = async (): Promise<OptionalCredential> => {
		let result: CredentialProcessResult
		try {
			result = await runSecurity([
				'find-generic-password',
				'-a',
				location.account,
				'-w',
				'-s',
				location.service,
			])
		} catch {
			return fail('Unable to read Claude credentials from macOS Keychain', 502)
		}
		if (result.timedOut) {
			return fail('Timed out reading Claude credentials from macOS Keychain', 502)
		}
		if (result.exitCode === KEYCHAIN_ITEM_MISSING || result.exitCode === KEYCHAIN_UNAVAILABLE) {
			return ok(undefined)
		}
		if (result.exitCode !== 0) {
			return fail('Unable to read Claude credentials from macOS Keychain', 502)
		}
		try {
			return parseClaudeCredential(JSON.parse(result.stdout) as unknown)
		} catch {
			return fail('Claude credentials in macOS Keychain are malformed', 502)
		}
	}
	const backend: CredentialBackend & { readonly readOptional: () => Promise<OptionalCredential> } =
		{
			readOptional,
			readStored: () =>
				readOptional().then((credential) =>
					credential.ok
						? credential.value === undefined
							? fail('Claude Code Keychain credentials are missing', 502)
							: ok(credential.value)
						: credential,
				),
			source: 'keychain',
			updateStored: (expectedRefreshToken, next) =>
				withStorageLock(location.lockPath, dependencies, async () => {
					const current = await backend.readStored()
					if (!current.ok) return current
					if (current.value.refreshToken !== expectedRefreshToken) return current
					const merged = mergeCredential(current.value, next)
					if (!merged.ok) return merged
					const serialized = JSON.stringify(merged.value.document)
					const hex = Buffer.from(serialized, 'utf8').toString('hex')
					const command = `add-generic-password -U -a "${location.account}" -s "${location.service}" -X "${hex}"\n`
					let updated: CredentialProcessResult
					try {
						updated =
							command.length <= KEYCHAIN_COMMAND_LIMIT
								? await runSecurity(['-i'], command)
								: await runSecurity([
										'add-generic-password',
										'-U',
										'-a',
										location.account,
										'-s',
										location.service,
										'-X',
										hex,
									])
					} catch {
						return fail('Unable to update Claude credentials in macOS Keychain', 502)
					}
					return updated.exitCode === 0 && !updated.timedOut
						? merged
						: fail('Unable to update Claude credentials in macOS Keychain', 502)
				}),
		}
	return backend
}

const exposeBackend = (backend: CredentialBackend): ClaudeCredentialStore => ({
	read: () =>
		backend
			.readStored()
			.then((credential) =>
				credential.ok ? ok(bindCredential(backend, credential.value)) : credential,
			),
})

export const createCredentialStore = (
	location: CredentialLocation,
	dependencies: CredentialDependencies = {},
): ClaudeCredentialStore => {
	if (location.kind === 'file') {
		return exposeBackend(createFileBackend(location.path, location.lockPath, dependencies))
	}
	const keychain = createKeychainBackend(location, dependencies)
	const fallback = createFileBackend(location.fallbackPath, location.lockPath, dependencies)
	return {
		read: () =>
			keychain.readOptional().then((credential) => {
				if (!credential.ok) return credential
				return credential.value === undefined
					? exposeBackend(fallback).read()
					: ok(bindCredential(keychain, credential.value))
			}),
	}
}

export const createDefaultCredentialStore = (): Result<ClaudeCredentialStore> => {
	let home: string
	let username: string
	try {
		home = homedir()
		username = nonEmpty(Bun.env.USER) ?? userInfo().username
	} catch (error) {
		return fail('Unable to resolve the Claude Code credential location', 500, error)
	}
	const location = credentialLocation({
		configDirectory: nonEmpty(Bun.env.CLAUDE_CONFIG_DIR),
		home,
		platform: process.platform,
		username,
	})
	return location.ok ? ok(createCredentialStore(location.value)) : location
}

const loginRequired = (message: string, status = 502): Result<never> =>
	fail(`${message}; run \`claude auth login\``, status)

export const checkClaudeAuth = async (
	credentialStore: Result<ClaudeCredentialStore> = createDefaultCredentialStore(),
	now = Date.now(),
): Promise<Result<ClaudeAuthStatus>> => {
	if (!credentialStore.ok) {
		return loginRequired(credentialStore.error.message, credentialStore.error.status)
	}
	const loaded = await credentialStore.value.read()
	if (!loaded.ok) return loginRequired(loaded.error.message, loaded.error.status)
	const needsRefresh = shouldRefreshClaudeCredential(loaded.value, now)
	if (needsRefresh && loaded.value.refreshToken === undefined) {
		return loginRequired('Claude access token is expired and no refresh token is available')
	}
	if (
		needsRefresh &&
		loaded.value.refreshTokenExpiresAt !== undefined &&
		loaded.value.refreshTokenExpiresAt <= now
	) {
		return loginRequired('Claude refresh token is expired')
	}
	return ok({ credentialStore: credentialStore.value, source: loaded.value.source })
}
