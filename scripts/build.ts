import { chmod, copyFile, mkdir, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveCodexExecutable } from '../src/app-server.ts'

const output = join(process.cwd(), 'dist', process.platform === 'win32' ? 'claudex.exe' : 'claudex')
await mkdir(dirname(output), { recursive: true })
const build = Bun.spawn({
	cmd: ['bun', 'build', './src/main.ts', '--compile', '--outfile', output],
	stderr: 'inherit',
	stdout: 'inherit',
})
if ((await build.exited) !== 0) process.exit(1)

const codex = resolveCodexExecutable()
if (!codex.ok) {
	process.stderr.write(`${codex.error.message}\n`)
	process.exit(1)
}
const sidecar = join(dirname(output), process.platform === 'win32' ? 'codex.exe' : 'codex')
const temporary = `${sidecar}.${process.pid}.tmp`
try {
	await copyFile(codex.value, temporary)
	if (process.platform !== 'win32') await chmod(temporary, 0o755)
	await rename(temporary, sidecar)
} finally {
	await unlink(temporary).catch(() => undefined)
}
