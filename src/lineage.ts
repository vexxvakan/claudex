import { createHmac, randomBytes } from 'node:crypto'
import { chmod, mkdir, rename } from 'node:fs/promises'

import { writePrivateJson } from './runtime/private-file.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord, nonEmpty } from './shared/value.ts'

const SCHEMA_VERSION = 1
const MAX_RECORDS = 256
const MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1_000

export interface StoredThread {
	readonly createdAt: number
	readonly lastUsedAt: number
	readonly messageHashes: readonly string[]
	readonly scopeHash: string
	readonly threadId: string
}

interface RegistryFile {
	readonly records: readonly StoredThread[]
	readonly version: number
}

export interface LineageOptions {
	readonly directory?: string
	readonly now?: () => number
}

function validRecord(value: unknown): value is StoredThread {
	return (
		isRecord(value) &&
		typeof value.createdAt === 'number' &&
		typeof value.lastUsedAt === 'number' &&
		typeof value.scopeHash === 'string' &&
		typeof value.threadId === 'string' &&
		Array.isArray(value.messageHashes) &&
		value.messageHashes.every((item) => typeof item === 'string')
	)
}

function parseRegistry(value: unknown): Result<readonly StoredThread[]> {
	if (
		!isRecord(value) ||
		value.version !== SCHEMA_VERSION ||
		!Array.isArray(value.records) ||
		!value.records.every(validRecord)
	) {
		return fail('Claudex lineage registry is invalid')
	}
	return ok(value.records)
}

async function loadKey(path: string): Promise<Result<Uint8Array>> {
	try {
		const value: unknown = await Bun.file(path).json()
		if (isRecord(value) && typeof value.key === 'string') {
			return ok(Buffer.from(value.key, 'base64url'))
		}
	} catch {
		// A missing key is created below. An invalid key cannot safely match old lineage.
	}
	const key = randomBytes(32)
	const written = await writePrivateJson(
		path,
		{ key: Buffer.from(key).toString('base64url') },
		{ createDirectory: true, error: 'Unable to persist Claudex lineage key' },
	)
	return written.ok ? ok(key) : written
}

export class LineageRegistry {
	readonly records: StoredThread[]
	readonly #key: Uint8Array
	readonly #now: () => number
	readonly #path: string | undefined

	constructor(
		key: Uint8Array,
		records: readonly StoredThread[] = [],
		path?: string,
		now = Date.now,
	) {
		this.#key = key
		this.#path = path
		this.#now = now
		this.records = [...records]
		this.prune()
	}

	static ephemeral(): LineageRegistry {
		return new LineageRegistry(randomBytes(32))
	}

	hash(value: unknown): string {
		return createHmac('sha256', this.#key).update(JSON.stringify(value)).digest('hex')
	}

	touch(record: StoredThread): void {
		const index = this.records.findIndex((candidate) => candidate.threadId === record.threadId)
		const updated = { ...record, lastUsedAt: this.#now() }
		if (index >= 0) this.records[index] = updated
		else this.records.push(updated)
		this.prune()
	}

	async save(): Promise<Result<void>> {
		if (this.#path === undefined) return ok(undefined)
		this.prune()
		return writePrivateJson(
			this.#path,
			{ records: this.records, version: SCHEMA_VERSION } satisfies RegistryFile,
			{ createDirectory: true, error: 'Unable to persist Claudex lineage registry' },
		)
	}

	prune(): void {
		const cutoff = this.#now() - MAX_IDLE_MS
		const retained = this.records
			.filter((record) => record.lastUsedAt >= cutoff)
			.toSorted((left, right) => right.lastUsedAt - left.lastUsedAt)
			.slice(0, MAX_RECORDS)
		this.records.splice(0, this.records.length, ...retained)
	}
}

export async function openLineageRegistry(
	options: LineageOptions = {},
): Promise<Result<LineageRegistry>> {
	const directory = options.directory ?? `${nonEmpty(Bun.env.HOME) ?? '/root'}/.claudex`
	await mkdir(directory, { mode: 0o700, recursive: true })
	await chmod(directory, 0o700)
	const key = await loadKey(`${directory}/lineage-key.json`)
	if (!key.ok) return key
	const path = `${directory}/threads.json`
	let records: readonly StoredThread[] = []
	if (await Bun.file(path).exists()) {
		try {
			const parsed = parseRegistry(await Bun.file(path).json())
			if (!parsed.ok) {
				const quarantine = `${path}.corrupt.${Date.now()}`
				await rename(path, quarantine)
				await chmod(quarantine, 0o600)
			} else {
				records = parsed.value
			}
		} catch {
			const quarantine = `${path}.corrupt.${Date.now()}`
			await rename(path, quarantine)
			await chmod(quarantine, 0o600)
		}
	}
	return ok(new LineageRegistry(key.value, records, path, options.now))
}
