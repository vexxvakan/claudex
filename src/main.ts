import { createCodexClient } from './auth.ts'
import { createClaudeClient } from './claude.ts'
import { loadClientConfig } from './config.ts'
import { createServer } from './server.ts'

const loaded = await loadClientConfig()
if (!loaded.ok) {
	process.stderr.write(`claudex startup failed: ${loaded.error.message}\n`)
	process.exitCode = 1
} else {
	for (const warning of loaded.value.warnings) process.stderr.write(`claudex warning: ${warning}\n`)
	const server = createServer({
		claudeClient: createClaudeClient(loaded.value.config.claudeClientId),
		client: createCodexClient(loaded.value.config.codexClientId),
	})
	process.stderr.write(`claudex listening on http://${server.hostname}:${server.port}\n`)
}
