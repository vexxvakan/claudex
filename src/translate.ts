import type Anthropic from '@anthropic-ai/sdk'
import type OpenAI from 'openai'

import { resolveModel } from './model-catalog.ts'
import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

const SIGNATURE_PREFIX = 'claudex:v1:'
const DISCARDED_SIGNATURE = 'claudex:discarded:v1'

export interface TranslationOptions {
	readonly modelOverride?: string
	readonly reasoningOverride?: 'low' | 'medium' | 'high' | 'max'
}

type ReasoningEffort = NonNullable<
	NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['reasoning']>['effort']
>

export interface TranslatedRequest {
	readonly effort: ReasoningEffort
	readonly input: readonly OpenAI.Responses.ResponseInputItem[]
	readonly instructions: string
	readonly model: string
}

function unsupported(path: string, capability: string): Result<never> {
	return fail(`${path}: ${capability} is unsupported by Codex`, 400)
}

function encodeReasoning(item: OpenAI.Responses.ResponseReasoningItem): string {
	return `${SIGNATURE_PREFIX}${Buffer.from(JSON.stringify(item)).toString('base64url')}`
}

function encodeDiscardedReasoning(): string {
	return DISCARDED_SIGNATURE
}

function decodeReasoning(
	signature: string,
	path: string,
): Result<OpenAI.Responses.ResponseReasoningItem | undefined> {
	if (signature === DISCARDED_SIGNATURE) return ok(undefined)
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

function imageInput(block: Anthropic.ImageBlockParam): OpenAI.Responses.ResponseInputImage {
	return {
		detail: 'auto',
		image_url:
			block.source.type === 'url'
				? block.source.url
				: `data:${block.source.media_type};base64,${block.source.data}`,
		type: 'input_image',
	}
}

function documentInput(
	block: Anthropic.DocumentBlockParam,
	path: string,
): Result<OpenAI.Responses.ResponseInputFile> {
	if (typeof block.source !== 'object' || block.source === null || !('type' in block.source)) {
		return fail(`${path}.source: must be an Anthropic document source`, 400)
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
				if (item.citations !== undefined && item.citations !== null) {
					return unsupported(`${itemPath}.citations`, 'input text citations')
				}
				output.push(inputText(item.text))
				break
			case 'image':
				output.push(imageInput(item))
				break
			case 'document': {
				const document = documentInput(item, itemPath)
				if (!document.ok) return document
				output.push(document.value)
				break
			}
			case 'search_result':
				return unsupported(`${itemPath}.type`, 'search result tool output')
			case 'tool_reference':
				output.push(inputText(`[tool_reference:${item.tool_name}]`))
				break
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
		const rawBlock: unknown = block
		if (isRecord(rawBlock) && rawBlock.type === 'compaction') {
			if (message.role !== 'assistant') {
				return unsupported(`${blockPath}.type`, 'user compaction history')
			}
			flush()
			if (typeof rawBlock.encrypted_content === 'string') {
				items.push({ encrypted_content: rawBlock.encrypted_content, type: 'compaction' })
			}
			continue
		}
		switch (block.type) {
			case 'text':
				if (block.citations !== undefined && block.citations !== null) {
					return unsupported(`${blockPath}.citations`, 'input text citations')
				}
				if (message.role === 'assistant') output.push(outputText(block.text))
				else input.push(inputText(block.text))
				break
			case 'image':
				if (message.role === 'assistant') {
					return unsupported(`${blockPath}.type`, 'assistant image history')
				}
				input.push(imageInput(block))
				break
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
				if (reasoning.value !== undefined) items.push(reasoning.value)
				break
			}
			case 'tool_use':
				flush()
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
): Result<ReasoningEffort> {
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

function validateRequestCapabilities(request: Anthropic.MessageCreateParams): Result<void> {
	if (request.temperature !== undefined) return unsupported('temperature', 'sampling temperature')
	if (request.top_p !== undefined) return unsupported('top_p', 'nucleus sampling')
	if (request.top_k !== undefined) return unsupported('top_k', 'top-k sampling')
	if (request.stop_sequences !== undefined && request.stop_sequences.length > 0) {
		return unsupported('stop_sequences', 'custom stop sequences')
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

export function translateRequest(
	request: Anthropic.MessageCreateParams,
	options: TranslationOptions = {},
): Result<TranslatedRequest> {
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
	const requestedModel =
		options.modelOverride !== undefined && options.modelOverride.length > 0
			? options.modelOverride
			: request.model
	return ok({
		effort: effort.value,
		input,
		instructions: instructions.value,
		model: resolveModel(requestedModel),
	})
}

export {
	decodeReasoning,
	encodeDiscardedReasoning,
	encodeReasoning,
	messageItems as translateMessage,
}
