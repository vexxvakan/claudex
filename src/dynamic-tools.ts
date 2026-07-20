import type Anthropic from '@anthropic-ai/sdk'
import type { DynamicToolCallParams } from '../generated/app-server/v2/DynamicToolCallParams.ts'
import type { DynamicToolCallResponse } from '../generated/app-server/v2/DynamicToolCallResponse.ts'
import type { DynamicToolSpec as GeneratedDynamicToolSpec } from '../generated/app-server/v2/DynamicToolSpec.ts'

import { toJsonValue } from './shared/json.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

export const PARALLEL_TOOL_NAME = 'claude_parallel'
export const CLIENT_TOOL_NAME = 'claude_tool'
export const CLIENT_TOOL_NAMESPACE = 'claude_tools'

export type DynamicFunctionToolSpec = Extract<GeneratedDynamicToolSpec, { type: 'function' }>
export type DynamicToolNamespaceSpec = Extract<GeneratedDynamicToolSpec, { type: 'namespace' }>
export type DynamicToolSpec = GeneratedDynamicToolSpec
export type DynamicToolCall = DynamicToolCallParams

export interface ClaudeToolUse {
	readonly id: string
	readonly input: unknown
	readonly name: string
	readonly type: 'tool_use'
}

export type DynamicToolOutput = DynamicToolCallResponse

interface PendingBatch {
	readonly calls: readonly ClaudeToolUse[]
	readonly resolve: (output: DynamicToolOutput) => void
}

const PARALLEL_DESCRIPTION =
	'Run two or more independent Claude client tools concurrently. Call this once from exec instead of calling the child tools individually. Only include tools that are already loaded in this turn or that ToolSearch returned in this turn; names visible in deferred metadata are not callable. If any child is not loaded, call ToolSearch first and retry.'
const CLIENT_TOOL_DESCRIPTION =
	'Call one Claude Code client tool. Pass the exact name and arguments for a tool already loaded in this turn or returned by ToolSearch in this turn. Do not invoke a name merely because it appears in deferred metadata.'

const CLIENT_TOOL_SCHEMA = {
	additionalProperties: false,
	properties: {
		arguments: { type: 'object' },
		name: { type: 'string' },
	},
	required: ['name', 'arguments'],
	type: 'object',
} as const

const PARALLEL_SCHEMA = {
	additionalProperties: false,
	properties: {
		calls: {
			items: {
				additionalProperties: false,
				properties: {
					arguments: { type: 'object' },
					name: { type: 'string' },
				},
				required: ['name', 'arguments'],
				type: 'object',
			},
			minItems: 2,
			type: 'array',
		},
	},
	required: ['calls'],
	type: 'object',
} as const

export const toolInstructions = (options: {
	readonly clientToolSearch: boolean
	readonly codexWebSearchDisabled: boolean
	readonly codexWebSearchEnabled: boolean
	readonly deferredToolsAvailable: boolean
}): string => {
	const instructions = [
		[
			'You have two channels for staying in conversation with the user:',
			'- You share updates in the `commentary` channel.',
			'- You yield back to the user and end your turn by sending a final message to the `final` channel.',
		].join('\n'),
		'As you work, you send messages to the `commentary` channel. These messages are how you collaborate with the user while you work - stating assumptions and providing updates. These messages should be concise and quickly scannable. The objective of these messages is to make your work easy for the user to understand and verify.',
		"If the user's request requires calling tools, start with a message in the `commentary` channel. The user appreciates consistent, frequent communication during your turn, and should not be left without a commentary update for more than 60 seconds during ongoing work.",
		'Do NOT put a final response (e.g. a blocking / clarifying question) in the commentary channel that should be asked in the final channel. Messages to users in the commentary channel are only for partial updates, partial results, or non-blocking questions that can provide value to users while the AI assistant continues working. The final answer must always be fully self-contained: users should never need to read earlier commentary updates, since they are collapsed after the final answer is shown to users.',
		'Claude Code owns and executes all client tools.',
		'Tool discovery is turn-scoped: a name shown in deferred metadata is not callable until the discovery tool returns it in this turn.',
		`When two or more client tool calls are independent, use the shipped exec tool to call ${PARALLEL_TOOL_NAME} exactly once with every child call.`,
		`Before calling ${PARALLEL_TOOL_NAME}, make sure every child is already loaded or was returned by discovery in this turn. If any child is missing, discover it first and retry; ${PARALLEL_TOOL_NAME} never performs discovery.`,
		'Do not call independent client tools one at a time.',
		'Call a client tool directly only when there is exactly one call or a later call depends on an earlier result.',
		'Pipe output through head, tail, or grep to reduce result size. Avoid cat on large files - use Read with offset/limit instead.',
		'Use offset and limit parameters to read only the sections you need. Avoid re-reading entire files when you only need a few lines.',
	]
	if (options.deferredToolsAvailable) {
		instructions.push(
			`Deferred Claude client tools belong to the ${CLIENT_TOOL_NAMESPACE} namespace. Use tool_search to discover them before calling them.`,
		)
	}
	if (options.clientToolSearch) {
		instructions.push(
			`Claude Code's ToolSearch owns its deferred client registry. Call ToolSearch to discover a client tool, then call ${CLIENT_TOOL_NAME} with the returned tool name and arguments. Use ${PARALLEL_TOOL_NAME} instead when two or more discovered client tools are independent.`,
		)
	}
	if (options.codexWebSearchDisabled && options.clientToolSearch) {
		instructions.push(
			`Codex hosted web search is disabled by the user's config. For web tasks, use ToolSearch to load WebSearch and then call it through ${CLIENT_TOOL_NAME}.`,
		)
	}
	if (options.codexWebSearchEnabled) {
		instructions.push(
			"Codex hosted web search is enabled by the user's config. Use Codex web search directly; do not discover or call Claude Code's WebSearch client tool.",
		)
	}
	return instructions.join('\n')
}

const isToolSearch = (type: string): boolean => {
	return type === 'tool_search_tool_bm25' || type === 'tool_search_tool_bm25_20251119'
}

const isRegexToolSearch = (type: string): boolean => {
	return type === 'tool_search_tool_regex' || type === 'tool_search_tool_regex_20251119'
}

export const dynamicToolSpecs = (
	tools: Anthropic.MessageCreateParams['tools'],
	options: { readonly webSearchEnabled?: boolean } = {},
): Result<DynamicToolSpec[]> => {
	const eager: DynamicFunctionToolSpec[] = []
	const deferred: DynamicFunctionToolSpec[] = []
	let hasClientToolSearch = false
	let hasToolSearch = false
	for (const [index, value] of (tools ?? []).entries()) {
		if (isRecord(value) && typeof value.type === 'string' && value.type !== 'custom') {
			if (value.type.startsWith('web_search_') && options.webSearchEnabled === true) continue
			if (isToolSearch(value.type)) {
				hasToolSearch = true
				continue
			}
			if (isRegexToolSearch(value.type)) {
				return fail(
					`hosted tool ${value.type} requires regex discovery, which Codex does not support`,
					400,
				)
			}
			return fail(`hosted tool ${value.type} is unsupported by Codex app-server`, 400)
		}
		if (isRecord(value) && value.eager_input_streaming != null) {
			return fail(
				`tools[${index}].eager_input_streaming: eager tool input streaming is unsupported by Codex`,
				400,
			)
		}
		if (isRecord(value) && value.input_examples !== undefined) {
			return fail(
				`tools[${index}].input_examples: tool input examples are unsupported by Codex`,
				400,
			)
		}
		if (!isRecord(value) || typeof value.name !== 'string' || !isRecord(value.input_schema)) {
			continue
		}
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(value.name)) {
			return fail(`tool name ${value.name} is not supported by Codex app-server`, 400)
		}
		if (value.name === PARALLEL_TOOL_NAME || value.name === CLIENT_TOOL_NAME) {
			return fail(`${value.name} is reserved by Claudex`, 400)
		}
		if (value.name === 'ToolSearch') hasClientToolSearch = true
		const spec: DynamicFunctionToolSpec = {
			description: typeof value.description === 'string' ? value.description : '',
			inputSchema: toJsonValue(value.input_schema),
			name: value.name,
			type: 'function',
		}
		if (value.defer_loading === true) deferred.push({ ...spec, deferLoading: true })
		else eager.push(spec)
	}
	if (deferred.length > 0 && !hasToolSearch && !hasClientToolSearch) {
		return fail('deferred client tools require a ToolSearch declaration', 400)
	}
	const specs: DynamicToolSpec[] = [...eager]
	if (eager.length + deferred.length > 0) {
		specs.push({
			description: CLIENT_TOOL_DESCRIPTION,
			inputSchema: toJsonValue(CLIENT_TOOL_SCHEMA),
			name: CLIENT_TOOL_NAME,
			type: 'function',
		})
		specs.push({
			description: PARALLEL_DESCRIPTION,
			inputSchema: toJsonValue(PARALLEL_SCHEMA),
			name: PARALLEL_TOOL_NAME,
			type: 'function',
		})
	}
	if (deferred.length > 0 && hasToolSearch) {
		specs.push({
			description: 'Claude Code client tools available through hosted tool discovery.',
			name: CLIENT_TOOL_NAMESPACE,
			tools: deferred,
			type: 'namespace',
		})
	}
	return ok(specs)
}

export const dynamicToolNames = (specs: readonly DynamicToolSpec[]): ReadonlySet<string> => {
	const names = new Set<string>()
	for (const spec of specs) {
		if (spec.type === 'function') {
			if (spec.name !== PARALLEL_TOOL_NAME && spec.name !== CLIENT_TOOL_NAME) {
				names.add(spec.name)
			}
			continue
		}
		for (const tool of spec.tools) names.add(tool.name)
	}
	return names
}

export const hasDeferredTools = (specs: readonly DynamicToolSpec[]): boolean => {
	return specs.some((spec) => spec.type === 'namespace' && spec.tools.length > 0)
}

const reject = (reason: string, message: string, status = 502): Result<never> => {
	return fail(message, status, undefined, reason)
}

const missingToolMessage = (names: readonly string[], registered: ReadonlySet<string>): string => {
	const listed = names.map((name) => `"${name}"`).join(', ')
	const action = registered.has('ToolSearch')
		? 'Call ToolSearch to discover each missing tool in this turn, then retry.'
		: 'Load the missing tool in the current turn before retrying.'
	return `Client tool(s) ${listed} are not loaded in the current turn. ${action}`
}

const parseChildren = (
	call: DynamicToolCall,
	registered: ReadonlySet<string>,
): Result<readonly Omit<ClaudeToolUse, 'id'>[]> => {
	if (
		call.namespace !== undefined &&
		call.namespace !== null &&
		call.namespace !== CLIENT_TOOL_NAMESPACE
	) {
		return reject('unknown_namespace', 'Codex requested an unknown client tool namespace')
	}
	if (call.tool === CLIENT_TOOL_NAME) {
		if (
			!isRecord(call.arguments) ||
			typeof call.arguments.name !== 'string' ||
			!isRecord(call.arguments.arguments)
		) {
			return reject('invalid_dispatch', 'Codex returned an invalid discovered client tool call')
		}
		if (!registered.has(call.arguments.name)) {
			return reject('unregistered_tool', missingToolMessage([call.arguments.name], registered))
		}
		return ok([
			{
				input: call.arguments.arguments,
				name: call.arguments.name,
				type: 'tool_use',
			},
		])
	}
	if (call.tool !== PARALLEL_TOOL_NAME) {
		if (!registered.has(call.tool)) {
			return reject('unregistered_tool', missingToolMessage([call.tool], registered))
		}
		return ok([{ input: call.arguments, name: call.tool, type: 'tool_use' }])
	}
	if (!isRecord(call.arguments) || !Array.isArray(call.arguments.calls)) {
		return reject('invalid_dispatch', 'Codex returned an invalid parallel tool batch')
	}
	if (call.arguments.calls.length < 2) {
		return reject(
			'invalid_dispatch',
			'Codex returned a parallel tool batch with fewer than two calls',
		)
	}
	const children: Omit<ClaudeToolUse, 'id'>[] = []
	const missing = new Set<string>()
	for (const child of call.arguments.calls) {
		if (
			!isRecord(child) ||
			typeof child.name !== 'string' ||
			child.name === PARALLEL_TOOL_NAME ||
			child.name === CLIENT_TOOL_NAME ||
			!isRecord(child.arguments)
		) {
			return reject('invalid_dispatch', 'Codex returned an invalid parallel tool child')
		}
		if (!registered.has(child.name)) {
			missing.add(child.name)
			continue
		}
		children.push({ input: child.arguments, name: child.name, type: 'tool_use' })
	}
	if (missing.size > 0) {
		return reject('unregistered_tool', missingToolMessage([...missing], registered))
	}
	return ok(children)
}

const resultBlocks = (
	messages: Anthropic.MessageCreateParams['messages'],
): Map<string, Anthropic.ToolResultBlockParam> => {
	const results = new Map<string, Anthropic.ToolResultBlockParam>()
	for (const message of messages) {
		if (message.role !== 'user' || !Array.isArray(message.content)) continue
		for (const block of message.content) {
			if (block.type === 'tool_result') results.set(block.tool_use_id, block)
		}
	}
	return results
}

const appendContent = (
	items: DynamicToolOutput['contentItems'][number][],
	content: Anthropic.ToolResultBlockParam['content'],
): void => {
	if (typeof content === 'string') {
		if (content.length > 0) items.push({ text: content, type: 'inputText' })
		return
	}
	for (const block of content ?? []) {
		if (block.type === 'text') {
			items.push({ text: block.text, type: 'inputText' })
		} else if (block.type === 'tool_reference') {
			items.push({ text: `[tool_reference:${block.tool_name}]`, type: 'inputText' })
		} else if (
			block.type === 'image' &&
			block.source.type === 'base64' &&
			typeof block.source.data === 'string'
		) {
			items.push({
				imageUrl: `data:${block.source.media_type};base64,${block.source.data}`,
				type: 'inputImage',
			})
		}
	}
}

export class DynamicToolBridge {
	readonly #pending = new Map<string, PendingBatch>()

	get pendingCount(): number {
		return new Set(this.#pending.values()).size
	}

	get pendingToolCount(): number {
		return this.#pending.size
	}

	hasResult(messages: Anthropic.MessageCreateParams['messages']): boolean {
		for (const id of resultBlocks(messages).keys()) {
			if (this.#pending.has(id)) return true
		}
		return false
	}

	discoveredTools(messages: Anthropic.MessageCreateParams['messages']): ReadonlySet<string> {
		const available = resultBlocks(messages)
		const names = new Set<string>()
		for (const [id, result] of available) {
			const batch = this.#pending.get(id)
			if (batch?.calls.some((call) => call.name === 'ToolSearch') !== true) continue
			if (!Array.isArray(result.content)) continue
			for (const block of result.content) {
				if (block.type === 'tool_reference') names.add(block.tool_name)
			}
		}
		return names
	}

	expire(): void {
		const batches = new Set(this.#pending.values())
		this.#pending.clear()
		for (const batch of batches) {
			batch.resolve({
				contentItems: [{ text: 'Claude client tool results timed out.', type: 'inputText' }],
				success: false,
			})
		}
	}

	suspend(
		call: DynamicToolCall,
		registered: ReadonlySet<string>,
	): Result<{
		readonly output: Promise<DynamicToolOutput>
		readonly toolUses: readonly ClaudeToolUse[]
	}> {
		const parsed = parseChildren(call, registered)
		if (!parsed.ok) return parsed
		const toolUses = parsed.value.map((child) => ({
			id: `toolu_${crypto.randomUUID().replaceAll('-', '')}`,
			input: child.input,
			name: child.name,
			type: child.type,
		}))
		let resolve!: (output: DynamicToolOutput) => void
		const output = new Promise<DynamicToolOutput>((done) => {
			resolve = done
		})
		const batch = { calls: toolUses, resolve }
		for (const toolUse of toolUses) this.#pending.set(toolUse.id, batch)
		return ok({ output, toolUses })
	}

	resume(messages: Anthropic.MessageCreateParams['messages']): Result<boolean> {
		const available = resultBlocks(messages)
		const batches = new Set<PendingBatch>()
		for (const id of available.keys()) {
			const batch = this.#pending.get(id)
			if (batch !== undefined) batches.add(batch)
		}
		if (batches.size === 0) return ok(false)
		if (batches.size !== 1) {
			return reject('cross_batch_result', 'tool results span multiple active Codex turns', 400)
		}
		const batch = [...batches][0] as PendingBatch
		if (!batch.calls.every((call) => available.has(call.id))) {
			return reject('incomplete_batch', 'parallel tool response is incomplete', 400)
		}
		const contentItems: DynamicToolOutput['contentItems'][number][] = []
		let success = true
		for (const [index, call] of batch.calls.entries()) {
			const result = available.get(call.id) as Anthropic.ToolResultBlockParam
			const failed = result.is_error === true
			success &&= !failed
			contentItems.push({
				text: `[${index + 1}:${call.name}:${failed ? 'error' : 'success'}]`,
				type: 'inputText',
			})
			appendContent(contentItems, result.content)
			this.#pending.delete(call.id)
		}
		batch.resolve({ contentItems, success })
		return ok(true)
	}
}
