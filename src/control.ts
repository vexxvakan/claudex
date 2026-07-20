import {
	type ContextWindowMode,
	longAutoCompactTokenLimit,
	longContextWindow,
	standardAutoCompactTokenLimit,
	standardContextWindow,
} from './model-catalog.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

const MAX_SESSIONS = 256
const CONFIRMATION_WINDOW_MS = 5 * 60 * 1_000
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/

export interface SessionControls {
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

const defaults: SessionControls = { contextWindow: 'auto', fast: false }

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
			default:
				return fail('command must be fast, contextwindow, or session_end', 400)
		}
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
			`Switch to ${contextName(mode)} context? Claudex will start a new Codex thread with the full current history. This selects ${details}.${downgrade} Fast mode will not change. Run ${command('contextwindow')} ${argument} again within 5 minutes to confirm.`,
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
}
