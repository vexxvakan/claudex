import { isRecord } from '../../shared/value.ts'
import type { Decoder } from './connection.ts'

export type WebSearchMode = 'cached' | 'disabled' | 'indexed' | 'live'

export interface ThreadIsolation {
	readonly mcpServers: Readonly<Record<string, { readonly enabled: false }>>
	readonly plugins: Readonly<Record<string, { readonly enabled: false }>>
}

export interface AppServerConfigProjection {
	readonly threadIsolation: ThreadIsolation
	readonly webSearchMode: WebSearchMode | undefined
}

export const isWebSearchEnabled = (mode: WebSearchMode | undefined): boolean =>
	mode === 'cached' || mode === 'indexed' || mode === 'live'

const disabledEntries = (value: unknown): Readonly<Record<string, { readonly enabled: false }>> => {
	if (!isRecord(value)) return {}
	return Object.fromEntries(Object.keys(value).map((name) => [name, { enabled: false }]))
}

export const decodeConfigProjection: Decoder<AppServerConfigProjection> = (value) => {
	if (!isRecord(value) || !isRecord(value.config)) {
		throw new Error('Invalid Codex config response')
	}
	const webSearchMode = value.config.web_search
	if (
		webSearchMode !== null &&
		webSearchMode !== undefined &&
		webSearchMode !== 'cached' &&
		webSearchMode !== 'disabled' &&
		webSearchMode !== 'indexed' &&
		webSearchMode !== 'live'
	) {
		throw new Error('Invalid Codex web search mode')
	}
	return {
		threadIsolation: {
			mcpServers: disabledEntries(value.config.mcp_servers),
			plugins: disabledEntries(value.config.plugins),
		},
		webSearchMode: webSearchMode ?? undefined,
	}
}
