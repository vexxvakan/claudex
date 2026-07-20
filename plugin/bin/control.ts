import { open } from 'node:fs/promises'

interface HookInput {
	readonly command_args?: unknown
	readonly command_name?: unknown
	readonly hook_event_name?: unknown
	readonly session_id?: unknown
	readonly transcript_path?: unknown
}

interface ControlResponse {
	readonly error?: { readonly message?: unknown }
	readonly message?: unknown
	readonly settings?: { readonly contextWindow?: unknown }
}

interface ControlUpdate {
	readonly contextWindow?: 'long' | 'standard'
	readonly message: string
}

const TRANSCRIPT_TAIL_BYTES = 256 * 1024
const gatewayModelPattern = /^(claude-gpt-5\.6-(?:sol|terra|luna))(?:\[1m\])?$/
const displayModelPattern = /Set model to GPT 5\.6 (Sol|Terra|Luna)\b/

function block(reason: string): void {
	process.stdout.write(
		`${JSON.stringify({ decision: 'block', reason, suppressOriginalPrompt: true })}\n`,
	)
}

function commandName(value: unknown): 'compaction' | 'contextwindow' | 'fast' | undefined {
	if (typeof value !== 'string') return undefined
	const name = value.split(':').at(-1)
	return name === 'fast' || name === 'contextwindow' || name === 'compaction' ? name : undefined
}

function endpoint(): URL | undefined {
	const configured = Bun.env.ANTHROPIC_BASE_URL
	if (configured === undefined) return undefined
	try {
		const base = new URL(configured)
		if (!['127.0.0.1', '::1', 'localhost'].includes(base.hostname)) return undefined
		return new URL('/v1/claudex/session-control', base)
	} catch {
		return undefined
	}
}

async function update(input: HookInput, command: string, argument = ''): Promise<ControlUpdate> {
	if (typeof input.session_id !== 'string') throw new Error('missing session')
	const url = endpoint()
	if (url === undefined) throw new Error('invalid endpoint')
	const response = await fetch(url, {
		body: JSON.stringify({
			argument,
			command,
			session_id: input.session_id,
		}),
		headers: {
			authorization: 'Bearer local',
			'content-type': 'application/json',
		},
		method: 'POST',
		signal: AbortSignal.timeout(5_000),
	})
	const body = (await response.json()) as ControlResponse
	if (!response.ok) {
		if (typeof body.error?.message === 'string') return { message: body.error.message }
		throw new Error('control rejected')
	}
	if (typeof body.message !== 'string') throw new Error('control rejected')
	const contextWindow = body.settings?.contextWindow
	return {
		...(contextWindow === 'long' || contextWindow === 'standard' ? { contextWindow } : {}),
		message: body.message,
	}
}

function canonicalGatewayModel(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	return gatewayModelPattern.exec(value)?.[1]
}

function transcriptModel(value: unknown): string | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	const message = Reflect.get(value, 'message')
	if (typeof message !== 'object' || message === null) return undefined
	const model = canonicalGatewayModel(Reflect.get(message, 'model'))
	if (model !== undefined) return model
	const content = Reflect.get(message, 'content')
	if (typeof content !== 'string') return undefined
	const name = displayModelPattern.exec(content)?.[1]?.toLowerCase()
	return name === undefined ? undefined : `claude-gpt-5.6-${name}`
}

export async function selectedGatewayModel(path: unknown): Promise<string | undefined> {
	if (typeof path !== 'string' || path.length === 0) return undefined
	let file: Awaited<ReturnType<typeof open>> | undefined
	try {
		file = await open(path, 'r')
		const size = (await file.stat()).size
		const length = Math.min(size, TRANSCRIPT_TAIL_BYTES)
		const buffer = Buffer.alloc(length)
		await file.read(buffer, 0, length, size - length)
		const lines = buffer.toString('utf8').split('\n')
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index]
			if (line === undefined || line.length === 0) continue
			try {
				const model = transcriptModel(JSON.parse(line))
				if (model !== undefined) return model
			} catch {
				// The bounded tail can begin in the middle of a JSONL record.
			}
		}
	} catch {
		return undefined
	} finally {
		await file?.close().catch(() => undefined)
	}
	return undefined
}

export function contextMeterHint(
	contextWindow: 'long' | 'standard',
	model: string | undefined,
): string {
	if (contextWindow === 'long') {
		return model === undefined
			? ' Claude Code cannot update /context from this hook. To show 1M, reselect the current GPT route with [1m] appended to its model id.'
			: ` Claude Code cannot update /context from this hook. Run /model ${model}[1m] to make its meter show 1M; [1m] is a client annotation and Claudex still receives ${model}.`
	}
	return model === undefined
		? ' Claude Code cannot update /context from this hook. Reselect the current GPT route without [1m] to leave long-context display mode.'
		: ` Claude Code cannot update /context from this hook. Run /model ${model} to remove its 1M client annotation. Claude Code will show its 200K fallback; Claudex still uses the reported 272K profile.`
}

async function main(): Promise<void> {
	let input: HookInput
	try {
		input = JSON.parse(await Bun.stdin.text()) as HookInput
	} catch {
		block('Claudex could not read the Claude Code hook event.')
		return
	}
	if (input.hook_event_name === 'SessionEnd') {
		await update(input, 'session_end').catch(() => undefined)
		return
	}
	const command = commandName(input.command_name)
	if (command === undefined) {
		block('Claudex received an unsupported plugin command.')
		return
	}
	try {
		const argument = typeof input.command_args === 'string' ? input.command_args : ''
		const result = await update(input, command, argument)
		const confirmed =
			result.message.startsWith('Context set to ') ||
			result.message.includes('context is already selected')
		if (command !== 'contextwindow' || result.contextWindow === undefined || !confirmed) {
			block(result.message)
			return
		}
		const model = await selectedGatewayModel(input.transcript_path)
		block(result.message + contextMeterHint(result.contextWindow, model))
	} catch {
		block('Claudex is unavailable. Start the local gateway and retry.')
	}
}

if (import.meta.main) await main()
