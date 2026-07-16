import { createHash } from 'node:crypto'

import type Anthropic from '@anthropic-ai/sdk'
import type OpenAI from 'openai'

import { resolveModel } from './model-catalog.ts'
import { type Result, fail, ok } from './result.ts'

const SIGNATURE_PREFIX = 'claudex:v1:'

export interface TranslationOptions {
	readonly modelOverride?: string
	readonly reasoningOverride?: 'low' | 'medium' | 'high' | 'max'
}

function unsupported(path: string, capability: string): Result<never> {
	return fail(`${path}: ${capability} is unsupported by Codex`, 400)
}

function hasCacheControl(value: { readonly cache_control?: unknown }): boolean {
	return value.cache_control !== undefined && value.cache_control !== null
}

function encodeReasoning(item: OpenAI.Responses.ResponseReasoningItem): string {
	return `${SIGNATURE_PREFIX}${Buffer.from(JSON.stringify(item)).toString('base64url')}`
}

function decodeReasoning(
	signature: string,
	path: string,
): Result<OpenAI.Responses.ResponseReasoningItem> {
	if (!signature.startsWith(SIGNATURE_PREFIX)) {
		return unsupported(path, 'foreign thinking signature')
	}
	try {
		const value = JSON.parse(
			Buffer.from(signature.slice(SIGNATURE_PREFIX.length), 'base64url').toString(),
		) as unknown
		if (
			typeof value !== 'object' ||
			value === null ||
			!('type' in value) ||
			value.type !== 'reasoning' ||
			!('id' in value) ||
			typeof value.id !== 'string' ||
			!('summary' in value) ||
			!Array.isArray(value.summary)
		) {
			return fail(`${path}: malformed Claudex thinking signature`, 400)
		}
		return ok(value as OpenAI.Responses.ResponseReasoningItem)
	} catch (error: unknown) {
		return fail(`${path}: malformed Claudex thinking signature`, 400, error)
	}
}

function inputText(text: string): OpenAI.Responses.ResponseInputText {
	return { text, type: 'input_text' }
}

function outputText(text: string): OpenAI.Responses.ResponseOutputText {
	return { annotations: [], text, type: 'output_text' }
}

function promptCacheKey(
	model: string,
	instructions: string,
	tools: readonly OpenAI.Responses.Tool[],
): string {
	return `claudex:${createHash('sha256')
		.update(JSON.stringify({ instructions, model, tools }))
		.digest('hex')}`
}

function imageInput(
	block: Anthropic.ImageBlockParam,
	path: string,
): Result<OpenAI.Responses.ResponseInputImage> {
	if (hasCacheControl(block)) {
		return unsupported(`${path}.cache_control`, 'prompt cache breakpoints')
	}
	return ok({
		detail: 'auto',
		image_url:
			block.source.type === 'url'
				? block.source.url
				: `data:${block.source.media_type};base64,${block.source.data}`,
		type: 'input_image',
	})
}

function documentInput(
	block: Anthropic.DocumentBlockParam,
	path: string,
): Result<OpenAI.Responses.ResponseInputFile> {
	if (typeof block.source !== 'object' || block.source === null || !('type' in block.source)) {
		return fail(`${path}.source: must be an Anthropic document source`, 400)
	}
	if (hasCacheControl(block)) {
		return unsupported(`${path}.cache_control`, 'prompt cache breakpoints')
	}
	if (block.citations?.enabled === true) {
		return unsupported(`${path}.citations`, 'input document citation configuration')
	}
	if (block.context !== undefined && block.context !== null) {
		return unsupported(`${path}.context`, 'document context')
	}
	const filename = block.title === undefined || block.title === null ? 'document' : block.title
	switch (block.source.type) {
		case 'base64':
			return ok({
				detail: 'auto',
				file_data: `data:${block.source.media_type};base64,${block.source.data}`,
				filename: filename.endsWith('.pdf') ? filename : `${filename}.pdf`,
				type: 'input_file',
			})
		case 'url':
			return ok({ detail: 'auto', file_url: block.source.url, filename, type: 'input_file' })
		case 'text':
			return ok({
				file_data: `data:text/plain;base64,${Buffer.from(block.source.data).toString('base64')}`,
				filename: filename.includes('.') ? filename : `${filename}.txt`,
				type: 'input_file',
			})
		case 'content':
			return unsupported(`${path}.source.type`, 'content-backed documents')
	}
}

function toolResultOutput(
	block: Anthropic.ToolResultBlockParam,
	path: string,
): Result<OpenAI.Responses.ResponseInputItem.FunctionCallOutput> {
	if (hasCacheControl(block)) {
		return unsupported(`${path}.cache_control`, 'prompt cache breakpoints')
	}
	if (block.is_error === true) {
		return unsupported(`${path}.is_error`, 'typed tool errors')
	}
	if (block.content === undefined || typeof block.content === 'string') {
		return ok({
			call_id: block.tool_use_id,
			output: block.content ?? '',
			type: 'function_call_output',
		})
	}
	const output: OpenAI.Responses.ResponseFunctionCallOutputItemList = []
	for (const [index, item] of block.content.entries()) {
		const itemPath = `${path}.content[${index}]`
		switch (item.type) {
			case 'text':
				if (hasCacheControl(item)) {
					return unsupported(`${itemPath}.cache_control`, 'prompt cache breakpoints')
				}
				if (item.citations !== undefined && item.citations !== null) {
					return unsupported(`${itemPath}.citations`, 'input text citations')
				}
				output.push(inputText(item.text))
				break
			case 'image': {
				const image = imageInput(item, itemPath)
				if (!image.ok) return image
				output.push(image.value)
				break
			}
			case 'document': {
				const document = documentInput(item, itemPath)
				if (!document.ok) return document
				output.push(document.value)
				break
			}
			case 'search_result':
				return unsupported(`${itemPath}.type`, 'search result tool output')
			case 'tool_reference':
				return unsupported(`${itemPath}.type`, 'tool reference output')
		}
	}
	return ok({ call_id: block.tool_use_id, output, type: 'function_call_output' })
}

function assistantMessage(
	content: OpenAI.Responses.ResponseOutputMessage['content'],
): OpenAI.Responses.ResponseOutputMessage {
	return {
		content,
		id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
		role: 'assistant',
		status: 'completed',
		type: 'message',
	}
}

function messageItems(
	message: Anthropic.MessageParam,
	messageIndex: number,
): Result<OpenAI.Responses.ResponseInputItem[]> {
	const path = `messages[${messageIndex}]`
	if (message.role === 'system') return ok([])
	if (typeof message.content === 'string') {
		return ok([
			message.role === 'assistant'
				? assistantMessage([outputText(message.content)])
				: { content: [inputText(message.content)], role: message.role, type: 'message' },
		])
	}
	const items: OpenAI.Responses.ResponseInputItem[] = []
	const input: OpenAI.Responses.ResponseInputContent[] = []
	const output: OpenAI.Responses.ResponseOutputMessage['content'] = []
	const flush = (): void => {
		if (message.role === 'assistant' && output.length > 0) {
			items.push(assistantMessage(output.splice(0)))
		} else if (message.role !== 'assistant' && input.length > 0) {
			items.push({ content: input.splice(0), role: message.role, type: 'message' })
		}
	}
	for (const [index, block] of message.content.entries()) {
		const blockPath = `${path}.content[${index}]`
		switch (block.type) {
			case 'text':
				if (hasCacheControl(block)) {
					return unsupported(`${blockPath}.cache_control`, 'prompt cache breakpoints')
				}
				if (block.citations !== undefined && block.citations !== null) {
					return unsupported(`${blockPath}.citations`, 'input text citations')
				}
				if (message.role === 'assistant') output.push(outputText(block.text))
				else input.push(inputText(block.text))
				break
			case 'image': {
				if (message.role === 'assistant') {
					return unsupported(`${blockPath}.type`, 'assistant image history')
				}
				const image = imageInput(block, blockPath)
				if (!image.ok) return image
				input.push(image.value)
				break
			}
			case 'document': {
				if (message.role === 'assistant') {
					return unsupported(`${blockPath}.type`, 'assistant document history')
				}
				const document = documentInput(block, blockPath)
				if (!document.ok) return document
				input.push(document.value)
				break
			}
			case 'thinking': {
				if (message.role !== 'assistant') {
					return unsupported(`${blockPath}.type`, 'user thinking history')
				}
				flush()
				const reasoning = decodeReasoning(block.signature, `${blockPath}.signature`)
				if (!reasoning.ok) return reasoning
				items.push(reasoning.value)
				break
			}
			case 'tool_use':
				flush()
				if (hasCacheControl(block)) {
					return unsupported(`${blockPath}.cache_control`, 'prompt cache breakpoints')
				}
				items.push({
					arguments: JSON.stringify(block.input),
					call_id: block.id,
					id: block.id.startsWith('fc_') ? block.id : `fc_${block.id}`,
					name: block.name,
					type: 'function_call',
				})
				break
			case 'tool_result': {
				flush()
				const toolOutput = toolResultOutput(block, blockPath)
				if (!toolOutput.ok) return toolOutput
				items.push(toolOutput.value)
				break
			}
			case 'mid_conv_system':
				flush()
				if (hasCacheControl(block)) {
					return unsupported(`${blockPath}.cache_control`, 'prompt cache breakpoints')
				}
				items.push({
					content: block.content.map((part) => inputText(part.text)),
					role: 'developer',
					type: 'message',
				})
				break
			default:
				return unsupported(`${blockPath}.type`, `Anthropic content block ${block.type}`)
		}
	}
	flush()
	return ok(items)
}

function systemText(request: Anthropic.MessageCreateParams): Result<string> {
	const parts: string[] = []
	if (typeof request.system === 'string') {
		parts.push(request.system)
	} else if (request.system !== undefined) {
		for (const [index, block] of request.system.entries()) {
			if (block.citations !== undefined && block.citations !== null) {
				return unsupported(`system[${index}].citations`, 'system text citations')
			}
			parts.push(block.text)
		}
	}
	for (const message of request.messages) {
		if (message.role !== 'system') continue
		if (typeof message.content === 'string') {
			parts.push(message.content)
			continue
		}
		for (const block of message.content) {
			if (block.type !== 'text') {
				return unsupported('messages[].content[].type', 'non-text system history')
			}
			parts.push(block.text)
		}
	}
	return ok(parts.join('\n\n'))
}

function reasoningEffort(
	request: Anthropic.MessageCreateParams,
	options: TranslationOptions,
): Result<
	NonNullable<NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['reasoning']>['effort']>
> {
	const explicit = options.reasoningOverride
	if (explicit !== undefined) return ok(explicit === 'max' ? 'xhigh' : explicit)
	if (request.output_config?.effort !== undefined && request.output_config.effort !== null) {
		return ok(request.output_config.effort === 'max' ? 'xhigh' : request.output_config.effort)
	}
	if (request.thinking === undefined || request.thinking.type === 'adaptive') return ok('medium')
	if (request.thinking.type === 'disabled') return ok('none')
	if (request.thinking.display === 'omitted') {
		return unsupported('thinking.display', 'omitted reasoning display')
	}
	if (request.thinking.budget_tokens <= 2048) return ok('low')
	if (request.thinking.budget_tokens <= 8192) return ok('medium')
	if (request.thinking.budget_tokens <= 16_384) return ok('high')
	return ok('xhigh')
}

function caller(
	value: readonly string[] | undefined,
): Array<'direct' | 'programmatic'> | undefined {
	if (value === undefined) return undefined
	const mapped = new Set<'direct' | 'programmatic'>()
	for (const item of value) mapped.add(item === 'direct' ? 'direct' : 'programmatic')
	return [...mapped]
}

function responseTool(tool: Anthropic.ToolUnion, index: number): Result<OpenAI.Responses.Tool> {
	const path = `tools[${index}]`
	if (hasCacheControl(tool)) {
		return unsupported(`${path}.cache_control`, 'prompt cache breakpoints')
	}
	switch (tool.type) {
		case undefined:
		case null:
		case 'custom':
			if (tool.eager_input_streaming !== undefined && tool.eager_input_streaming !== null) {
				return unsupported(`${path}.eager_input_streaming`, 'eager tool input streaming')
			}
			if (tool.input_examples !== undefined) {
				return unsupported(`${path}.input_examples`, 'tool input examples')
			}
			const allowedCallers = caller(tool.allowed_callers)
			const functionTool: OpenAI.Responses.FunctionTool = {
				name: tool.name,
				parameters: tool.input_schema,
				strict: tool.strict ?? false,
				type: 'function',
				...(allowedCallers === undefined ? {} : { allowed_callers: allowedCallers }),
				...(tool.defer_loading === undefined ? {} : { defer_loading: tool.defer_loading }),
				...(tool.description === undefined ? {} : { description: tool.description }),
			}
			return ok(functionTool)
		case 'web_search_20250305':
		case 'web_search_20260209':
		case 'web_search_20260318':
			if (tool.blocked_domains !== undefined && tool.blocked_domains !== null) {
				return unsupported(`${path}.blocked_domains`, 'blocked web-search domains')
			}
			if (tool.max_uses !== undefined && tool.max_uses !== null) {
				return unsupported(`${path}.max_uses`, 'web-search use limits')
			}
			if ('response_inclusion' in tool && tool.response_inclusion !== undefined) {
				return unsupported(`${path}.response_inclusion`, 'web-search response inclusion')
			}
			if (tool.defer_loading === true) {
				return unsupported(`${path}.defer_loading`, 'deferred hosted web search')
			}
			return ok({
				type: 'web_search',
				...(tool.allowed_domains === undefined || tool.allowed_domains === null
					? {}
					: { filters: { allowed_domains: tool.allowed_domains } }),
				...(tool.user_location === undefined ? {} : { user_location: tool.user_location }),
			})
		case 'tool_search_tool_bm25':
		case 'tool_search_tool_bm25_20251119':
		case 'tool_search_tool_regex':
		case 'tool_search_tool_regex_20251119':
			return ok({ execution: 'server', type: 'tool_search' })
		default:
			return unsupported(`${path}.type`, `Anthropic tool ${tool.type}`)
	}
}

function toolChoice(
	request: Anthropic.MessageCreateParams,
): Result<NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['tool_choice']>> {
	const choice = request.tool_choice
	if (choice === undefined || choice.type === 'auto') return ok('auto')
	if (choice.type === 'none') return ok('none')
	if (choice.type === 'any') return ok('required')
	const tool = request.tools?.find((candidate) => candidate.name === choice.name)
	if (
		tool !== undefined &&
		tool.type !== undefined &&
		tool.type !== null &&
		tool.type !== 'custom'
	) {
		return unsupported('tool_choice.name', 'forcing a hosted Anthropic tool')
	}
	return ok({ name: choice.name, type: 'function' })
}

function validateRequestCapabilities(request: Anthropic.MessageCreateParams): Result<void> {
	if (request.temperature !== undefined) return unsupported('temperature', 'sampling temperature')
	if (request.top_p !== undefined) return unsupported('top_p', 'nucleus sampling')
	if (request.top_k !== undefined) return unsupported('top_k', 'top-k sampling')
	if (request.stop_sequences !== undefined && request.stop_sequences.length > 0) {
		return unsupported('stop_sequences', 'custom stop sequences')
	}
	if (request.cache_control !== undefined && request.cache_control !== null) {
		return unsupported('cache_control', 'prompt cache control')
	}
	if (request.container !== undefined && request.container !== null) {
		return unsupported('container', 'container reuse')
	}
	if (request.inference_geo !== undefined && request.inference_geo !== null) {
		return unsupported('inference_geo', 'inference geography')
	}
	if (request.user_profile_id !== undefined) {
		return unsupported('user_profile_id', 'user profile attribution')
	}
	return ok(undefined)
}

export function toResponsesRequest(
	request: Anthropic.MessageCreateParams,
	options: TranslationOptions = {},
): Result<OpenAI.Responses.ResponseCreateParamsStreaming> {
	const capabilities = validateRequestCapabilities(request)
	if (!capabilities.ok) return capabilities
	const instructions = systemText(request)
	if (!instructions.ok) return instructions
	const effort = reasoningEffort(request, options)
	if (!effort.ok) return effort
	const input: OpenAI.Responses.ResponseInputItem[] = []
	for (const [index, message] of request.messages.entries()) {
		const items = messageItems(message, index)
		if (!items.ok) return items
		input.push(...items.value)
	}
	if (input.length === 0) return fail('messages: contains no model input', 400)
	const tools: OpenAI.Responses.Tool[] = []
	for (const [index, sourceTool] of (request.tools ?? []).entries()) {
		const tool = responseTool(sourceTool, index)
		if (!tool.ok) return tool
		tools.push(tool.value)
	}
	const choice = toolChoice(request)
	if (!choice.ok) return choice
	const requestedModel =
		options.modelOverride !== undefined && options.modelOverride.length > 0
			? options.modelOverride
			: request.model
	const format = request.output_config?.format
	const translated: OpenAI.Responses.ResponseCreateParamsStreaming = {
		include: ['reasoning.encrypted_content', 'web_search_call.action.sources'],
		input,
		instructions: instructions.value,
		model: resolveModel(requestedModel),
		parallel_tool_calls:
			request.tool_choice === undefined ||
			request.tool_choice.type === 'none' ||
			request.tool_choice.disable_parallel_tool_use !== true,
		reasoning: { effort: effort.value, summary: 'concise' },
		...(request.service_tier === 'standard_only' ? { service_tier: 'default' as const } : {}),
		prompt_cache_key: promptCacheKey(resolveModel(requestedModel), instructions.value, tools),
		store: false,
		stream: true,
		...(format === undefined || format === null
			? {}
			: {
					text: {
						format: {
							name: 'anthropic_output',
							schema: format.schema,
							strict: true,
							type: 'json_schema',
						},
					},
				}),
		tool_choice: choice.value,
		...(tools.length === 0 ? {} : { tools }),
	}
	return ok(translated)
}

export { decodeReasoning, encodeReasoning }
