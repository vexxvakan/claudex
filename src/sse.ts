import type OpenAI from 'openai'

import { type Result, fail, ok } from './result.ts'

interface RecordValue {
	readonly [key: string]: unknown
}

function isRecord(value: unknown): value is RecordValue {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBlock(block: string): Result<OpenAI.Responses.ResponseStreamEvent | undefined> {
	const lines = block.split('\n')
	const data: string[] = []
	for (const line of lines) {
		if (line.startsWith('data:')) {
			data.push(line.slice(5).trimStart())
		}
	}
	if (data.length === 0) {
		return ok(undefined)
	}
	const value = data.join('\n')
	if (value === '[DONE]') {
		return ok(undefined)
	}
	try {
		const parsed = JSON.parse(value) as unknown
		if (!isRecord(parsed) || typeof parsed.type !== 'string') {
			return fail('Codex returned an invalid SSE event', 502)
		}
		return ok(parsed as unknown as OpenAI.Responses.ResponseStreamEvent)
	} catch (error: unknown) {
		return fail('Unable to parse a Codex SSE event', 502, error)
	}
}

export type SseHandler = (event: OpenAI.Responses.ResponseStreamEvent) => Result<void>

export function consumeSse(
	body: ReadableStream<Uint8Array>,
	handler: SseHandler,
): Promise<Result<void>> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ''

	const handleBlock = (block: string): Result<void> => {
		const parsed = parseBlock(block)
		if (!parsed.ok) {
			return parsed
		}
		return parsed.value === undefined ? ok(undefined) : handler(parsed.value)
	}

	const drain = (done: boolean, chunk: Uint8Array | undefined): Result<void> => {
		buffer += decoder.decode(chunk === undefined ? new Uint8Array() : chunk, { stream: !done })
		buffer = buffer.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
		let separator = buffer.indexOf('\n\n')
		while (separator >= 0) {
			const block = buffer.slice(0, separator)
			buffer = buffer.slice(separator + 2)
			const result = handleBlock(block)
			if (!result.ok) {
				return result
			}
			separator = buffer.indexOf('\n\n')
		}
		return ok(undefined)
	}

	const finish = (): Result<void> => {
		const trailing = drain(true, undefined)
		if (!trailing.ok) {
			return trailing
		}
		if (buffer.trim().length === 0) {
			return ok(undefined)
		}
		return handleBlock(buffer)
	}

	const read = (): Promise<Result<void>> =>
		reader
			.read()
			.then((chunk) => {
				const drained = drain(chunk.done, chunk.value)
				if (!drained.ok) {
					return reader.cancel().then(() => drained)
				}
				return chunk.done ? Promise.resolve(finish()) : read()
			})
			.catch((error: unknown) => fail('Codex SSE stream failed', 502, error))
	return read()
}
