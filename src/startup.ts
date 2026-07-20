import type { ProxyError, Result } from './shared/result.ts'

interface Closable {
	close(): Promise<void>
}

interface StartupDependencies<TAppServer extends Closable, TClaudeAuth> {
	readonly checkClaudeAuth: () => Promise<Result<TClaudeAuth>>
	readonly startAppServer: () => Promise<Result<TAppServer>>
}

type StartupResult<TAppServer, TClaudeAuth> =
	| {
			readonly ok: true
			readonly value: {
				readonly appServer: TAppServer
				readonly claudeAuth: TClaudeAuth
			}
	  }
	| {
			readonly boundary: 'claude' | 'codex'
			readonly error: ProxyError
			readonly ok: false
	  }

export async function startUpstreams<TAppServer extends Closable, TClaudeAuth>(
	dependencies: StartupDependencies<TAppServer, TClaudeAuth>,
): Promise<StartupResult<TAppServer, TClaudeAuth>> {
	const appServer = await dependencies.startAppServer()
	if (!appServer.ok) {
		return { boundary: 'codex', error: appServer.error, ok: false }
	}
	const claudeAuth = await dependencies.checkClaudeAuth()
	if (!claudeAuth.ok) {
		await appServer.value.close().catch(() => undefined)
		return { boundary: 'claude', error: claudeAuth.error, ok: false }
	}
	return { ok: true, value: { appServer: appServer.value, claudeAuth: claudeAuth.value } }
}
