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
- The superseded direct Responses route live-proved a 1,792-token cache read from a
  2,814-token stable prefix. Persistent app-server threads now own context and caching,
  so Claudex no longer constructs a `prompt_cache_key`.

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
- After the SDK-owned Responses stream and item-keyed accumulator redesign,
  `bun run fmt`, `bun run check`, `bun run lint`, `bun test`, and `bun run build`
  passed. Bun reported `39 pass`, `0 fail` across seven focused unit-test files.
- An isolated temporary server on `127.0.0.1:8879` returned health `200`, six
  authenticated gateway models, `401` for an unauthenticated model request, and `400`
  with `Request body is not valid JSON` for malformed input. The server was stopped and
  its synthetic discovery fixtures were removed after the proof.
- Live GPT/Codex and native Claude message turns were not run in this pass because the
  current session could not read the saved OAuth client-ID configuration and the real
  Codex command was unavailable on `PATH`; no credential content was read or recorded.
- Later inspection of the active Claude Code records found three real subagent failures
  after 45-75 seconds of reasoning-only deltas, each ending with
  `API Error: Codex SSE stream failed` before text or tool output. Focused unit coverage
  now proves that this transport boundary replays, that visible text disables replay,
  that abandoned reasoning is excluded from later history, and that client cancellation
  aborts the active upstream stream.
- An isolated current-tree server on `127.0.0.1:8791` completed 16 simultaneous
  authenticated `anthropic-gpt-5.6-luna` streams with HTTP `200` and `message_stop` on
  every request.
- Claude Code `2.1.211` used that server with `--effort max` and the Agent tool to launch
  four parallel general-purpose subagents. All four returned their assigned token and
  the parent returned exact text `CLAUDEX_SWARM_OK`.
- After the bounded stream-replay change, `bun run fmt`, `bun run fmt:check`,
  `bun run check`, `bun run lint`, `bun test`, and `bun run build` passed. Bun reported
  `42 pass`, `0 fail` across seven focused unit-test files.
- The existing `127.0.0.1:8787` process was not restarted because two user Claude Code
  processes still had active streams. An isolated Bun signal test released a listener
  on `SIGTERM` but cut a longer in-flight response before completion, so a forced
  cutover would not be lossless. The verified current-tree server remained available on
  `127.0.0.1:8791`.

### 2026-07-18

- After adding structured runtime logging, `bun run fmt`, `bun run check`,
  `bun run lint`, `bun test`, `bun run build`, and `git diff --check` passed. Bun
  reported `44 pass`, `0 fail` across eight focused unit-test files.
- A fake-upstream request proved the stdout completion event reports attempts, duration,
  input/output/total tokens, cache read/write tokens, cache-hit status, tool-call count,
  and stop reason. The fixture reported 120 input, 5 output, 125 total, and 80 cached
  tokens without logging its request body or credentials.
- A live direct GPT request through a temporary current-tree server on
  `127.0.0.1:8792` returned exact text `CLAUDEX_RUNTIME_LOG_OK`. Its correlated JSON
  events reported one attempt, 16 input tokens, 10 output tokens, 26 total tokens, no
  cache hit, no tool calls, and a 1.37-second duration. The server was stopped after the
  proof.
- Two bounded Claude Code `-p` attempts exited after the connector-auth warning without
  contacting the temporary server. They are not counted as Claude Code client proof for
  this change.
- A retained interactive Claude Code `2.1.211` TTY then used the instrumented server on
  `127.0.0.1:8787` and returned exact text `CLAUDEX_TTY_LOG_ONE`. The main request first
  stopped for a Claude Code `Skill` tool call, then its continuation returned the marker.
  The continuation reported 21,244 input tokens, 42 output tokens, and a 19,968-token
  cache read. A second turn in the same TTY returned exact text
  `CLAUDEX_TTY_LOG_TWO` without a tool call and reported 21,278 input tokens, 23 output
  tokens, and a 20,992-token cache read.
- A fresh TTY with prompt suggestions disabled returned exact text
  `CLAUDEX_TTY_NO_SUGGEST`. It still made a separate zero-tool auxiliary request, so
  prompt suggestions do not explain that additional call. The auxiliary request was
  consistent with session-title generation, but this run did not prove its purpose.
- A final fresh TTY returned exact text `CLAUDEX_TTY_FINAL_LOG`. Its main request
  serialized to 97,916 JSON characters with two messages and 27 tools. Runtime usage
  reported 20,502 input tokens, 11 output tokens, and a 19,968-token cache read:
  97.4 percent of input was cached and 534 input tokens were uncached. The accompanying
  auxiliary request serialized to 2,242 characters and used 405 input and 74 output
  tokens with no cache hit. Neither request invoked a tool.
- The interactive clients and instrumented server exited cleanly after the proof.
  No Claudex listener remained on ports `8787`, `8791`, or `8792`.

### 2026-07-18 App-server cutover

- Final `bun run fmt`, `bun run fmt:check`, `bun run check`, `bun run lint`,
  `bun test`, `bun run build`, and `git diff --check` passed. Bun reported 40 tests,
  160 assertions, and no failures across nine focused unit-test files.
- Replaced the direct Codex Responses/OAuth transport with the native app-server from
  exact `@openai/codex@0.144.5`. The compiled build placed a matching 0.144.5 native
  executable beside `dist/claudex`; startup completed experimental JSON-RPC
  initialization and authenticated `account/read` before listening.
- Focused fake-process tests proved ordered JSON-RPC framing, initialization,
  authenticated readiness, and a server-initiated dynamic-tool request that remained
  pending until its client response.
- A real Claude Code `2.1.211` TTY request carried 27 client tools through
  `anthropic-gpt-5.6-luna`. Claudex first handled one dependent direct call, then logged
  `codex.tool.suspend` with `parallel:true` and `tool_call_count:2`. Claude Code returned
  both tool results in the next Messages POST, Claudex resumed the same turn, and the
  CLI returned exact text `CLAUDEX_PARALLEL_BRIDGE_OK`.
- The completed parallel turn reported 36,682 input tokens, 35,584 cached input tokens,
  and 24 output tokens. Logs contained only request dimensions, HMAC-shortened thread
  IDs, counts, and token usage; no prompts, tool names, arguments, results, credentials,
  or raw identifiers were recorded.
- The first restart probe correctly preserved the answer through typed history but
  exposed an optional-field mismatch in byte-level lineage. Normalizing semantic
  Anthropic blocks before HMAC hashing fixed it and gained focused restart coverage.
- A second real TTY stored marker `CLAUDEX_RESTART_CONTEXT_8824`, then Claudex and its
  app-server child were stopped and restarted. Claude Code resumed its saved session;
  Claudex logged `codex.thread.resume` for the original shortened thread rather than
  `thread.start`/history injection, and the model returned the exact marker.
- Claude Code's live request topology included a system-role message after the active
  user turn. The bridge now promotes that instruction through the existing system
  translation instead of assuming the final message is user-role. Focused coverage also
  preserves text assistant prefill.
- Every Claudex and Claude Code process started for these proofs exited. No Claudex
  listener remained on port `8787`.

### 2026-07-18 Deferred tool discovery

- Focused type checking and 18 app-server, Codex bridge, and dynamic-tool tests passed.
  The tests assert that neither the app-server child arguments nor thread configuration
  overrides `web_search`.
- A temporary current-tree server on `127.0.0.1:8792` received a streaming GPT request
  with one deferred `get_weather` tool and Anthropic
  `tool_search_tool_bm25_20251119`. Codex discovered the tool from the deferred
  `claude_tools` namespace and Claudex returned one Anthropic `tool_use` block with
  exact input `{"city":"Paris"}`.
- Runtime logs reported 16,264 input and 83 output tokens before the namespaced dynamic
  call, followed by a 16,128-token cache read. Logs contained no prompt, discovered tool
  name, arguments, credentials, or raw thread ID. The pending synthetic tool call was
  intentionally not resumed, and the temporary server was stopped afterward.
- Claude Code `2.1.211` then used the current build through a real TTY and its configured
  loopback endpoint. Its main request carried 30 client tools, completed one `Skill`
  dynamic-tool suspend/resume cycle, and returned exact text
  `CLAUDEX_DISCOVERY_TTY_OK`. The completed turn reported 40,823 input tokens, 22 output
  tokens, and a 39,680-token cache read. Claude Code did not mark its normal tools as
  deferred in this request, so the separate hosted-tool request above remains the live
  proof of Codex discovery.
- The first TTY attempt used a shell `ANTHROPIC_BASE_URL` that Claude Code's persisted
  settings overrode with port `8787`; it failed locally without contacting Claudex.
  The proof was repeated on the configured port without editing the user's settings.
  All Claude Code and Claudex processes started for these proofs were stopped.

### 2026-07-18 Claude Code discovery and web-search fallback

- Official Claude Code documentation confirms that a custom `ANTHROPIC_BASE_URL`
  disables tool search by default because most proxies do not preserve
  `tool_reference` blocks. With the normal proxy configuration, the live request
  carried 30 eager tools. With `ENABLE_TOOL_SEARCH=true`, Claude Code `2.1.211`
  instead sent 12 tools, one deferred definition, and its client `ToolSearch`.
- The first live implementation treated that client tool as Anthropic's hosted BM25
  search and correctly failed with HTTP 400. The bridge now keeps client discovery in
  Claude Code, preserves its returned `tool_reference`, and exposes only the stable
  `claude_tool` and `claude_parallel` dispatchers to the retained Codex thread.
- App-server `config/read` was proven with a temporary `CODEX_HOME` whose only setting
  was `web_search = "disabled"`. Claudex did not add a command-line or thread override.
  A real Claude Code TTY discovered `WebSearch`, displayed the native WebSearch
  permission prompt, and sent the approved hosted-search request back through the
  loopback Messages endpoint.
- The nested request initially failed because Claude Code inherited GPT
  `output_config.effort`; Claude Haiku does not accept that parameter. Focused live
  probes proved that OAuth authentication, `max_uses`, metadata, and hosted-tool choice
  were valid. Removing only GPT effort and incompatible incoming beta headers produced
  HTTP 200 through the existing Claude OAuth client.
- The final Claude Code `2.1.214` TTY used `anthropic-gpt-5.6-luna`. Its first
  domain-restricted query returned no results; its second approved WebSearch performed
  one search in eight seconds, found ten backend results, and returned `Bun v1.3.14`.
  Codex resumed the same shortened thread and completed with 26,232 input tokens,
  25,344 cached input tokens, and 103 output tokens.
- Runtime logs distinguished client ToolSearch, deferred definitions, client
  WebSearch, hosted nested search, fallback routing, stripped GPT effort, cache hits,
  and token counts without recording prompts, queries, tool names, results, raw thread
  IDs, or credentials. Every process and temporary `CODEX_HOME` created for the proof
  was removed afterward.
- Final `bun run fmt`, `bun run fmt:check`, `bun run check`, `bun run lint`,
  `bun test`, `bun run build`, and `git diff --check` passed. Bun reported 52 tests,
  199 assertions, and no failures across ten focused unit-test files. A compiled-server
  SIGINT probe exited immediately with status 0, removed its app-server child, and left
  no listener on ports `8787`, `8792`, or `8793`.

### 2026-07-18 Forked tool-result continuation

- A Claude Code daemon fork used `--fork-session --resume ... --reply-on-resume` with
  inherited history ending in a completed `Read` tool exchange and no new user text.
  Claudex incorrectly selected that historical `tool_result` as a new turn and returned
  `409 tool_result does not match an active Codex tool call`.
- Claudex now recognizes only a terminal result-only turn whose IDs exactly match every
  tool call in the immediately preceding assistant turn. It seeds the completed
  exchange into a new Codex thread and opens an explicit continuation turn. Focused
  tests retain the 409 for orphaned and non-adjacent stale results.
- The exact fork/resume topology was replayed through a real Claude Code TTY against the
  restarted development server. It seeded ten history items, continued on one shortened
  Codex thread, and completed three client-tool suspend/resume cycles without a 409.
  Two resumed segments logged 188,160-token and 190,208-token cache reads. The replay
  was then interrupted before its broader repository stress test; the user's original
  Claude Code session was untouched.
- Final `bun run fmt`, `bun run fmt:check`, `bun run check`, `bun run lint`, `bun test`,
  `bun run build`, and `git diff --check` passed. Bun reported 55 tests, 206 assertions,
  and no failures across ten focused unit-test files.

### 2026-07-18 App-server plugin and MCP isolation

- Process ancestry confirmed the user-owned Claudex app-server had accumulated 43
  direct children. Plugin MCP pairs were rooted in the installed Codex Security and
  Template MCP UI plugin directories, and their start times aligned with successive
  `thread/start` calls.
- A real app-server probe showed that `features.plugins=false` and an empty effective
  `mcp_servers` table were insufficient: each of two new threads still started a plugin
  MCP process. Explicitly overriding all 16 effective plugin entries with
  `enabled=false`, while disabling app/plugin features, reduced the child count after
  two threads to zero.
- Claudex now refreshes effective config before new or resumed model turns and applies
  the isolation object to both `thread/start` and `thread/resume`. Focused fake-process
  tests assert launch flags, per-entry plugin/MCP overrides, and persisted-thread resume
  overrides. Runtime logs report only disabled entry counts, never names or config.
- A current-tree authenticated app-server started and closed two real threads with all
  16 effective plugins disabled and retained zero child processes. A synthetic resume
  proof was not run because app-server does not persist a thread until a model turn
  creates its rollout; the generated 0.144.5 protocol schema and focused request test
  cover the resume parameter shape without spending a model turn.
- Final `bun run fmt`, `bun run fmt:check`, `bun run check`, `bun run lint`, `bun test`,
  `bun run build`, and `git diff --check` passed. Bun reported 55 tests, 210 assertions,
  and no failures across ten focused unit-test files.

### 2026-07-18 App-server subscription lifecycle

- The desktop app-server had four plugin MCP pairs with different start times, but that
  process snapshot alone could not distinguish active desktop tasks from leaked ones.
  The generated protocol and official app-server README identify the intended client
  lifecycle: start/resume auto-subscribes, unsubscribe detaches events, and an
  unsubscribed inactive thread is unloaded after a 30-minute warm period.
- A real pinned app-server probe confirmed `thread/unsubscribe` returns
  `status: unsubscribed`; it does not kill plugin MCPs immediately and the thread remains
  in `thread/loaded/list` during the warm period. Claudex previously never unsubscribed,
  so its threads could not enter the idle-unload path at all.
- Claudex now unsubscribes after terminal turn completion and failed turn starts, waits
  for that request before rejoining a later turn with `thread/resume`, and remains
  subscribed while a dynamic tool call is suspended. Focused coverage proves a
  completed thread is unsubscribed and then resumed rather than replaced.
- A real Claude Code TTY request returned exact text `CLAUDEX_UNSUBSCRIBE_OK`. Claude
  Code made its normal auxiliary and main GPT requests; both completed turns logged
  `codex.thread.unsubscribe`. The Claudex app-server had zero child processes after
  both completions, and every temporary Claude Code and Claudex process was stopped.
- Final `bun run fmt`, `bun run fmt:check`, `bun run check`, `bun run lint`, `bun test`,
  `bun run build`, and `git diff --check` passed. Bun reported 56 tests, 213 assertions,
  and no failures across ten focused unit-test files.

### 2026-07-18 App-server reasoning and usage translation

- The app-server cutover retained the request's reasoning effort but dropped its
  `summary: "concise"` setting at `turn/start`, so app-server had no readable reasoning
  summaries to emit. Claudex now requests that summary and translates only
  `item/reasoning/summaryTextDelta`, never raw reasoning text, into Anthropic thinking
  blocks with a deliberately non-replayable Claudex signature.
- A current-tree live SSE request on `127.0.0.1:8792` returned one `thinking` block,
  one readable `thinking_delta`, its terminal `signature_delta`, and text deltas. A
  separate real Claude Code `2.1.211` TTY selected `gpt-5.6-luna` directly, displayed
  its timed reasoning status, and returned exact text `CLAUDEX_REASONING_SUMMARY_OK`.
- App-server reports input usage inclusive of cache reads, while Anthropic's counters
  are mutually exclusive. Claudex now emits `input_tokens` as total input minus cached
  input, forwards `cachedInputTokens` as `cache_read_input_tokens`, and reports zero
  cache creation because app-server provides no separate write count.
- In a retained real Claude Code TTY, `/usage` first showed the actual uncached totals.
  Later turns produced two 33,536-token app-server cache reads. `/usage` then showed
  `gpt-5.6-luna` with 80.9K uncached input, 172 output, and 67.1K cache read, exactly
  reconciling with the terminal SSE usage events. Its dollar total remained marked
  inaccurate because Claude Code has no authoritative Codex subscription pricing.
- Model discovery now advertises canonical `gpt-*` IDs, and tool-result continuation
  segments retain the canonical model selected for the Codex turn.
- Both temporary Claude Code TTYs and the temporary Claudex server were stopped. The
  user-owned server on port `8787` and its existing Claude Code session were not
  modified.

### 2026-07-18 Canonical 1M model identity

- Removed all `anthropic-gpt-*` resolution aliases. The catalog, Models API, responses,
  tests, and current documentation now use only canonical `gpt-*` identities.
- The compact and long-context picker entries now apply distinct app-server context
  configuration. Compact variants use a 200,000-token context and compaction limit;
  `-1m[1m]` variants use a 1,050,000-token context with a 1,000,000-token automatic
  compaction limit. Both still send the real unsuffixed `gpt-5.6-*` model upstream.
- Claudex now preserves the selected gateway identity in `message_start` and every
  tool-result continuation instead of returning the unsuffixed upstream model. This
  lets Claude Code associate terminal input and cache usage with the selected 1M model.
- The Models API now returns Anthropic's current `max_input_tokens`, `max_tokens`,
  capabilities, and pagination fields. GPT-5.6 entries advertise their documented
  128,000-token maximum output and either 200,000 or 1,050,000 input tokens.
- A current-tree server on `127.0.0.1:8792` returned all six canonical model records
  with those limits. A real Claude Code `2.1.211` TTY selected
  `gpt-5.6-luna-1m[1m]`, returned exact text `CLAUDEX_1M_IDENTITY_OK`, and persisted
  33,278 input tokens under that exact response model. Its context display changed from
  the reported broken `0/1000k` state to `33.3k/1m tokens (3%)`.
- Claude Code's expanded `/context` visualization made multiple non-streaming
  `max_tokens: 1` model calls to estimate category sizes because Claudex did not expose
  a token-count endpoint. The token-count work below closes that gap without adding a
  local tokenizer dependency.
- Updated both local Claude Code account settings from their removed `anthropic-gpt-*`
  defaults to canonical 1M IDs. The temporary TTY and server were stopped; the existing
  user-owned server and Claude session on port `8787` were not restarted.

### 2026-07-18 Remote token counting (superseded)

- Anthropic Sonnet and later tier-mapped Haiku/Sonnet/Opus counters were live-proven,
  but drifted from Codex usage and consumed a provider request. The local exact-BPE path
  below replaced both approaches without changing canonical GPT identity.

### 2026-07-18 Claudex-owned cost accounting

- Moved Luna, Terra, and Sol input, cached-input, output, and long-context rates into
  structured model-catalog fields. Picker descriptions no longer carry machine-readable
  prices disguised as prose.
- The installed app-server protocol does not expose the newer completed-response usage
  notification. Its authoritative `thread/tokenUsage/updated.tokenUsage.total` field is
  cumulative for the Codex thread, so Claudex records the baseline at turn start and
  prices the terminal delta. A focused tool-loop test proves that two completion
  updates are counted together rather than silently using only `tokenUsage.last`.
- Persisted threads normally receive their cumulative baseline during resume. If that
  replay arrives after the first new completion, Claudex derives the prior baseline as
  `total - last`; a focused restart test prevents charging the thread's whole lifetime.
- Standard rates apply through 272,000 input tokens. Above that threshold, uncached and
  cached input use the 2x multiplier and output uses 1.5x. Cache writes remain zero
  because app-server does not expose a distinct cache-write counter.
- Runtime `codex.turn.complete` entries now contain per-turn `estimated_cost_usd`,
  `session_estimated_cost_usd`, canonical model identity, and long-context status.
  `GET /v1/claudex/usage` exposes the same process-session aggregate behind the existing
  local bearer or API-key check, suitable for a custom Claude Code status line.
- These numbers are API-equivalent estimates from model-card rates, not subscription
  invoice data. They deliberately do not alter Anthropic usage counters or the canonical
  GPT response model.
- A compiled current-tree server on isolated port `8794` returned HTTP 401 without
  authentication and an empty snapshot with the temporary bearer. A real Claude Code
  `2.1.214` safe-mode TTY selected `gpt-5.6-luna` and returned exact text
  `CLAUDEX_COST_USAGE_OK`. Claude Code also made its ordinary session-title request.
  The two `codex.turn.complete` events reported `$0.011015` and `$0.033525`; the
  authenticated endpoint reconciled them to 44,018 input tokens, 87 output tokens, two
  turns, and `estimated_cost_usd: 0.04454`.
- The temporary TTY, server, and its app-server child were stopped. Port `8794` was
  closed; unrelated Codex desktop app-server processes were left untouched.

### 2026-07-18 Tokenizer and logger iterations (superseded)

- Isolated comparisons rejected larger tokenizer ports and briefly selected `tokenx`;
  exact `gpt-tokenizer` BPE below superseded that heuristic. The first pretty logger
  used two LogTape packages and required a spacing patch; equivalent native formatting
  later removed both dependencies while preserving its reviewed output contract.

### 2026-07-18 Context usage and exact BPE counting

- The active Claude Code `2.1.214` session exposed the context failure directly. Its
  terminal assistant response reported 99,193 uncached plus 1,768,960 cache-read tokens.
  Those values were the cumulative sum across every Codex completion in one long tool
  loop, not the latest context window. The previous and final cumulative snapshots
  differed by 173,518 input tokens, proving the displayed 1.868M total was not current
  context occupancy.
- `docs/FINDINGS.md` independently confirmed that the authenticated usage endpoint's
  process totals and estimated cost were useful. Claudex now keeps that cumulative
  turn delta for billable usage while mapping app-server `tokenUsage.last` to each
  Anthropic response. A focused two-completion test proves response usage reports only
  the latest 1,100 total input as 200 uncached plus 900 cached, with 30 output tokens.
  The usage accumulator and cost logs retain all 2,100 total input as 1,100 uncached
  plus 1,000 cached, with 50 output tokens.
- Regenerating the installed app-server's experimental TypeScript protocol found no
  preflight token-count request. With explicit user approval, exact dependency
  `gpt-tokenizer@3.4.0` replaced `tokenx@1.3.0`; Claudex imports only
  `gpt-tokenizer/encoding/o200k_base`. The deterministic serialized content now receives
  exact BPE counting, while the HTTP header and runtime field continue to call the
  overall result rough because Codex's private framing remains unavailable.
- A real isolated Claude Code safe-mode TTY selected `gpt-5.6-luna`, used its `Read`
  tool, and returned exact text `CLAUDEX_USAGE_SPLIT_OK`. Runtime logs priced the whole
  tool-loop turn at 47,416 input tokens, but Claude Code recorded the latest completion
  as 691 uncached plus 23,296 cached tokens, or 23,987 current-context tokens.
- `/context` in that same TTY issued its normal concurrent category counts through the
  local `o200k_base` endpoint and rendered `24k/200k tokens (12%)`, consistent with the
  authoritative latest-completion usage instead of the previous impossible 1.7M/1M.
  The isolated TTY, port `8794` server, and its app-server child were stopped. The
  user's pre-existing server on port `8787` was left running and requires a deliberate
  restart to load this fix.
- Frozen install, formatting, typecheck, lint, 71 focused tests with 263 assertions,
  compiled build, and `git diff --check` passed. The direct `o200k_base` import increased
  the compiled binary by 2,990,080 bytes, from 95,148,160 to 98,138,240 bytes.

### 2026-07-19 App-server request and logging simplification

- Replaced the obsolete full Responses request translation with the four fields consumed
  by app-server. Typed history items and explicit capability errors remain; custom-tool
  validation moved to the dynamic-tool owner.
- Replaced the two LogTape packages and formatter patch with a 100-line native formatter.
  Static probes reproduced the prior monochrome and ANSI bytes apart from timestamps,
  while JSON retained its `event`, `timestamp`, and field schema.
- A compiled isolated server on port `8795` served Claude Code `2.1.215`. A real
  `gpt-5.6-luna` turn returned exact text `CLAUDEX_REDUCTION_OK`; its main turn reported
  12,133 input and 10 output tokens. A second compiled startup rendered the reviewed
  pretty header and indented field tree, and `/health` returned `{"status":"ok"}`.
- Both temporary server/app-server process trees stopped and port `8795` closed. Frozen
  install, scoped formatting, typecheck, lint, 68 focused tests with 255 assertions,
  compiled build, and `git diff --check` passed. The bundle fell from 159 to 143 modules.

### 2026-07-19 Stderr diagnostics and subagent ownership

- The hidden Codex router event was an error rejecting a full-history agent fork with
  explicit `agent_type`, `model`, or `reasoning_effort`. Claudex now preserves parsed
  stderr severity, target, and actionable text while redacting private values. Unknown
  stderr formats remain content-free.
- A compiled isolated server on port `8796` launched app-server with both `multi_agent`
  and `multi_agent_v2` disabled; Codex feature introspection reported both as `false`.
- Claude Code `2.1.215` emitted one client `Agent` call and a `task_started` event,
  submitted the child as a distinct gateway request, returned exact text
  `CLAUDE_CLIENT_SUBAGENT_COMPILED_OK`, then resumed the parent and returned exact text
  `CLAUDE_CLIENT_HARNESS_COMPILED_OK`. The runtime trace contained the parent
  `codex.tool.suspend` and `codex.tool.resume`, with no Codex-owned agent call.
- The temporary Claude task and compiled server were removed, and port `8796` closed.
  Formatting, typecheck, lint, 72 tests with 259 assertions, compiled build, and
  `git diff --check` passed.

### 2026-07-19 Native stderr and dual agent isolation

- The repeated hidden event at `10:17:43.813702591Z` was the same full-history fork
  `ERROR` from `codex_core::tools::router`. The first parser rejected its stderr
  representation, discarded the text, and downgraded the fallback to a warning.
- App-server now starts with its native `LOG_FORMAT=json`. Structured `ERROR`, `WARN`,
  and informational events retain their severity, target, and sanitized `error` or
  `message` field. A malformed or non-JSON line retains its sanitized source text and
  is emitted as an error instead of a content-free warning.
- Process flags alone did not prevent the live app-server PID from recording another
  router fork error after restart. Both multi-agent features are now disabled in every
  `thread/start` and `thread/resume` configuration as well as at child startup.
- A compiled isolated server on port `8796` exposed `LOG_FORMAT=json` in the child
  environment. Claude Code `2.1.215` completed one client Agent task with exact child
  text `CLAUDE_CLIENT_AGENT_JSON_OK` and parent text `CLAUDEX_PARENT_JSON_OK`. The child
  arrived as a separate gateway request and the parent suspended and resumed. The
  isolated Codex process recorded no error or router event during the proof.
- The temporary Claude task and compiled server were removed. A separate Bun server
  opened port `8796` afterward and was left untouched. Formatting, typecheck, lint,
  73 tests with 261 assertions, compiled build, and `git diff --check` passed.

### 2026-07-19 Terminal Codex error isolation

- The app-server sidecar recorded the failed turn at `10:52:33.522075057Z` as:
  `Codex ran out of room in the model's context window. Start a new thread or clear
earlier history before retrying.` Claudex discarded that protocol field, emitted
  `Codex turn failed`, and rejected a completion promise that streaming callers never
  observed. Bun treated the rejection as fatal and stopped the gateway.
- Retryable app-server errors now leave the stream open. Terminal errors and failed
  completion notifications emit their sanitized upstream reason, log one
  `codex.turn.error` at error severity, and reject only the request completion. A
  focused test reproduced the fatal stack before the fix and passes without an
  unhandled rejection afterward.
- A compiled isolated server on port `18797` returned a real terminal Codex error,
  remained healthy under the same PID, and then served Claude Code `2.1.215` in bare
  mode. The recovery turn returned exact text `CLAUDEX_ERROR_RECOVERY_OK` and completed
  with 11,344 input and 11 output tokens.
- The temporary Claude probes and compiled server/app-server process group were
  stopped, and port `18797` closed. Frozen install, formatting, typecheck, lint, 75
  tests with 266 assertions, compiled build, and `git diff --check` passed.

### 2026-07-19 Premature completion diagnostic

- A focused regression now covers Codex completion while a client tool request is
  pending. Claudex expires the request, emits `codex.turn.premature` with the pending
  tool count at error severity, and accepts a matching late Claude tool result through
  historical recovery without emitting `codex.tool.reject`.
- Formatter, typecheck, lint, 78 tests with 301 assertions, compiled build, and
  `git diff --check` passed.
- An isolated server on port `8797` passed `/health`, but Claude Code retried an
  `unknown` API failure before issuing a tool call, so this run provides no live
  tool-ordering proof. The temporary server and Claude process were stopped; the
  existing `8787` server was not touched.

### 2026-07-19 Recovered tool-result history

- Claude Code's persisted transcript recorded `ConnectionRefused` before the gateway
  restart and no later retry response, consistent with the interactive client appearing
  stuck. Structural inspection found no prompt or tool-output contents in the gateway
  diagnostic.
- The historical-result matcher required both a result-only user message and equal
  result/tool-call counts. Recovery only needs every supplied result to belong to the
  immediately preceding assistant turn; orphaned and non-adjacent results remain
  rejected.
- An isolated current-tree server on port `18798` accepted the previously rejected
  shape: two prior tool calls followed by one matching result and client text. It
  injected five history items and completed with HTTP `200`.
- Claude Code `2.1.215` then used the same isolated server in bare mode and returned
  exact text `CLAUDEX_TOOL_RECOVERY_OK`. The server process group was stopped and port
  `18798` closed. Formatting, typecheck, lint, 75 tests with 266 assertions, compiled
  build, and `git diff --check` passed.

### 2026-07-19 Commentary and reasoning visibility

- The pinned app-server protocol places `commentary` and `final_answer` phases on agent
  message lifecycle items, not their text deltas. Before the fix, a direct isolated
  turn merged both phases into one Anthropic text block.
- Claudex now ends the active text block when each agent message item completes. An
  isolated Claude Code `2.1.215` TTY painted `COMMENTARY_TTY_OK` while the turn was
  active, then painted `FINAL_TTY_OK` as the final answer. Its machine-readable stream
  likewise separated both assistant events and retained only the final text as result.
- Direct `gpt-5.6-terra` probes at `xhigh` effort emitted a completed reasoning item
  with an empty summary under both `concise` and `detailed` summary requests. There was
  no reasoning summary text for Claudex to forward, so the adapter does not fabricate
  one from commentary or elapsed time.
- The temporary Claude Code session and server process group were stopped, and port
  `18799` closed. Formatting, typecheck, lint, 75 tests with 267 assertions, compiled
  build, and `git diff --check` passed.

### 2026-07-19 Claude client tool lifecycle

- The failed workflow records contained no Glob or Grep tool-use event, so their
  unavailable-tool symptoms occurred before a request reached Claudex. A controlled
  Claude Code `2.1.215` Agent run against an isolated current-tree server declared
  `Agent`, `Glob`, `Grep`, and `Read`.
- The Claude-owned subagent issued Glob and Grep before either result, received both
  results, then completed Read. Claudex logged one parallel suspend and resume under the
  same shortened thread and turn identifiers with `tool_call_count: 2`; the parent
  returned exact text `CLAUDEX_GLOB_GREP_AGENT_OK`.
- No tool rejection or request error occurred in the live run. The isolated server and
  trace proxy were stopped, ports `18790` and `18791` closed, and the user's existing
  server on `127.0.0.1:8787` was not restarted or interrupted.
- Focused tests cover exact Glob/Grep direct and parallel dispatch, both ToolSearch
  gates, redacted rejection reasons, generic external JSON-RPC errors, an early
  tool-call race, premature completion, unmatched continuation, and timeout severity.
- Formatting, typecheck, lint, 78 tests with 298 assertions, compiled build, and
  `git diff --check` passed.
