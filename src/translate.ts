import { type Result, fail, ok } from './result.ts'
import type {
	AnthropicContentBlock,
	AnthropicMessage,
	AnthropicRequest,
	AnthropicToolResultBlock,
	AnthropicToolUseBlock,
	JsonValue,
	ResponsesFunctionCall,
	ResponsesFunctionCallOutput,
	ResponsesInputImage,
	ResponsesInputItem,
	ResponsesMessageContent,
	ResponsesMessageInput,
	ResponsesRequest,
	ResponsesTool,
	ResponsesToolChoice,
} from './protocol.ts'

export interface TranslationOptions {
	readonly modelOverride?: string
	readonly reasoningOverride?: 'low' | 'medium' | 'high' | 'max'
}

function encode(value: JsonValue): string {
	const encoded = JSON.stringify(value)
	return encoded === undefined ? 'null' : encoded
}

function contentText(content: string | readonly AnthropicContentBlock[] | undefined): string {
	if (typeof content === 'string') {
		return content
	}
	if (content === undefined) {
		return ''
	}
	const parts: string[] = []
	for (const block of content) {
		if (block.type === 'text') {
			parts.push(block.text)
		}
		if (block.type === 'thinking') {
			parts.push(block.thinking)
		}
	}
	return parts.join('')
}

function imageInput(block: {
	readonly source: {
		readonly type: 'base64' | 'url'
		readonly media_type?: string
		readonly data?: string
		readonly url?: string
	}
}): ResponsesInputImage {
	if (block.source.type === 'url') {
		return block.source.url === undefined
			? { type: 'input_image' }
			: { image_url: block.source.url, type: 'input_image' }
	}
	const mediaType =
		block.source.media_type === undefined ? 'application/octet-stream' : block.source.media_type
	const data = block.source.data === undefined ? '' : block.source.data
	return { image_url: `data:${mediaType};base64,${data}`, type: 'input_image' }
}

function textInput(text: string, role: 'user' | 'assistant'): ResponsesMessageContent {
	return role === 'assistant' ? { text, type: 'output_text' } : { text, type: 'input_text' }
}

function functionCall(block: AnthropicToolUseBlock): ResponsesFunctionCall {
	return {
		arguments: encode(block.input),
		call_id: block.id,
		id: block.id.startsWith('fc_') ? block.id : `fc_${block.id}`,
		name: block.name,
		type: 'function_call',
	}
}

function functionCallOutput(block: AnthropicToolResultBlock): ResponsesFunctionCallOutput {
	const output = contentText(block.content)
	return {
		call_id: block.tool_use_id,
		output:
			output === '' && block.content !== undefined ? encode(block.content as JsonValue) : output,
		type: 'function_call_output',
	}
}

function messageInput(
	role: 'user' | 'assistant',
	content: readonly ResponsesMessageContent[],
): ResponsesMessageInput {
	return { content, role, type: 'message' }
}

function messageItems(message: AnthropicMessage): ResponsesInputItem[] {
	if (message.role === 'system') {
		return []
	}
	const role = message.role === 'assistant' ? 'assistant' : 'user'
	if (typeof message.content === 'string') {
		return [messageInput(role, [textInput(message.content, role)])]
	}
	const content: ResponsesMessageContent[] = []
	const items: ResponsesInputItem[] = []
	for (const block of message.content) {
		switch (block.type) {
			case 'text': {
				content.push(textInput(block.text, role))
				break
			}
			case 'image': {
				content.push(imageInput(block))
				break
			}
			case 'thinking': {
				if (message.role === 'assistant') content.push(textInput(block.thinking, role))
				break
			}
			case 'tool_use': {
				items.push(functionCall(block))
				break
			}
			case 'tool_result': {
				items.push(functionCallOutput(block))
				break
			}
		}
	}
	if (content.length > 0) {
		items.unshift(messageInput(role, content))
	}
	return items
}

function systemText(request: AnthropicRequest): string {
	const parts: string[] = []
	if (request.system !== undefined) {
		if (typeof request.system === 'string') {
			parts.push(request.system)
		} else {
			for (const block of request.system) {
				parts.push(block.text)
			}
		}
	}
	for (const message of request.messages) {
		if (message.role === 'system') {
			parts.push(contentText(message.content))
		}
	}
	return parts.join('\n\n')
}

function reasoningEffort(
	request: AnthropicRequest,
	options: TranslationOptions,
): ResponsesRequest['reasoning']['effort'] {
	const explicit = options.reasoningOverride
	if (explicit === 'max') {
		return 'xhigh'
	}
	if (explicit !== undefined) {
		return explicit
	}
	if (request.output_config !== undefined && request.output_config.effort !== undefined) {
		return request.output_config.effort === 'max' ? 'xhigh' : request.output_config.effort
	}
	if (request.thinking !== undefined) {
		if (request.thinking.type === 'disabled') {
			return 'none'
		}
		if (request.thinking.type === 'adaptive') {
			return 'medium'
		}
		if (request.thinking.budget_tokens <= 2048) {
			return 'low'
		}
		if (request.thinking.budget_tokens <= 8192) {
			return 'medium'
		}
		if (request.thinking.budget_tokens <= 16_384) {
			return 'high'
		}
		return 'xhigh'
	}
	return 'medium'
}

function modelName(request: AnthropicRequest, options: TranslationOptions): string {
	if (options.modelOverride !== undefined && options.modelOverride.length > 0) {
		return options.modelOverride
	}
	if (
		request.model.startsWith('claude-') ||
		request.model === 'sonnet' ||
		request.model === 'opus' ||
		request.model === 'haiku'
	) {
		return 'gpt-5.6-luna'
	}
	return request.model
}

type AnthropicTool = NonNullable<AnthropicRequest['tools']>[number]

function responseTool(tool: AnthropicTool): ResponsesTool {
	return {
		name: tool.name,
		parameters: tool.input_schema,
		type: 'function',
		...(tool.description === undefined ? {} : { description: tool.description }),
	}
}

function toolChoice(request: AnthropicRequest): ResponsesToolChoice {
	const choice = request.tool_choice
	if (choice === undefined || choice.type === 'auto') {
		return 'auto'
	}
	if (choice.type === 'any') {
		return 'required'
	}
	return { name: choice.name, type: 'function' }
}

export function toResponsesRequest(
	request: AnthropicRequest,
	options: TranslationOptions = {},
): Result<ResponsesRequest> {
	const input: ResponsesInputItem[] = []
	for (const message of request.messages) {
		const items = messageItems(message)
		for (const item of items) {
			input.push(item)
		}
	}
	if (input.length === 0) {
		return fail('messages contain no model input', 400)
	}
	const tools = request.tools === undefined ? undefined : request.tools.map(responseTool)
	return ok({
		model: modelName(request, options),
		instructions: systemText(request),
		input,
		...(tools === undefined ? {} : { tools }),
		tool_choice: toolChoice(request),
		parallel_tool_calls: true,
		reasoning: { effort: reasoningEffort(request, options), summary: 'concise' },
		store: false,
		stream: true,
		include: [],
		...(request.temperature === undefined ? {} : { temperature: request.temperature }),
		...(request.top_p === undefined ? {} : { top_p: request.top_p }),
		...(request.service_tier === undefined ? {} : { service_tier: request.service_tier }),
		...(request.metadata === undefined ? {} : { client_metadata: request.metadata }),
	})
}
