# Architecture

## Settled contract

- Claude Code is the client and sends Anthropic `POST /v1/messages` requests to a
  local `ANTHROPIC_BASE_URL`.
- The proxy always requests `stream: true` from the Codex Responses endpoint because
  the current subscription backend rejects non-streaming Responses requests.
- The subscription backend also rejects the public Responses `max_output_tokens` field;
  `max_tokens` is validated at the Anthropic boundary but is not emitted upstream.
- The upstream endpoint is `https://chatgpt.com/backend-api/codex/responses`.
- Upstream authentication is loaded from `$CODEX_HOME/auth.json`, with a fallback to
  `$HOME/.codex/auth.json`, and uses the `tokens.access_token` and `tokens.account_id`
  fields. Refresh uses the current Codex OAuth endpoint and client ID when a token is
  expired or receives a 401.
- Anthropic streaming follows the documented `message_start`, content block,
  `message_delta`, and `message_stop` sequence. Tool calls stream as `tool_use` blocks
  with partial JSON deltas.
- Claude Code compatibility includes system-role history messages, adaptive/disabled
  thinking, the CLI's `xhigh` effort value, assistant `output_text` history, and
  `fc_` function-call history IDs required by the subscription endpoint.
- The local endpoint accepts the bearer value Claude Code sends through
  `ANTHROPIC_AUTH_TOKEN`; `local` is sufficient for loopback use. The proxy rejects
  missing or invalid local auth rather than accidentally exposing the subscription.
- Tool execution remains Claude Code's responsibility. The proxy translates tool
  definitions, tool-use blocks, and tool results; it never executes model-supplied
  commands.

## Deliberately excluded

- No WebSocket implementation: Claude Code's documented gateway contract is HTTP
  Messages/SSE, and the upstream Responses stream is sufficient for this boundary.
- No compatibility fallback to Chat Completions: the Codex subscription route is a
  Responses endpoint and the request contract is explicit.
- No image/file upload or provider-specific hosted tools in the first implementation.
  Text, tool, reasoning-summary, and common image input blocks are translated; unknown
  blocks produce a clear 400 response.
- No external dependency for validation or results. The boundary uses narrow local
  result types so this small proxy does not need a runtime dependency tree.

## Risks

- The Codex subscription route is not the public OpenAI API and can change without
  notice. The live smoke command is therefore a required release check, not a test
  fixture.
- Claude Code may add new Anthropic request fields or SSE events. Unknown upstream
  events are ignored, while unknown request content blocks fail explicitly.
