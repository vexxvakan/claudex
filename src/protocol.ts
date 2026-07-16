import type Anthropic from '@anthropic-ai/sdk'
import type OpenAI from 'openai'

export type AnthropicRequest = Anthropic.MessageCreateParams
export type AnthropicMessage = Anthropic.MessageParam
export type AnthropicContentBlock = Anthropic.ContentBlock
export type AnthropicContentBlockParam = Anthropic.ContentBlockParam
export type AnthropicResponse = Anthropic.Message
export type AnthropicUsage = Anthropic.Usage
export type AnthropicStreamEvent = Anthropic.RawMessageStreamEvent

export type ResponsesEvent = OpenAI.Responses.ResponseStreamEvent
export type ResponsesInputItem = OpenAI.Responses.ResponseInputItem
export type ResponsesTool = OpenAI.Responses.Tool
export type ResponsesToolChoice = NonNullable<
	OpenAI.Responses.ResponseCreateParamsStreaming['tool_choice']
>
export type ResponsesRequest = OpenAI.Responses.ResponseCreateParamsStreaming & {
	readonly include: NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['include']>
	readonly input: OpenAI.Responses.ResponseInput
	readonly instructions: string
	readonly model: NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['model']>
	readonly parallel_tool_calls: boolean
	readonly reasoning: NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['reasoning']> & {
		readonly effort: NonNullable<
			NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming['reasoning']>['effort']
		>
	}
	readonly store: false
	readonly stream: true
	readonly tool_choice: ResponsesToolChoice
}
