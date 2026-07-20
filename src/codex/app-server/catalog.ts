import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import bundledModelCatalog from './model-catalog.json'
import { type Result, fail, ok } from '../../shared/result.ts'

export interface PreparedModelCatalog {
	readonly path: string
	readonly remove: () => Promise<void>
}

export const prepareModelCatalog = async (
	value: unknown = bundledModelCatalog,
): Promise<Result<PreparedModelCatalog>> => {
	let directory: string | undefined
	try {
		directory = await mkdtemp(join(tmpdir(), 'claudex-model-catalog-'))
		const createdDirectory = directory
		const path = join(createdDirectory, 'models.json')
		await writeFile(path, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
		return ok({
			path,
			remove: () => rm(createdDirectory, { force: true, recursive: true }),
		})
	} catch (error) {
		if (directory !== undefined) await rm(directory, { force: true, recursive: true })
		return fail('Unable to prepare the Codex model catalog', 502, error)
	}
}
