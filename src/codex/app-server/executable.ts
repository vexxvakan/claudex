import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

import { type Result, fail, ok } from '../../shared/result.ts'

interface PlatformPackage {
	readonly name: string
	readonly triple: string
}

const platformPackage = (): PlatformPackage | undefined => {
	const targets: Readonly<Record<string, PlatformPackage>> = {
		'darwin-arm64': {
			name: '@openai/codex-darwin-arm64',
			triple: 'aarch64-apple-darwin',
		},
		'darwin-x64': {
			name: '@openai/codex-darwin-x64',
			triple: 'x86_64-apple-darwin',
		},
		'linux-arm64': {
			name: '@openai/codex-linux-arm64',
			triple: 'aarch64-unknown-linux-musl',
		},
		'linux-x64': {
			name: '@openai/codex-linux-x64',
			triple: 'x86_64-unknown-linux-musl',
		},
		'win32-arm64': {
			name: '@openai/codex-win32-arm64',
			triple: 'aarch64-pc-windows-msvc',
		},
		'win32-x64': {
			name: '@openai/codex-win32-x64',
			triple: 'x86_64-pc-windows-msvc',
		},
	}
	return targets[`${process.platform}-${process.arch}`]
}

export const resolveCodexExecutable = (): Result<string> => {
	const sidecar = join(
		dirname(process.execPath),
		process.platform === 'win32' ? 'codex.exe' : 'codex',
	)
	if (basename(process.execPath).startsWith('claudex') && Bun.file(sidecar).size > 0) {
		return ok(sidecar)
	}
	const target = platformPackage()
	if (target === undefined) {
		return fail(`Codex does not support ${process.platform}-${process.arch}`)
	}
	try {
		const require = createRequire(import.meta.url)
		const manifest = require.resolve(`${target.name}/package.json`)
		return ok(
			join(
				dirname(manifest),
				'vendor',
				target.triple,
				'bin',
				process.platform === 'win32' ? 'codex.exe' : 'codex',
			),
		)
	} catch (error) {
		return fail('Bundled Codex executable is unavailable', 500, error)
	}
}
