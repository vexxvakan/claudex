interface HookInput {
	readonly command_args?: unknown
	readonly command_name?: unknown
	readonly hook_event_name?: unknown
	readonly session_id?: unknown
}

interface ControlResponse {
	readonly error?: { readonly message?: unknown }
	readonly message?: unknown
}

function block(reason: string): void {
	process.stdout.write(
		`${JSON.stringify({ decision: 'block', reason, suppressOriginalPrompt: true })}\n`,
	)
}

function commandName(value: unknown): 'contextwindow' | 'fast' | undefined {
	if (typeof value !== 'string') return undefined
	const name = value.split(':').at(-1)
	return name === 'fast' || name === 'contextwindow' ? name : undefined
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

async function update(input: HookInput, command: string, argument = ''): Promise<string> {
	if (typeof input.session_id !== 'string') throw new Error('missing session')
	const url = endpoint()
	if (url === undefined) throw new Error('invalid endpoint')
	const token = Bun.env.ANTHROPIC_AUTH_TOKEN ?? Bun.env.ANTHROPIC_API_KEY ?? 'local'
	const response = await fetch(url, {
		body: JSON.stringify({
			argument,
			command,
			session_id: input.session_id,
		}),
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		},
		method: 'POST',
		signal: AbortSignal.timeout(5_000),
	})
	const body = (await response.json()) as ControlResponse
	if (!response.ok) {
		if (typeof body.error?.message === 'string') return body.error.message
		throw new Error('control rejected')
	}
	if (typeof body.message !== 'string') throw new Error('control rejected')
	return body.message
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
		block(await update(input, command, argument))
	} catch {
		block('Claudex is unavailable. Start the local gateway and retry.')
	}
}

await main()
