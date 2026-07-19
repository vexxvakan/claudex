import { startAppServer } from './app-server.ts'
import { createClaudeClient } from './claude.ts'
import { CodexBridge } from './codex.ts'
import { openLineageRegistry } from './lineage.ts'
import { loadClientConfig } from './runtime/config.ts'
import { configureLogging, writeLog } from './runtime/log.ts'
import { createServer } from './server.ts'
import { nonEmpty } from './shared/value.ts'

const configuredReasoning = Bun.env.CLAUDEX_REASONING_EFFORT
configureLogging()
const reasoningOverride =
	configuredReasoning === 'low' ||
	configuredReasoning === 'medium' ||
	configuredReasoning === 'high' ||
	configuredReasoning === 'max'
		? configuredReasoning
		: undefined
const port = Number(Bun.env.PORT ?? '8787')
const modelOverride = nonEmpty(Bun.env.CLAUDEX_MODEL)
const loaded = await loadClientConfig()
if (!loaded.ok) {
	writeLog('config.startup.error', { error: loaded.error.message }, 'error')
	process.exitCode = 1
} else {
	for (const warning of loaded.value.warnings) {
		writeLog('config.warning', { warning }, 'warning')
	}
	let server: Bun.Server<unknown> | undefined
	const app = await startAppServer({
		onExit: (code) => {
			writeLog('codex.process.exit', { code, expected: false }, 'error')
			server?.stop(true)
			process.exitCode = 1
		},
		onStderr: ({ level, message, target }) =>
			writeLog('codex.process.stderr', { message, target }, level),
	})
	if (!app.ok) {
		writeLog('codex.startup.error', { error: app.error.message }, 'error')
		process.exitCode = 1
	} else {
		const registry = await openLineageRegistry()
		if (!registry.ok) {
			writeLog('config.registry.error', { error: registry.error.message }, 'error')
			await app.value.close()
			process.exitCode = 1
		} else {
			writeLog('codex.process.ready', { authenticated: true })
			const bridge = new CodexBridge(app.value, {
				logger: writeLog,
				registry: registry.value,
				...(modelOverride === undefined ? {} : { modelOverride }),
				...(reasoningOverride === undefined ? {} : { reasoningOverride }),
			})
			server = createServer({
				authToken: nonEmpty(Bun.env.ANTHROPIC_AUTH_TOKEN) ?? 'local',
				claudeClient: createClaudeClient(loaded.value.config.claudeClientId),
				codexBridge: bridge,
				hostname: '127.0.0.1',
				logger: writeLog,
				port: Number.isFinite(port) && port > 0 ? port : 8787,
			})
			let shuttingDown = false
			const shutdown = (): void => {
				if (shuttingDown) return
				shuttingDown = true
				server?.stop(true)
				void app.value.close().finally(() => process.exit(0))
			}
			process.once('SIGINT', shutdown)
			process.once('SIGTERM', shutdown)
			writeLog('server.ready', {
				host: server.hostname ?? '127.0.0.1',
				port: server.port ?? null,
			})
		}
	}
}
