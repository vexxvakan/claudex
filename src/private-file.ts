import { chmod, mkdir, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import { type Result, fail, ok } from './result.ts'

interface PrivateJsonOptions {
	readonly createDirectory?: boolean
	readonly error: string
	readonly mode?: number
	readonly pretty?: boolean
}

export function writePrivateJson(
	path: string,
	value: unknown,
	options: PrivateJsonOptions,
): Promise<Result<void>> {
	const directory = dirname(path)
	const temporary = `${path}.${process.pid}.tmp`
	const prepare = options.createDirectory
		? mkdir(directory, { mode: 0o700, recursive: true }).then(() => chmod(directory, 0o700))
		: Promise.resolve()
	return prepare
		.then(() =>
			Bun.write(temporary, `${JSON.stringify(value, null, options.pretty ? 2 : undefined)}\n`),
		)
		.then(() => chmod(temporary, options.mode ?? 0o600))
		.then(() => rename(temporary, path))
		.then(() => ok(undefined))
		.catch((error: unknown) =>
			unlink(temporary)
				.catch(() => undefined)
				.then(() => fail(options.error, 500, error)),
		)
}
