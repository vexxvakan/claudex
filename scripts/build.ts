import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

import { resolveCodexExecutable } from '../src/codex/app-server/executable.ts'

export interface BuildPaths {
	readonly entrypoint: string
	readonly dist: string
	readonly executable: string
	readonly sidecar: string
}

interface StagedPaths extends BuildPaths {
	readonly directory: string
	readonly stagedExecutable: string
	readonly stagedSidecar: string
}

export function buildPaths(root = resolve(import.meta.dir, '..')): BuildPaths {
	const executableName = process.platform === 'win32' ? 'claudex.exe' : 'claudex'
	const sidecarName = process.platform === 'win32' ? 'codex.exe' : 'codex'
	const dist = join(root, 'dist')
	return {
		dist,
		entrypoint: join(root, 'src', 'main.ts'),
		executable: join(dist, executableName),
		sidecar: join(dist, sidecarName),
	}
}

function stagedPaths(paths: BuildPaths): StagedPaths {
	const directory = join(paths.dist, `.build-${process.pid}`)
	return {
		...paths,
		directory,
		stagedExecutable: join(directory, basename(paths.executable)),
		stagedSidecar: join(directory, basename(paths.sidecar)),
	}
}

function buildFailure(logs: ReadonlyArray<{ readonly message: string }>): Error {
	const details = logs
		.map((log) => log.message.trim())
		.filter((message) => message.length > 0)
		.join('\n')
	return new Error(details.length > 0 ? details : 'Bun build failed')
}

function reportBuildLogs(
	logs: ReadonlyArray<{ readonly level?: string; readonly message: string }>,
): void {
	for (const log of logs) {
		const message = log.message.trim()
		if (message.length === 0) continue
		process.stderr.write(`${log.level ?? 'info'}: ${message}\n`)
	}
}

async function stage(paths: StagedPaths, codexExecutable: string): Promise<void> {
	await rm(paths.directory, { force: true, recursive: true })
	await mkdir(paths.directory, { recursive: true })

	try {
		const result = await Bun.build({
			compile: { outfile: paths.stagedExecutable },
			entrypoints: [paths.entrypoint],
			throw: false,
		})
		reportBuildLogs(result.logs)
		if (!result.success) throw buildFailure(result.logs)

		await copyFile(codexExecutable, paths.stagedSidecar)
		if (process.platform !== 'win32') await chmod(paths.stagedSidecar, 0o755)
	} catch (error) {
		await rm(paths.directory, { force: true, recursive: true })
		throw error
	}
}

async function publish(paths: StagedPaths): Promise<void> {
	await mkdir(paths.dist, { recursive: true })
	await publishFile(paths.stagedExecutable, paths.executable)
	await publishFile(paths.stagedSidecar, paths.sidecar)
}

async function publishFile(source: string, destination: string): Promise<void> {
	const temporary = `${destination}.${process.pid}.tmp`
	try {
		await copyFile(source, temporary)
		if (process.platform !== 'win32') await chmod(temporary, 0o755)
		await rm(destination, { force: true })
		await rename(temporary, destination)
	} finally {
		await rm(temporary, { force: true })
	}
}

export async function build(paths = buildPaths()): Promise<void> {
	const codex = resolveCodexExecutable()
	if (!codex.ok) throw codex.error

	const staged = stagedPaths(paths)
	try {
		await stage(staged, codex.value)
		await publish(staged)
	} finally {
		await rm(staged.directory, { force: true, recursive: true })
	}
}

if (import.meta.main) {
	try {
		await build()
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		process.stderr.write(`Build failed: ${message}\n`)
		process.exitCode = 1
	}
}
