import { mkdir, rm } from 'node:fs/promises'

import { expect, test } from 'bun:test'

import { openLineageRegistry } from './lineage.ts'

test('persists only HMAC lineage and private thread identifiers', async () => {
	const directory = `/tmp/claudex-lineage-${crypto.randomUUID()}`
	try {
		const opened = await openLineageRegistry({ directory, now: () => 100 })
		expect(opened.ok).toBe(true)
		if (!opened.ok) return
		opened.value.touch({
			createdAt: 100,
			lastUsedAt: 100,
			messageHashes: [opened.value.hash({ content: 'secret prompt' })],
			scopeHash: opened.value.hash({ model: 'gpt' }),
			threadId: 'thread-private',
		})
		opened.value.setRebind({
			allowMissingSummary: false,
			sessionHash: opened.value.hash('session-private'),
			summaryHash: opened.value.hash('secret summary'),
			summaryLength: 'secret summary'.length,
			threadId: 'thread-private',
		})
		expect((await opened.value.save()).ok).toBe(true)
		const raw = await Bun.file(`${directory}/threads.json`).text()
		expect(raw).not.toContain('secret prompt')
		expect(raw).not.toContain('secret summary')
		expect(raw).not.toContain('session-private')
		expect((await Bun.file(`${directory}/threads.json`).stat()).mode & 0o777).toBe(0o600)
		expect((await Bun.file(`${directory}/lineage-key.json`).stat()).mode & 0o777).toBe(0o600)
		const reloaded = await openLineageRegistry({ directory, now: () => 100 })
		expect(reloaded.ok).toBe(true)
		if (reloaded.ok) {
			expect(reloaded.value.records).toHaveLength(1)
			expect(reloaded.value.rebinds).toHaveLength(1)
			expect(reloaded.value.rebinds[0]?.summaryLength).toBe('secret summary'.length)
		}
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('quarantines an older registry schema instead of migrating it', async () => {
	const directory = `/tmp/claudex-lineage-${crypto.randomUUID()}`
	try {
		const opened = await openLineageRegistry({ directory, now: () => 100 })
		expect(opened.ok).toBe(true)
		await Bun.write(
			`${directory}/threads.json`,
			JSON.stringify({
				records: [
					{
						createdAt: 100,
						lastUsedAt: 100,
						messageHashes: ['message-hash'],
						scopeHash: 'scope-hash',
						threadId: 'thread-1',
					},
				],
				version: 2,
			}),
		)
		const reloaded = await openLineageRegistry({ directory, now: () => 100 })
		expect(reloaded.ok).toBe(true)
		if (!reloaded.ok) return
		expect(reloaded.value.records).toHaveLength(0)
		expect(reloaded.value.rebinds).toEqual([])
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('serializes concurrent registry saves through one private-file writer', async () => {
	const directory = `/tmp/claudex-lineage-${crypto.randomUUID()}`
	try {
		const opened = await openLineageRegistry({ directory, now: () => 100 })
		expect(opened.ok).toBe(true)
		if (!opened.ok) return
		opened.value.touch({
			createdAt: 100,
			lastUsedAt: 100,
			messageHashes: ['message-hash'],
			scopeHash: 'scope-hash',
			threadId: 'thread-1',
		})
		const saved = await Promise.all([opened.value.save(), opened.value.save(), opened.value.save()])
		expect(saved.every((result) => result.ok)).toBe(true)
		expect(await Bun.file(`${directory}/threads.json`).json()).toEqual(
			expect.objectContaining({ version: 3 }),
		)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('quarantines a malformed registry and starts empty', async () => {
	const directory = `/tmp/claudex-lineage-${crypto.randomUUID()}`
	try {
		const opened = await openLineageRegistry({ directory })
		expect(opened.ok).toBe(true)
		await Bun.write(`${directory}/threads.json`, '{not-json')
		const reloaded = await openLineageRegistry({ directory })
		expect(reloaded.ok).toBe(true)
		if (reloaded.ok) expect(reloaded.value.records).toHaveLength(0)
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('retries quarantine when the first destination cannot be replaced', async () => {
	const directory = `/tmp/claudex-lineage-${crypto.randomUUID()}`
	const originalNow = Date.now
	try {
		const opened = await openLineageRegistry({ directory })
		expect(opened.ok).toBe(true)
		await Bun.write(`${directory}/threads.json`, '{}')
		await mkdir(`${directory}/threads.json.corrupt.1`)
		const timestamps = [1, 2]
		Date.now = () => timestamps.shift() ?? 2

		const reloaded = await openLineageRegistry({ directory })

		expect(reloaded.ok).toBe(true)
		expect(await Bun.file(`${directory}/threads.json.corrupt.2`).exists()).toBe(true)
	} finally {
		Date.now = originalNow
		await rm(directory, { force: true, recursive: true })
	}
})
