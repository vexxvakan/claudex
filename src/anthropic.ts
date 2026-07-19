import type Anthropic from '@anthropic-ai/sdk'

import { type Result, fail, ok } from './shared/result.ts'
import { isRecord } from './shared/value.ts'

export function parseAnthropicRequest(value: unknown): Result<Anthropic.MessageCreateParams> {
	if (!isRecord(value)) {
		return fail('request body must be a JSON object', 400)
	}
	if (typeof value.model !== 'string' || value.model.length === 0) {
		return fail('model must be a non-empty string', 400)
	}
	if (
		typeof value.max_tokens !== 'number' ||
		!Number.isFinite(value.max_tokens) ||
		value.max_tokens < 0
	) {
		return fail('max_tokens must be a non-negative number', 400)
	}
	if (!Array.isArray(value.messages) || value.messages.length === 0) {
		return fail('messages must not be empty', 400)
	}
	if (value.stream !== undefined && typeof value.stream !== 'boolean') {
		return fail('stream must be a boolean', 400)
	}
	return ok(value as unknown as Anthropic.MessageCreateParams)
}

export function parseTokenCountRequest(value: unknown): Result<Anthropic.MessageCountTokensParams> {
	if (!isRecord(value)) {
		return fail('request body must be a JSON object', 400)
	}
	if (typeof value.model !== 'string' || value.model.length === 0) {
		return fail('model must be a non-empty string', 400)
	}
	if (!Array.isArray(value.messages) || value.messages.length === 0) {
		return fail('messages must not be empty', 400)
	}
	return ok(value as unknown as Anthropic.MessageCountTokensParams)
}
