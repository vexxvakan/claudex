import { chmod, mkdir, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import { type Result, fail, ok } from '../shared/result.ts'

interface PrivateJsonOptions {
	readonly createDirectory?: boolean
	readonly error: string
	readonly mode?: number
	readonly pretty?: boolean
}

export const writePrivateJson = async (
	path: string,
	value: unknown,
	options: PrivateJsonOptions,
): Promise<Result<void>> => {
	const directory = dirname(path)
	const temporary = `${path}.${process.pid}.tmp`
	try {
		if (options.createDirectory) {
			await mkdir(directory, { mode: 0o700, recursive: true })
			await chmod(directory, 0o700)
		}
		await Bun.write(temporary, `${JSON.stringify(value, null, options.pretty ? 2 : undefined)}\n`)
		await chmod(temporary, options.mode ?? 0o600)
		await rename(temporary, path)
		return ok(undefined)
	} catch (error: unknown) {
		await unlink(temporary).catch(() => undefined)
		return fail(options.error, 500, error)
	}
}
