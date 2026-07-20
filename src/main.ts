import { checkClaudeAuth } from './anthropic/credentials.ts'
import { createClaudeClient } from './claude.ts'
import { createAppServerClient } from './codex/app-server/client.ts'
import { deleteLegacyTitleThreads } from './codex/app-server/maintenance.ts'
import { createCodexBridge } from './codex/bridge/bridge.ts'
import { openSessionControlStore } from './control.ts'
import { openLineageRegistry } from './lineage.ts'
import { loadClientConfig } from './runtime/config.ts'
import { configureLogging, writeLog } from './runtime/log.ts'
import { createServer } from './server.ts'
import { startUpstreams } from './startup.ts'

configureLogging()
const port = Number(Bun.env.PORT ?? '8787')
const loaded = await loadClientConfig()
if (!loaded.ok) {
	writeLog('config.startup.error', { error: loaded.error.message }, 'error')
	process.exitCode = 1
} else {
	for (const warning of loaded.value.warnings) {
		writeLog('config.warning', { warning }, 'warning')
	}
	let server: Bun.Server<unknown> | undefined
	const upstreams = await startUpstreams({
		checkClaudeAuth,
		startAppServer: async () => {
			const app = await createAppServerClient({
				onExit: (code) => {
					writeLog('codex.process.exit', { code, expected: false }, 'error')
					server?.stop(true)
					process.exitCode = 1
				},
				onStderr: ({ level, message, target }) =>
					writeLog('codex.process.stderr', { message, target }, level),
			})
			if (app.ok) writeLog('codex.process.ready', { authenticated: true })
			return app
		},
	})
	if (!upstreams.ok) {
		writeLog(
			upstreams.boundary === 'codex' ? 'codex.startup.error' : 'claude.auth.error',
			{ error: upstreams.error.message },
			'error',
		)
		process.exitCode = 1
	} else {
		const { appServer: app, claudeAuth } = upstreams.value
		writeLog('claude.auth.ready', {
			authenticated: true,
			source: claudeAuth.source,
		})
		const registry = await openLineageRegistry()
		if (!registry.ok) {
			writeLog('config.registry.error', { error: registry.error.message }, 'error')
			await app.close()
			process.exitCode = 1
		} else {
			const bridge = createCodexBridge(app, {
				logger: writeLog,
				registry: registry.value,
			})
			const controls = await openSessionControlStore()
			if (!controls.ok) {
				writeLog('config.session_controls.error', { error: controls.error.message }, 'warning')
			}
			server = createServer({
				authToken: 'local',
				claudeClient: createClaudeClient(loaded.value.config.claudeClientId, {
					credentialStore: claudeAuth.credentialStore,
				}),
				codexBridge: bridge,
				hostname: '127.0.0.1',
				logger: writeLog,
				port: Number.isFinite(port) && port > 0 ? port : 8787,
				...(controls.ok ? { sessionControls: controls.value } : {}),
			})
			let shuttingDown = false
			const shutdown = (): void => {
				if (shuttingDown) return
				shuttingDown = true
				server?.stop(true)
				void app.close().finally(() => process.exit(0))
			}
			process.once('SIGINT', shutdown)
			process.once('SIGTERM', shutdown)
			writeLog('server.ready', {
				host: server.hostname ?? '127.0.0.1',
				port: server.port ?? null,
			})
			void deleteLegacyTitleThreads(
				app,
				new Set(registry.value.records.map((record) => record.threadId)),
			)
				.then(({ deleted, failed }) => {
					writeLog('codex.thread.cleanup', { deleted, failed }, failed === 0 ? 'info' : 'warning')
				})
				.catch(() => {
					writeLog('codex.thread.cleanup', { deleted: 0, failed: 1 }, 'warning')
				})
		}
	}
}
