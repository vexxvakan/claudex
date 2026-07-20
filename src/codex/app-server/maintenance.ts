import type { ThreadSourceKind } from '../../../generated/app-server/v2/ThreadSourceKind.ts'
import { isRecord } from '../../shared/value.ts'
import { isClaudeCodeTitlePrompt } from '../bridge/claude-code.ts'
import { type AppServerClient, decodeObjectResponse } from './client.ts'
import type { Decoder } from './connection.ts'

interface ListedThread {
	readonly id: string
	readonly preview: string
}

interface ThreadPage {
	readonly data: readonly ListedThread[]
	readonly nextCursor: string | null
}

export interface TitleThreadCleanup {
	readonly deleted: number
	readonly failed: number
}

const SOURCE_KINDS = Object.keys({
	appServer: true,
	cli: true,
	exec: true,
	subAgent: true,
	subAgentCompact: true,
	subAgentOther: true,
	subAgentReview: true,
	subAgentThreadSpawn: true,
	unknown: true,
	vscode: true,
} satisfies Record<ThreadSourceKind, true>) as ThreadSourceKind[]

const decodeThreadPage: Decoder<ThreadPage> = (value) => {
	if (!isRecord(value) || !Array.isArray(value.data)) {
		throw new Error('Invalid Codex thread list response')
	}
	if (value.nextCursor !== null && typeof value.nextCursor !== 'string') {
		throw new Error('Invalid Codex thread list response')
	}
	const data = value.data.map((thread) => {
		if (!isRecord(thread) || typeof thread.id !== 'string' || typeof thread.preview !== 'string') {
			throw new Error('Invalid Codex thread list response')
		}
		return {
			id: thread.id,
			preview: thread.preview,
		}
	})
	return { data, nextCursor: value.nextCursor }
}

export const deleteLegacyTitleThreads = async (
	app: AppServerClient,
	ownedThreadIds: ReadonlySet<string>,
): Promise<TitleThreadCleanup> => {
	const candidates = new Set<string>()
	let listFailures = 0

	const collect = async (archived: boolean): Promise<void> => {
		let cursor: string | null = null
		try {
			do {
				// Pagination is ordered and each cursor depends on the previous response.
				// oxlint-disable-next-line no-await-in-loop
				const page: ThreadPage = await app.request(
					{
						method: 'thread/list',
						params: {
							archived,
							cursor,
							limit: 100,
							searchTerm: '<session>',
							sourceKinds: SOURCE_KINDS,
							useStateDbOnly: true,
						},
					},
					decodeThreadPage,
				)
				for (const thread of page.data) {
					if (ownedThreadIds.has(thread.id) && isClaudeCodeTitlePrompt(thread.preview)) {
						candidates.add(thread.id)
					}
				}
				cursor = page.nextCursor
			} while (cursor !== null)
		} catch {
			listFailures += 1
		}
	}

	await collect(false)
	await collect(true)
	const deleted = await Promise.allSettled(
		[...candidates].map((threadId) =>
			app.request({ method: 'thread/delete', params: { threadId } }, decodeObjectResponse),
		),
	)
	return {
		deleted: deleted.filter((result) => result.status === 'fulfilled').length,
		failed: listFailures + deleted.filter((result) => result.status === 'rejected').length,
	}
}
