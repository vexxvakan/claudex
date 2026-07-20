import {
	type ContextWindowMode,
	longAutoCompactTokenLimit,
	longContextWindow,
	standardAutoCompactTokenLimit,
	standardContextWindow,
} from './model-catalog.ts'
import { writePrivateJson } from './runtime/private-file.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord, nonEmpty } from './shared/value.ts'

const MAX_SESSIONS = 256
const CONFIRMATION_WINDOW_MS = 5 * 60 * 1_000
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const SCHEMA_VERSION = 2

export type CompactionMode = 'claude' | 'codex'

export interface SessionControls {
	readonly compaction: CompactionMode
	readonly contextWindow: ContextWindowMode
	readonly fast: boolean
}

export interface SessionControlResult {
	readonly message: string
	readonly settings: SessionControls
}

interface PendingControl {
	readonly expiresAt: number
	readonly key: string
}

interface StoredSession {
	readonly pending?: PendingControl
	readonly settings: SessionControls
}

interface SessionControlFile {
	readonly sessions: readonly {
		readonly sessionId: string
		readonly settings: SessionControls
	}[]
	readonly version: number
}

interface SessionControlStoreOptions {
	readonly path?: string
}

const defaults: SessionControls = { compaction: 'claude', contextWindow: 'auto', fast: false }

export function isSessionId(value: string | undefined): value is string {
	return value !== undefined && SESSION_ID.test(value)
}

function command(name: string): string {
	return `/claudex:${name}`
}

function contextName(mode: Exclude<ContextWindowMode, 'auto'>): string {
	return mode === 'long' ? '1M' : '252K'
}

export class SessionControlStore {
	readonly #sessions = new Map<string, StoredSession>()
	readonly #path: string | undefined
	#saving: Promise<Result<void>> = Promise.resolve(ok(undefined))

	constructor(
		path?: string,
		sessions: readonly { readonly sessionId: string; readonly settings: SessionControls }[] = [],
	) {
		this.#path = path
		for (const session of sessions.slice(-MAX_SESSIONS)) {
			this.#sessions.set(session.sessionId, { settings: session.settings })
		}
	}

	settings(sessionId: string | undefined): SessionControls {
		if (!isSessionId(sessionId)) return defaults
		const stored = this.#sessions.get(sessionId)
		if (stored === undefined) return defaults
		this.#sessions.delete(sessionId)
		this.#sessions.set(sessionId, stored)
		return stored.settings
	}

	apply(value: unknown): Result<SessionControlResult> {
		if (!isRecord(value)) return fail('Session control body must be an object', 400)
		const sessionId = value.session_id
		if (typeof sessionId !== 'string' || !isSessionId(sessionId)) {
			return fail('session_id must be a valid Claude Code session identifier', 400)
		}
		const action = value.command
		if (action === 'session_end') {
			this.#sessions.delete(sessionId)
			return ok({ message: 'Claudex session state cleared.', settings: defaults })
		}
		const argument = typeof value.argument === 'string' ? value.argument.trim().toLowerCase() : ''
		switch (action) {
			case 'fast':
				return this.#fast(sessionId, argument)
			case 'contextwindow':
				return this.#contextWindow(sessionId, argument)
			case 'compaction':
				return this.#compaction(sessionId, argument)
			default:
				return fail('command must be compaction, fast, contextwindow, or session_end', 400)
		}
	}

	#compaction(sessionId: string, argument: string): Result<SessionControlResult> {
		const current = this.settings(sessionId)
		if (argument === '') {
			return ok({ message: `Compaction mode is ${current.compaction}.`, settings: current })
		}
		if (argument !== 'claude' && argument !== 'codex') {
			return fail(`Usage: ${command('compaction')} [claude|codex]`, 400)
		}
		if (current.compaction === argument) {
			return ok({
				message: `Compaction mode is already ${argument}.`,
				settings: current,
			})
		}
		const settings: SessionControls = { ...current, compaction: argument }
		this.#set(sessionId, { settings })
		return ok({
			message:
				argument === 'codex'
					? 'Compaction mode set to codex. The next built-in /compact will use Codex app-server compaction.'
					: 'Compaction mode set to claude. The next built-in /compact will use Claude Code summary compaction.',
			settings,
		})
	}

	#fast(sessionId: string, argument: string): Result<SessionControlResult> {
		const current = this.settings(sessionId)
		if (argument !== '') return fail(`Usage: ${command('fast')}`, 400)
		const enabled = !current.fast
		const warning = enabled
			? 'Fast mode is OFF. Enabling it selects the Codex priority service tier and can increase usage.'
			: 'Fast mode is ON. Disabling it returns to the standard Codex service tier.'
		return this.#confirm(
			sessionId,
			`fast:${enabled}`,
			`${warning} Context window will not change. Run ${command('fast')} again within 5 minutes to confirm.`,
			{ ...current, fast: enabled },
			`Fast mode ${enabled ? 'ON (Codex priority service tier; increased usage)' : 'OFF (standard Codex service tier)'}. Context window unchanged. Applies to the next independent turn.`,
		)
	}

	#contextWindow(sessionId: string, argument: string): Result<SessionControlResult> {
		const current = this.settings(sessionId)
		const mode: Exclude<ContextWindowMode, 'auto'> | undefined =
			argument === '1m' ? 'long' : argument === '252k' ? 'standard' : undefined
		if (mode === undefined) {
			return fail(`Usage: ${command('contextwindow')} [1m|252k]`, 400)
		}
		if (current.contextWindow === mode) {
			return ok({
				message: `${contextName(mode)} context is already selected. Fast mode unchanged.`,
				settings: current,
			})
		}
		const settings = { ...current, contextWindow: mode }
		const details =
			mode === 'long'
				? `${longContextWindow.toLocaleString('en-US')} configured, 997,500 effective, and compacts at ${longAutoCompactTokenLimit.toLocaleString('en-US')}; input above 272K uses long-context rates`
				: `the Codex standard profile: ${standardContextWindow.toLocaleString('en-US')} configured, 258,400 effective, and compacts at ${standardAutoCompactTokenLimit.toLocaleString('en-US')}`
		const downgrade =
			mode === 'standard'
				? ` If the seeded history exceeds ${standardAutoCompactTokenLimit.toLocaleString('en-US')} tokens, Claudex will compact it before the next turn.`
				: ''
		return this.#confirm(
			sessionId,
			`context:${mode}`,
			`Switch to ${contextName(mode)} context? Claudex will start a new Codex thread with the full current history. This selects ${details}.${downgrade} Fast mode will not change. Repeat exactly within 5 minutes to confirm: ${command('contextwindow')} ${argument}`,
			settings,
			`Context set to ${contextName(mode)}. A new Codex thread will receive the full current history on the next independent turn. Fast mode unchanged.`,
		)
	}

	#confirm(
		sessionId: string,
		key: string,
		warning: string,
		settings: SessionControls,
		confirmed: string,
	): Result<SessionControlResult> {
		const stored = this.#sessions.get(sessionId)
		if (stored?.pending?.key === key && stored.pending.expiresAt >= Date.now()) {
			this.#set(sessionId, { settings })
			return ok({ message: confirmed, settings })
		}
		const current = stored?.settings ?? defaults
		this.#set(sessionId, {
			pending: { expiresAt: Date.now() + CONFIRMATION_WINDOW_MS, key },
			settings: current,
		})
		return ok({ message: warning, settings: current })
	}

	#set(sessionId: string, stored: StoredSession): void {
		this.#sessions.delete(sessionId)
		this.#sessions.set(sessionId, stored)
		while (this.#sessions.size > MAX_SESSIONS) {
			const oldest = this.#sessions.keys().next().value
			if (typeof oldest !== 'string') return
			this.#sessions.delete(oldest)
		}
	}

	save(): Promise<Result<void>> {
		const path = this.#path
		if (path === undefined) return Promise.resolve(ok(undefined))
		const file: SessionControlFile = {
			sessions: [...this.#sessions].map(([sessionId, stored]) => ({
				sessionId,
				settings: stored.settings,
			})),
			version: SCHEMA_VERSION,
		}
		this.#saving = this.#saving.then(() =>
			writePrivateJson(path, file, {
				createDirectory: true,
				error: 'Unable to persist Claudex session controls',
			}),
		)
		return this.#saving
	}
}

const validSettings = (value: unknown): value is SessionControls =>
	isRecord(value) &&
	(value.compaction === 'claude' || value.compaction === 'codex') &&
	typeof value.fast === 'boolean' &&
	(value.contextWindow === 'auto' ||
		value.contextWindow === 'standard' ||
		value.contextWindow === 'long')

const validLegacySettings = (value: unknown): value is Omit<SessionControls, 'compaction'> =>
	isRecord(value) &&
	typeof value.fast === 'boolean' &&
	(value.contextWindow === 'auto' ||
		value.contextWindow === 'standard' ||
		value.contextWindow === 'long')

const parseSessionControls = (value: unknown): Result<SessionControlFile['sessions']> => {
	if (
		isRecord(value) &&
		value.version === 1 &&
		Array.isArray(value.sessions) &&
		value.sessions.every(
			(session) =>
				isRecord(session) &&
				typeof session.sessionId === 'string' &&
				isSessionId(session.sessionId) &&
				validLegacySettings(session.settings),
		)
	) {
		return ok(
			value.sessions.map((session) => {
				const stored = session as {
					readonly sessionId: string
					readonly settings: Omit<SessionControls, 'compaction'>
				}
				return {
					sessionId: stored.sessionId,
					settings: { ...stored.settings, compaction: 'claude' as const },
				}
			}),
		)
	}
	if (
		!isRecord(value) ||
		value.version !== SCHEMA_VERSION ||
		!Array.isArray(value.sessions) ||
		!value.sessions.every(
			(session) =>
				isRecord(session) &&
				typeof session.sessionId === 'string' &&
				isSessionId(session.sessionId) &&
				validSettings(session.settings),
		)
	) {
		return fail('Claudex session control state is invalid', 500)
	}
	return ok(value.sessions as SessionControlFile['sessions'])
}

export async function openSessionControlStore(
	options: SessionControlStoreOptions = {},
): Promise<Result<SessionControlStore>> {
	const path = options.path ?? `${nonEmpty(Bun.env.HOME) ?? '/root'}/.claudex/session-controls.json`
	if (!(await Bun.file(path).exists())) return ok(new SessionControlStore(path))
	try {
		const parsed = parseSessionControls(await Bun.file(path).json())
		return parsed.ok ? ok(new SessionControlStore(path, parsed.value)) : parsed
	} catch (error) {
		return fail('Unable to load Claudex session controls', 500, error)
	}
}
