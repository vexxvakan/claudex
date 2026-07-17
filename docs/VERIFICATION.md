# Verification

## Required checks

- `bun run fmt`
- `bun run check`
- `bun run lint`
- `bun test`
- `bun run build`

## Live proof

The live proof must run the proxy and Claude Code in a TTY with:

- `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`
- `ANTHROPIC_AUTH_TOKEN=local`
- `ANTHROPIC_MODEL=anthropic-gpt-5.6-luna` for the GPT route, or `haiku` for the native
  Claude pass-through route
- each supported Claude effort level (`low`, `medium`, `high`, `xhigh`, `max`)

The proof should exercise a normal answer and a tool call. Claims about plans,
interviews, goals, or subagents require an actual Claude Code session transcript; the
proxy can only guarantee that the tool protocol reaches the model and back.

## Evidence ledger

Live results are appended here with the date, exact command shape (without secrets),
HTTP status, and observed Claude Code outcome. Credentials and user content are never
recorded.

### 2026-07-15

- `bun run fmt:check`, `bun run check`, `bun run lint`, `bun test`, and `bun run build`
  passed. Bun reported `12 pass`, `0 fail` across three unit-test files.
- `bun run dev` on `127.0.0.1:8787` returned health `200`, authenticated models `200`,
  and missing-auth models `401`.
- Authenticated `POST /v1/messages` with `stream:false` returned `CLAUDEX_HTTP_OK` from
  `gpt-5.6-luna` using the local Codex auth file.
- Authenticated `POST /v1/messages` with `stream:true` emitted Anthropic
  `message_start`, text deltas, `message_delta`, and `message_stop` events.
- A real `get_weather` tool request returned an Anthropic `tool_use` block with parsed
  `{"city":"Paris"}` and `stop_reason: "tool_use"`.
- Claude Code in a TTY with `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`,
  `ANTHROPIC_AUTH_TOKEN=local`, and `ANTHROPIC_MODEL=anthropic-gpt-5.6-luna` returned exact
  status tokens at effort levels `low`, `medium`, `high`, `xhigh`, and `max`.
- The same TTY executed Bash and returned `CLAUDEX_BASH_TOOL_OK`, entered plan mode and
  invoked Explore/Plan subagents, rendered an interview question and accepted choice 2,
  created the open TodoWrite goal `Verify Claudex proxy capabilities`, and launched
  custom `claude_reviewer` and `gpt_reviewer` agents in parallel. The agents returned
  `CLAUDEX_CLAUDE_SUBAGENT_OK` and `CLAUDEX_GPT_SUBAGENT_OK`.

The live checks also caught and fixed three compatibility issues rather than masking
them: the private route rejects `max_output_tokens`, Claude Code sends system-role
history plus adaptive thinking, and assistant history must use Responses
`output_text` items with completed message metadata. Function-call IDs begin with
`fc` for compatibility with the private route.

### 2026-07-16

- After the full SDK-owned translation change, `bun run fmt`, `bun run check`,
  `bun run lint`, `bun test`, and `bun run build` passed. Bun reported `26 pass`,
  `0 fail` across six focused unit-test files.
- The existing Claudex server on `127.0.0.1:8787` remained running throughout the
  change. The new code was verified on a separate temporary server at
  `127.0.0.1:8791`, which was stopped after proof; health returned `200` on the
  original server and the temporary port was closed.
- The temporary server returned HTTP `400` with
  `temperature: sampling temperature is unsupported by Codex` and Anthropic
  `invalid_request_error`, proving path-aware capability rejection occurs before an
  upstream request.
- Authenticated non-streaming live requests returned `CLAUDEX_FULL_MAPPING_OK`,
  structured JSON `{"status":"CLAUDEX_STRUCTURED_OK"}`, and
  `CLAUDEX_FILE_OK` from a plain-text Anthropic document input. Responses carried the
  complete pinned Anthropic `Message` and `Usage` fields.
- A real Claude Code TTY using the temporary server and
  `anthropic-gpt-5.6-luna` returned `CLAUDEX_SDK_TRANSLATION_OK`.
- A live current-web-search request returned ordered Anthropic blocks
  `thinking`, `server_tool_use`, `web_search_tool_result`, and `text`; the text block
  contained one translated web citation. The first live pass exposed duplicate
  citations and incorrect non-streaming block order; both were fixed and the live
  request was repeated successfully.
- A live server-tool-search request with a deferred strict function returned
  `thinking`, `server_tool_use`, `tool_search_tool_result`, and `tool_use`, selected
  `get_weather` with `{"city":"Paris"}`, and preserved the tool reference.
- A second real Codex turn replayed the first turn's versioned opaque Anthropic
  thinking signature and returned `CLAUDEX_REASONING_REPLAY_OK`, proving stateless
  OpenAI reasoning lineage survives Anthropic message history.
- `openai@6.47.0` and `@anthropic-ai/sdk@0.111.0` sent typed provider requests through
  their SDK clients. The OpenAI SDK request needed one private-endpoint compatibility
  omission: the Codex Responses service rejects the public `metadata` field.
- Authenticated `GET /v1/models` returned six local GPT-5.6 gateway aliases with
  picker labels, pricing descriptions, and 1,050,000-token context metadata:
  compact 200K and `[1m]` 1.05M variants for Sol, Terra, and Luna.
  The same route returned `401` without the local endpoint token.
- Claude Code `2.1.211` in a TTY `/model` picker displayed the native Claude rows and
  the gateway rows with clean model names (`GPT 5.6 Sol` and `GPT 5.6 Sol [1M]`, with
  matching Terra/Luna rows); gateway entries are labeled `From gateway` by Claude
  Code. Claude Code currently ignores the richer `description` field for discovered
  gateway rows, although `/v1/models` still exposes the pricing and context metadata.
- Selecting the discovered Sol 1M row in the real Claude Code TTY emitted `Set model to
GPT 5.6 Sol [1M]`, proving the picker kept the long-context selection instead of
  collapsing it to the compact row.
- Authenticated non-streaming Anthropic messages through
  `anthropic-gpt-5.6-sol-1m[1m]`, `anthropic-gpt-5.6-terra-1m[1m]`, and
  `anthropic-gpt-5.6-luna-1m[1m]` returned `MODEL_1M_OK` with upstream model ids
  `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`. The real Claude Code TTY
  request through the persisted Luna slot returned `CONFIG_LUNA_OK`.
- The old running server reproduced the reported failure: a first turn returned
  `200`, while a second turn returned `502` because assistant history was sent as
  Responses `input_text`. After the translation fix, Claude Code `2.1.211` in a
  TTY was run with a temporary `--settings` override pointing at the corrected
  server on `127.0.0.1:8790`, selected `anthropic-gpt-5.6-luna-1m[1m]`, and
  completed two sequential turns with upstream `200` responses and no retry.
- A delayed fake Responses stream held the connection quiet for 11 seconds and
  still returned `200` with a complete Anthropic stream on the corrected server,
  proving the Bun default 10-second idle timeout is disabled for requests.
- A real Claude Code `2.1.211` TTY on `127.0.0.1:8788`, using
  `anthropic-gpt-5.6-luna-1m[1m]` at medium effort, displayed `Thinking for 2s`,
  `Thought for 4s`, and continued token/status updates before completing. The local
  stream contained an Anthropic `thinking_delta` block before `text_delta` blocks.
- The OpenAI API model cards report a 1,050,000-token context window for all three
  models. Prompts over 272,000 input tokens use 2x input and 1.5x output long-context
  pricing for the full request. The installed Codex CLI snapshot still reports
  `max_context_window: 372000`; that client metadata is stale relative to the API
  cards. Claude Code's picker strips a bare `[1m]` suffix from discovered gateway IDs,
  so the gateway uses a private `-1m[1m]` ID shape; Claude Code preserves the
  discriminator and Claudex maps both forms to the upstream model.
- A real Claude Code TTY using `anthropic-gpt-5.6-luna` returned exact tokens at
  `low`, `medium`, `high`, `xhigh`, and `max` effort. A native `haiku` TTY returned
  `NATIVE_CLAUDE_OK` through the Anthropic SDK after alias normalization and transport
  header cleanup. Both Claude and GPT routes remain available.
- The current build emitted a deterministic `claudex:<sha256>` `prompt_cache_key` for
  the resolved model, translated instructions, and translated tools. Two real GPT
  route requests with a 2,814-token stable prefix returned HTTP `200`; the first
  reported `cache_read_input_tokens: 0`, and the second reported
  `cache_read_input_tokens: 1,792` with a different user turn. This proves the private
  Codex route accepted and reused the active prompt cache. Small prompts returned zero
  cached tokens, so the live proof used a prefix above the cacheable threshold.

### 2026-07-17

- A native `haiku` request reproduced HTTP `502`; a direct redacted SDK probe identified
  the upstream cause as HTTP `401` from an expired Claude OAuth access token. After
  adding refresh and restarting the dev server, the same native route returned HTTP
  `200`, model `claude-haiku-4-5-20251001`, and exact text `NATIVE_REFRESH_OK`.
  The persisted access- and refresh-token expiries were both in the future, and no
  credential values were recorded.
- A real `autoclaude -p` turn invoked the Agent tool with a native Claude subagent and
  returned exact text `CLAUDE_SUBAGENT_REFRESH_OK`, proving the repaired credential
  lifecycle works through Claude Code's subagent orchestration rather than only a
  direct Messages request.
- Startup discovered both OAuth client IDs from the installed Claude Code `2.1.211`
  executable and Codex `0.144.4` launcher/native package in 2.16 seconds, then wrote
  an IDs-only `$HOME/.claudex/config.json` with mode `0600`. No identifier value was
  recorded in this verification log.
- The restarted server returned exact text `CONFIG_DISCOVERY_NATIVE_OK` through native
  `haiku` and `CONFIG_DISCOVERY_CODEX_OK` through `anthropic-gpt-5.6-sol`. A real
  `autoclaude -p` request through the restarted server returned exact text
  `CLAUDEX_DISCOVERY_CLI_OK`.
