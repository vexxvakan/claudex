import { createHmac, randomBytes } from 'node:crypto'
import { chmod, mkdir, rename } from 'node:fs/promises'

import { writePrivateJson } from './runtime/private-file.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord, nonEmpty } from './shared/value.ts'

const SCHEMA_VERSION = 3
const MAX_RECORDS = 256
const MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1_000

export interface StoredThread {
	readonly createdAt: number
	readonly lastUsedAt: number
	readonly messageHashes: readonly string[]
	readonly scopeHash: string
	readonly threadId: string
}

export interface StoredRebind {
	readonly allowMissingSummary: boolean
	readonly sessionHash: string
	readonly summaryHash?: string
	readonly summaryLength?: number
	readonly threadId: string
}

interface RegistryFile {
	readonly records: readonly StoredThread[]
	readonly rebinds: readonly StoredRebind[]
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

function validRebind(value: unknown): value is StoredRebind {
	if (
		!isRecord(value) ||
		typeof value.allowMissingSummary !== 'boolean' ||
		typeof value.sessionHash !== 'string' ||
		typeof value.threadId !== 'string'
	) {
		return false
	}
	if (value.allowMissingSummary) {
		return value.summaryHash === undefined && value.summaryLength === undefined
	}
	return (
		typeof value.summaryHash === 'string' &&
		typeof value.summaryLength === 'number' &&
		Number.isSafeInteger(value.summaryLength) &&
		value.summaryLength >= 0
	)
}

function parseRegistry(value: unknown): Result<{
	readonly rebinds: readonly StoredRebind[]
	readonly records: readonly StoredThread[]
}> {
	if (
		!isRecord(value) ||
		value.version !== SCHEMA_VERSION ||
		!Array.isArray(value.records) ||
		!value.records.every(validRecord) ||
		!Array.isArray(value.rebinds) ||
		!value.rebinds.every(validRebind)
	) {
		return fail('Claudex lineage registry is invalid')
	}
	return ok({ rebinds: value.rebinds, records: value.records })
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
	readonly rebinds: StoredRebind[]
	readonly #key: Uint8Array
	readonly #now: () => number
	readonly #path: string | undefined
	#saving: Promise<Result<void>> = Promise.resolve(ok(undefined))

	constructor(
		key: Uint8Array,
		records: readonly StoredThread[] = [],
		rebinds: readonly StoredRebind[] = [],
		path?: string,
		now = Date.now,
	) {
		this.#key = key
		this.#path = path
		this.#now = now
		this.records = [...records]
		this.rebinds = [...rebinds]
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

	setRebind(rebind: StoredRebind): void {
		const index = this.rebinds.findIndex(
			(candidate) => candidate.sessionHash === rebind.sessionHash,
		)
		if (index >= 0) this.rebinds[index] = rebind
		else this.rebinds.push(rebind)
		this.prune()
	}

	deleteRebind(sessionHash: string): void {
		const index = this.rebinds.findIndex((candidate) => candidate.sessionHash === sessionHash)
		if (index >= 0) this.rebinds.splice(index, 1)
	}

	async save(): Promise<Result<void>> {
		const path = this.#path
		if (path === undefined) return ok(undefined)
		this.#saving = this.#saving.then(() => {
			this.prune()
			return writePrivateJson(
				path,
				{
					rebinds: this.rebinds,
					records: this.records,
					version: SCHEMA_VERSION,
				} satisfies RegistryFile,
				{ createDirectory: true, error: 'Unable to persist Claudex lineage registry' },
			)
		})
		return this.#saving
	}

	prune(): void {
		const cutoff = this.#now() - MAX_IDLE_MS
		const retained = this.records
			.filter((record) => record.lastUsedAt >= cutoff)
			.toSorted((left, right) => right.lastUsedAt - left.lastUsedAt)
			.slice(0, MAX_RECORDS)
		this.records.splice(0, this.records.length, ...retained)
		const threadIds = new Set(retained.map((record) => record.threadId))
		const rebinds = this.rebinds
			.filter((rebind) => threadIds.has(rebind.threadId))
			.slice(-MAX_RECORDS)
		this.rebinds.splice(0, this.rebinds.length, ...rebinds)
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
	let rebinds: readonly StoredRebind[] = []
	if (await Bun.file(path).exists()) {
		try {
			const parsed = parseRegistry(await Bun.file(path).json())
			if (!parsed.ok) {
				const quarantine = `${path}.corrupt.${Date.now()}`
				await rename(path, quarantine)
				await chmod(quarantine, 0o600)
			} else {
				records = parsed.value.records
				rebinds = parsed.value.rebinds
			}
		} catch {
			const quarantine = `${path}.corrupt.${Date.now()}`
			await rename(path, quarantine)
			await chmod(quarantine, 0o600)
		}
	}
	return ok(new LineageRegistry(key.value, records, rebinds, path, options.now))
}
