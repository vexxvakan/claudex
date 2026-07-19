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
		expect((await opened.value.save()).ok).toBe(true)
		const raw = await Bun.file(`${directory}/threads.json`).text()
		expect(raw).not.toContain('secret prompt')
		expect((await Bun.file(`${directory}/threads.json`).stat()).mode & 0o777).toBe(0o600)
		expect((await Bun.file(`${directory}/lineage-key.json`).stat()).mode & 0o777).toBe(0o600)
		const reloaded = await openLineageRegistry({ directory, now: () => 100 })
		expect(reloaded.ok).toBe(true)
		if (reloaded.ok) expect(reloaded.value.records).toHaveLength(1)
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
