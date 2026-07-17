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
- Native Claude pass-through authentication is loaded from the configured Claude
  credential file. Expired Claude OAuth access tokens are refreshed with the stored
  refresh token before a request or once after an upstream 401, and rotated credentials
  are persisted atomically.
- Server startup discovers the public OAuth client IDs from the `claude` and `codex`
  commands resolved on `PATH` and stores only those IDs in
  `$HOME/.claudex/config.json`. A failed rediscovery uses the last valid saved value;
  first startup fails when either ID cannot be discovered. No OAuth client ID is
  compiled into Claudex.
- Anthropic streaming follows the documented `message_start`, content block,
  `message_delta`, and `message_stop` sequence using the pinned Anthropic SDK event
  types. Tool calls stream as `tool_use` blocks with partial JSON deltas. Refusals,
  incomplete responses, failures, hosted-tool blocks, citations, and complete usage
  objects are translated rather than silently discarded.
- OpenAI reasoning summary and reasoning-text deltas stream as Anthropic `thinking`
  blocks before text or tool blocks. If the upstream model elects not to expose a
  reasoning summary, no synthetic thinking block is emitted. The complete OpenAI
  reasoning item is encoded in a versioned opaque Anthropic signature and reconstructed
  when Claude Code sends the thinking block back in later history.
- The Bun request idle timeout is disabled per request so a quiet upstream reasoning
  stream can remain open beyond Bun's ten-second default.
- Claude Code compatibility includes system-role history messages, adaptive/disabled
  thinking, the CLI's `xhigh` effort value, assistant `output_text` history, and
  `fc_` function-call history IDs required by the subscription endpoint.
- The local endpoint accepts the bearer value Claude Code sends through
  `ANTHROPIC_AUTH_TOKEN`; `local` is sufficient for loopback use. The proxy rejects
  missing or invalid local auth rather than accidentally exposing the subscription.
- Tool execution remains Claude Code's responsibility. The proxy translates tool
  definitions, tool-use blocks, and tool results; it never executes model-supplied
  commands.
- The pinned `@anthropic-ai/sdk` and `openai` declarations own provider request,
  response, content-block, tool, and stream-event shapes. Claudex keeps only internal
  accumulator state and shallow runtime checks at JSON/SSE trust boundaries.
- Proven request mappings include text, images, PDF/plain-text files, structured JSON
  output, mid-conversation system instructions, generic and deferred function tools,
  current web search, server tool search, tool-choice controls, and parallel-tool
  controls. Requests also set a deterministic `prompt_cache_key` for the resolved
  model, translated instructions, and translated tool definitions so Codex can
  reuse the stable prompt prefix across conversation turns.
- Unsupported or observably lossy Anthropic semantics return HTTP 400 with an
  Anthropic `invalid_request_error` whose message starts with the SDK-shaped field
  path. Sampling controls, custom stop sequences, provider cache controls, inference
  geography, unsupported hosted tools, and untranslatable content variants are never
  silently dropped. Claude Code's `metadata.user_id` and system cache breakpoints are
  accepted at the Anthropic boundary and omitted because this Codex route does not
  support their Anthropic representations; Codex caching is requested separately
  with the deterministic request key.

## Backend limits

- No WebSocket implementation: Claude Code's documented gateway contract is HTTP
  Messages/SSE, and the upstream Responses stream is sufficient for this boundary.
- No compatibility fallback to Chat Completions: the Codex subscription route is a
  Responses endpoint and the request contract is explicit.
- No external dependency for validation or results. The boundary uses narrow local
  result types so this small proxy does not need a runtime dependency tree.
- Anthropic `max_tokens` is required and validated, but cannot be enforced upstream:
  the live Codex backend rejects the public Responses `max_output_tokens` field.
- The backend accepts current web search and server tool search, but rejects code
  interpreter, shell/local shell, apply patch, explicit prompt cache controls,
  metadata, sampling controls, and several public Responses request fields. The
  adapter omits Claude Code's `metadata.user_id` and Anthropic cache annotations,
  while sending Codex's `prompt_cache_key`.
- Anthropic document citation configuration, search-result input, tool references in
  generic function output, and provider-specific execution-result blocks have no
  observably equivalent Codex contract and therefore fail explicitly. Anthropic
  `tool_result.is_error` is accepted and omitted because Codex function outputs have
  no typed error flag; the returned tool content remains available to the model.

## Risks

- The Codex subscription route is not the public OpenAI API and can change without
  notice. The live smoke command is therefore a required release check, not a test
  fixture.
- Claude Code and both SDKs may add protocol variants. Unknown request blocks/tools
  fail explicitly at their path; unknown upstream success events are ignored only when
  they carry no output item, while unknown output items terminate as upstream mapping
  errors.
- Opaque reasoning signatures are Claudex-specific. Their version prefix and payload
  validation are part of the adapter contract and must remain backward-compatible
  when the encoding evolves.
