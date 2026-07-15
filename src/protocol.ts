export type JsonPrimitive = boolean | number | string | null

export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue }

export type AnthropicRole = 'user' | 'assistant' | 'system'

export interface AnthropicTextBlock {
	readonly type: 'text'
	readonly text: string
}

export interface AnthropicImageBlock {
	readonly type: 'image'
	readonly source: {
		readonly type: 'base64' | 'url'
		readonly media_type?: string
		readonly data?: string
		readonly url?: string
	}
}

export interface AnthropicToolUseBlock {
	readonly type: 'tool_use'
	readonly id: string
	readonly name: string
	readonly input: JsonValue
}

export interface AnthropicToolResultBlock {
	readonly type: 'tool_result'
	readonly tool_use_id: string
	readonly content?: string | readonly AnthropicContentBlock[]
	readonly is_error?: boolean
}

export interface AnthropicThinkingBlock {
	readonly type: 'thinking'
	readonly thinking: string
	readonly signature?: string
}

export type AnthropicContentBlock =
	| AnthropicTextBlock
	| AnthropicImageBlock
	| AnthropicToolUseBlock
	| AnthropicToolResultBlock
	| AnthropicThinkingBlock

export interface AnthropicMessage {
	readonly role: AnthropicRole
	readonly content: string | readonly AnthropicContentBlock[]
}

export interface AnthropicTool {
	readonly name: string
	readonly description?: string
	readonly input_schema: JsonValue
}

export type AnthropicToolChoice =
	| { readonly type: 'auto' }
	| { readonly type: 'any' }
	| { readonly type: 'tool'; readonly name: string }

export interface AnthropicRequest {
	readonly model: string
	readonly max_tokens: number
	readonly messages: readonly AnthropicMessage[]
	readonly system?: string | readonly AnthropicTextBlock[]
	readonly tools?: readonly AnthropicTool[]
	readonly tool_choice?: AnthropicToolChoice
	readonly stream: boolean
	readonly temperature?: number
	readonly top_p?: number
	readonly stop_sequences?: readonly string[]
	readonly thinking?:
		| { readonly type: 'adaptive' }
		| { readonly type: 'disabled' }
		| { readonly type: 'enabled'; readonly budget_tokens: number }
	readonly output_config?: {
		readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
	}
	readonly metadata?: { readonly user_id?: string }
	readonly service_tier?: 'auto' | 'standard_only'
}

export interface ResponsesInputText {
	readonly type: 'input_text'
	readonly text: string
}

export interface ResponsesInputImage {
	readonly type: 'input_image'
	readonly image_url?: string
	readonly detail?: 'low' | 'high' | 'auto' | 'original'
}

export interface ResponsesOutputText {
	readonly type: 'output_text'
	readonly text: string
}

export type ResponsesMessageContent = ResponsesInputText | ResponsesInputImage | ResponsesOutputText

export interface ResponsesMessageInput {
	readonly type: 'message'
	readonly role: 'user' | 'assistant' | 'developer'
	readonly content: readonly ResponsesMessageContent[]
}

export interface ResponsesFunctionCall {
	readonly type: 'function_call'
	readonly id: string
	readonly call_id: string
	readonly name: string
	readonly arguments: string
}

export interface ResponsesFunctionCallOutput {
	readonly type: 'function_call_output'
	readonly call_id: string
	readonly output: string
}

export type ResponsesInputItem =
	| ResponsesMessageInput
	| ResponsesFunctionCall
	| ResponsesFunctionCallOutput

export interface ResponsesTool {
	readonly type: 'function'
	readonly name: string
	readonly description?: string
	readonly parameters: JsonValue
}

export type ResponsesToolChoice =
	| 'auto'
	| 'none'
	| 'required'
	| { readonly type: 'function'; readonly name: string }

export interface ResponsesRequest {
	readonly model: string
	readonly instructions: string
	readonly input: readonly ResponsesInputItem[]
	readonly tools?: readonly ResponsesTool[]
	readonly tool_choice: ResponsesToolChoice
	readonly parallel_tool_calls: boolean
	readonly reasoning: {
		readonly effort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
		readonly summary: 'concise'
	}
	readonly store: false
	readonly stream: true
	readonly include: readonly string[]
	readonly temperature?: number
	readonly top_p?: number
	readonly stop?: readonly string[]
	readonly service_tier?: string
	readonly client_metadata?: { readonly user_id?: string }
}

export interface ResponsesEvent {
	readonly type: string
	readonly [key: string]: unknown
}

export interface AnthropicUsage {
	readonly input_tokens: number
	readonly output_tokens: number
}

export interface AnthropicResponse {
	readonly id: string
	readonly type: 'message'
	readonly role: 'assistant'
	readonly model: string
	readonly content: readonly AnthropicContentBlock[]
	readonly stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | null
	readonly stop_sequence: string | null
	readonly usage: AnthropicUsage
}
