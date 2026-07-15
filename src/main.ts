import { createServer } from './server.ts'

const server = createServer()
process.stderr.write(`claudex listening on http://${server.hostname}:${server.port}\n`)
