import type Anthropic from '@anthropic-ai/sdk'
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base'

export interface RoughTokenEstimate {
	readonly inputTokens: number
	readonly serializedCharacters: number
}

export function roughInputTokenEstimate(
	request: Anthropic.MessageCountTokensParams,
): RoughTokenEstimate {
	const serialized = JSON.stringify({
		messages: request.messages,
		output_config: request.output_config,
		system: request.system,
		thinking: request.thinking,
		tool_choice: request.tool_choice,
		tools: request.tools,
	})
	// o200k_base counts this serialization exactly, but Codex's private request framing is
	// unavailable. The result remains a preflight estimate, never billing or completed-turn usage.
	return {
		inputTokens: Math.max(1, countTokens(serialized)),
		serializedCharacters: serialized.length,
	}
}
