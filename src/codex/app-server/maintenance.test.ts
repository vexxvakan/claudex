import { expect, test } from 'bun:test'

import type { AppServerClient } from './client.ts'
import type { ClientRequestInput, Decoder } from './connection.ts'
import { deleteLegacyTitleThreads } from './maintenance.ts'

const TITLE_PROMPT = `<session>
user: explain the cache
assistant: found the stale entry
</session>

Write the title in the predominant language of the session — a stray word or code token in another language doesn't change it. Ignore the language of the examples above.`

interface ListedThreadFixture {
	readonly id: string
	readonly preview: string
	readonly threadSource: string | null
}

interface PageFixture {
	readonly data?: readonly ListedThreadFixture[]
	readonly nextCursor?: string | null
}

interface MaintenanceApp extends AppServerClient {
	readonly deleted: string[]
	readonly requests: { readonly method: string; readonly params: unknown }[]
}

const page = (data: readonly ListedThreadFixture[], nextCursor: string | null): PageFixture => ({
	data,
	nextCursor,
})

const createMaintenanceApp = (
	pages: readonly unknown[],
	rejectedDeletes: ReadonlySet<string> = new Set(),
): MaintenanceApp => {
	let pageIndex = 0
	const deleted: string[] = []
	const requests: { method: string; params: unknown }[] = []
	return {
		deleted,
		requests,
		exited: Promise.resolve(0),
		close: () => Promise.resolve(),
		getConfig: () => ({
			threadIsolation: { mcpServers: {}, plugins: {} },
			webSearchMode: undefined,
		}),
		notify: () => undefined,
		onNotification: () => () => undefined,
		onRequest: () => () => undefined,
		refreshConfig: () => Promise.resolve(),
		request: async <T>(message: ClientRequestInput, decode: Decoder<T>): Promise<T> => {
			const params = 'params' in message ? message.params : undefined
			requests.push({ method: message.method, params })
			if (message.method === 'thread/list') {
				const fixture = pages[pageIndex]
				pageIndex += 1
				return decode(fixture)
			}
			if (message.method === 'thread/delete') {
				if (rejectedDeletes.has(message.params.threadId)) throw new Error('private delete error')
				deleted.push(message.params.threadId)
				return decode({})
			}
			throw new Error('unexpected request')
		},
	}
}

test('deletes only Claudex-owned exact title threads after collecting every page', async () => {
	const app = createMaintenanceApp([
		page(
			[
				{ id: 'keep-unowned', preview: TITLE_PROMPT, threadSource: 'claudex' },
				{ id: 'keep-near', preview: `${TITLE_PROMPT}.`, threadSource: 'claudex' },
			],
			'next',
		),
		page([{ id: 'delete-1', preview: TITLE_PROMPT, threadSource: null }], null),
		page([{ id: 'delete-2', preview: TITLE_PROMPT, threadSource: null }], null),
	])
	const result = await deleteLegacyTitleThreads(app, new Set(['delete-1', 'delete-2', 'keep-near']))
	expect(result).toEqual({ deleted: 2, failed: 0 })
	expect(app.deleted).toEqual(['delete-1', 'delete-2'])
	expect(app.requests.findIndex((value) => value.method === 'thread/delete')).toBeGreaterThan(
		app.requests.findLastIndex((value) => value.method === 'thread/list'),
	)
	const lists = app.requests.filter((value) => value.method === 'thread/list')
	expect(lists.map((value) => value.params)).toEqual([
		expect.objectContaining({ archived: false, cursor: null }),
		expect.objectContaining({ archived: false, cursor: 'next' }),
		expect.objectContaining({ archived: true, cursor: null }),
	])
	for (const listed of lists) {
		expect(listed.params).toEqual(
			expect.objectContaining({
				limit: 100,
				searchTerm: '<session>',
				useStateDbOnly: true,
			}),
		)
	}
})

test('counts malformed pages and failed deletes while continuing valid work', async () => {
	const app = createMaintenanceApp(
		[
			{ data: 'malformed', nextCursor: null },
			page(
				[
					{ id: 'delete-fails', preview: TITLE_PROMPT, threadSource: 'claudex' },
					{ id: 'delete-succeeds', preview: TITLE_PROMPT, threadSource: 'claudex' },
				],
				null,
			),
		],
		new Set(['delete-fails']),
	)
	const result = await deleteLegacyTitleThreads(app, new Set(['delete-fails', 'delete-succeeds']))
	expect(result).toEqual({ deleted: 1, failed: 2 })
	expect(Object.keys(result).toSorted()).toEqual(['deleted', 'failed'])
	expect(app.deleted).toEqual(['delete-succeeds'])
})
