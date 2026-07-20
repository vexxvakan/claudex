import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

import { resolveCodexExecutable } from '../src/codex/app-server/executable.ts'
import { redactDiagnostic } from '../src/codex/app-server/diagnostics.ts'
import { patchModelCatalog } from '../src/model-catalog.ts'

export type AppServerBindingMode = 'bindings' | 'check' | 'write'

export interface AppServerBindingOptions {
	readonly executable?: string
	readonly loadModelCatalog?: (executable: string) => Promise<unknown>
	readonly mode: AppServerBindingMode
	readonly root?: string
	readonly runGenerator?: (executable: string, output: string) => Promise<void>
}

const catalogName = 'model-catalog.json'

const exists = async (path: string): Promise<boolean> => {
	try {
		await access(path)
		return true
	} catch {
		return false
	}
}

const listFiles = async (root: string): Promise<string[]> => {
	if (!(await exists(root))) return []
	const files: string[] = []
	const visit = async (directory: string): Promise<void> => {
		const entries = await readdir(directory, { withFileTypes: true })
		for (const entry of entries) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) {
				// oxlint-disable-next-line no-await-in-loop
				await visit(path)
			} else if (entry.isFile()) {
				files.push(relative(root, path))
			}
		}
	}
	await visit(root)
	return files.sort()
}

const equalBytes = (left: Uint8Array, right: Uint8Array): boolean => {
	if (left.byteLength !== right.byteLength) return false
	return left.every((byte, index) => byte === right[index])
}

const bindingDrift = async (generated: string, committed: string): Promise<string[]> => {
	const generatedFiles = await listFiles(generated)
	const committedFiles = await listFiles(committed)
	const generatedSet = new Set(generatedFiles)
	const committedSet = new Set(committedFiles)
	const changes: string[] = []

	for (const file of generatedFiles) {
		if (!committedSet.has(file)) {
			changes.push(`added: ${file}`)
			continue
		}
		const [actual, expected] = await Promise.all([
			readFile(join(committed, file)),
			readFile(join(generated, file)),
		])
		if (!equalBytes(actual, expected)) changes.push(`changed: ${file}`)
	}
	for (const file of committedFiles) {
		if (!generatedSet.has(file)) changes.push(`removed: ${file}`)
	}

	return changes.sort()
}

const runCodexGenerator = async (executable: string, output: string): Promise<void> => {
	const process = Bun.spawn({
		cmd: [executable, 'app-server', 'generate-ts', '--experimental', '--out', output],
		stderr: 'pipe',
		stdin: 'ignore',
		stdout: 'pipe',
	})
	const [code, stderr] = await Promise.all([
		process.exited,
		new Response(process.stderr).text(),
		new Response(process.stdout).text(),
	])
	if (code === 0) return
	const detail = stderr.replace(/\s+/g, ' ').trim().slice(0, 500)
	throw new Error(
		detail.length === 0
			? `Codex app-server binding generation failed with exit code ${code}`
			: `Codex app-server binding generation failed with exit code ${code}: ${detail}`,
	)
}

const loadCodexModelCatalog = async (executable: string): Promise<unknown> => {
	const process = Bun.spawn({
		cmd: [executable, 'debug', 'models'],
		env: { ...Bun.env, LOG_FORMAT: 'json' },
		stderr: 'pipe',
		stdin: 'ignore',
		stdout: 'pipe',
	})
	const [code, stdout, stderr] = await Promise.all([
		process.exited,
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
	])
	if (code !== 0) {
		const detail = redactDiagnostic(stderr)
		throw new Error(
			detail.length === 0
				? `Codex model catalog generation failed with exit code ${code}`
				: `Codex model catalog generation failed with exit code ${code}: ${detail}`,
		)
	}
	return JSON.parse(stdout) as unknown
}

const catalogBytes = (value: unknown): string => {
	const patched = patchModelCatalog(value)
	if (!patched.ok) throw patched.error
	return `${JSON.stringify(patched.value, null, 2)}\n`
}

const stageCatalog = async (
	options: AppServerBindingOptions,
	executable: string,
	catalogPath: string,
): Promise<void> => {
	const catalog = catalogBytes(
		await (options.loadModelCatalog ?? loadCodexModelCatalog)(executable),
	)
	await writeFile(catalogPath, catalog)
}

const validateCatalog = async (catalogPath: string): Promise<void> => {
	let committed: string
	try {
		committed = await readFile(catalogPath, 'utf8')
		const canonical = catalogBytes(JSON.parse(committed) as unknown)
		if (canonical !== committed) {
			throw new Error('The app-server model catalog is not canonical')
		}
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new Error('The app-server model catalog is invalid JSON')
		}
		throw error
	}
}

interface PublishEntry {
	readonly staged: string
	readonly target: string
}

const publish = async (entries: readonly PublishEntry[], temporaryRoot: string): Promise<void> => {
	const states = entries.map((entry, index) => ({
		...entry,
		backup: join(temporaryRoot, `previous-${index}`),
		backedUp: false,
		published: false,
	}))
	try {
		for (const state of states) {
			// oxlint-disable-next-line no-await-in-loop
			await mkdir(dirname(state.target), { recursive: true })
			// oxlint-disable-next-line no-await-in-loop
			if (await exists(state.target)) {
				// oxlint-disable-next-line no-await-in-loop
				await rename(state.target, state.backup)
				state.backedUp = true
			}
		}
		for (const state of states) {
			// oxlint-disable-next-line no-await-in-loop
			await rename(state.staged, state.target)
			state.published = true
		}
		await Promise.all(states.map((state) => rm(state.backup, { force: true, recursive: true })))
	} catch (error) {
		for (const state of states.toReversed()) {
			// oxlint-disable-next-line no-await-in-loop
			if (state.published) await rm(state.target, { force: true, recursive: true })
			if (state.backedUp && (await exists(state.backup))) {
				// oxlint-disable-next-line no-await-in-loop
				await rename(state.backup, state.target)
			}
		}
		throw error
	}
}

export const generateAppServerBindings = async (
	options: AppServerBindingOptions,
): Promise<void> => {
	const root = options.root ?? resolve(import.meta.dir, '..')
	const bindingsTarget = join(root, 'generated', 'app-server')
	const catalogTarget = join(root, 'src', 'codex', 'app-server', catalogName)
	await mkdir(dirname(bindingsTarget), { recursive: true })
	const temporaryRoot = await mkdtemp(join(dirname(bindingsTarget), '.app-server-'))
	const stagedBindings = join(temporaryRoot, 'bindings')
	const stagedCatalog = join(temporaryRoot, catalogName)

	try {
		const resolved =
			options.executable === undefined
				? resolveCodexExecutable()
				: { ok: true as const, value: options.executable }
		if (!resolved.ok) throw resolved.error
		await (options.runGenerator ?? runCodexGenerator)(resolved.value, stagedBindings)
		if (options.mode === 'bindings') {
			await publish([{ staged: stagedBindings, target: bindingsTarget }], temporaryRoot)
			return
		}
		if (options.mode === 'write') {
			await stageCatalog(options, resolved.value, stagedCatalog)
			await publish(
				[
					{ staged: stagedBindings, target: bindingsTarget },
					{ staged: stagedCatalog, target: catalogTarget },
				],
				temporaryRoot,
			)
			return
		}

		await validateCatalog(catalogTarget)
		if (!(await exists(bindingsTarget))) {
			throw new Error(
				'Generated app-server bindings are missing. Run `bun install` or `bun run generate:app-server:bindings`.',
			)
		}
		const drift = await bindingDrift(stagedBindings, bindingsTarget)
		if (drift.length === 0) return
		const shown = drift.slice(0, 25)
		const omitted = drift.length - shown.length
		throw new Error(
			[
				'Generated app-server bindings are stale.',
				...shown,
				...(omitted > 0 ? [`... ${omitted} more changed files`] : []),
				'Run `bun run generate:app-server:bindings`.',
			].join('\n'),
		)
	} finally {
		await rm(temporaryRoot, { force: true, recursive: true })
	}
}

if (import.meta.main) {
	try {
		await generateAppServerBindings({
			mode: process.argv.includes('--check')
				? 'check'
				: process.argv.includes('--bindings-only')
					? 'bindings'
					: 'write',
		})
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		process.stderr.write(`${message}\n`)
		process.exitCode = 1
	}
}
