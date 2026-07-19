# Architecture

## Process boundary

- Claude Code remains the agent, UI, permission surface, and executor for every
  client-defined tool.
- Native Claude models pass through the Anthropic SDK unchanged.
- GPT models use one supervised `codex app-server --stdio` child per Claudex process.
  The exact `@openai/codex@0.144.5` dependency supplies the native executable; no
  installed `codex` command or direct Codex credential parser is used.
- Development resolves the platform package under `node_modules`. `bun run build`
  atomically copies the same native executable beside the compiled Claudex binary.
- Claudex completes JSON-RPC `initialize` with experimental APIs and `account/read`
  before opening its HTTP listener. An unexpected child exit stops Claudex.
- App-server owns Codex authentication, token refresh, rollouts, and context. It uses
  the existing `CODEX_HOME`; Claudex never reads or logs Codex credentials.
- Token-count requests use `gpt-tokenizer`'s `o200k_base` encoding over a deterministic
  serialization of messages, system instructions, thinking configuration, tool choice,
  and tools. BPE counting is exact for that serialization, but the result remains a
  preflight estimate because it cannot reproduce Codex's private request framing. It is
  never used for billing or completed-turn accounting. The path makes no Anthropic
  request and never creates or resumes an app-server thread.

## Thread context

- Anthropic Messages SSE streams one response. Tool results arrive in a later HTTP
  POST, so Claudex keeps the matching app-server dynamic-tool RPC pending between
  requests.
- A private registry under `~/.claudex` maps normalized transcript lineage to Codex
  thread IDs. Transcript and scope values are HMAC hashes; prompts, tool arguments,
  results, metadata values, and credentials are never persisted.
- Registry files use mode `0600`, their directory uses `0700`, and writes are atomic.
  Malformed state is quarantined. Records expire after 30 idle days and are capped at
  256 roots.
- A pending tool-use ID is authoritative. Otherwise continuation requires an exact
  normalized transcript prefix and matching model, instruction, and tool scope.
  Ordinary Claude subagents therefore receive independent roots instead of inferred
  parent forks.
- New roots inject typed prior Responses items with `thread/inject_items` and start
  only the current user turn. Persisted roots use `thread/resume`, retaining native
  Codex context across Claudex restarts.
- Claude Code `--fork-session --reply-on-resume` may submit inherited history ending
  in a completed assistant `tool_use` and user `tool_result` exchange without adding
  another user prompt. When the terminal result-only turn exactly matches every tool
  call in the immediately preceding assistant turn, Claudex seeds the complete exchange
  and starts a synthetic continuation turn. Non-adjacent, partial, or unpaired results
  retain the normal 409 response.
- One turn may be active per root. Different roots and Claude subagents may run
  concurrently through the shared child.
- `thread/start` and `thread/resume` auto-subscribe the app-server connection. Claudex
  keeps that subscription while a turn is running or suspended on Claude Code tools,
  then sends `thread/unsubscribe` after every terminal completion or failed turn start.
  App-server keeps unsubscribed threads warm for its idle window and unloads them later;
  the next Claude request uses `thread/resume` to rejoin the same persisted context.
  `thread/unsubscribe` is therefore lifecycle release, not conversation deletion.

## Tool bridge

- Claude tools are registered as app-server dynamic tools. Codex shell, patch,
  environment, `multi_agent`, and `multi_agent_v2` are disabled at child startup and
  again in every thread configuration; only Claude Code owns subagent lifecycle through
  its client-defined Agent tool.
  App-server inherits web-search policy from the effective user and project
  `CODEX_HOME` configuration; Claudex does not override it.
- Before each new or resumed model turn, Claudex refreshes effective Codex config.
  App connectors and local/remote plugins are disabled as features, and every effective
  `plugins` and `mcp_servers` entry is overridden with `enabled: false` in both
  `thread/start` and `thread/resume`. Launch-time feature flags alone are insufficient:
  Codex can still materialize plugin MCP servers while reporting the plugin feature
  disabled. This per-entry thread isolation prevents one plugin process set from being
  leaked for every Claude conversation while preserving the user's web-search mode.
- Anthropic BM25 tool-search declarations activate Codex's native discovery path.
  Custom tools marked `defer_loading: true` are registered under the synthetic
  `claude_tools` namespace and omitted from the ordinary model-facing list until
  discovered. Eager tools remain top-level. Anthropic regex discovery fails explicitly
  because substituting Codex BM25 would change its semantics.
- Claude Code's own `ToolSearch` is a client tool, not the hosted Anthropic BM25 tool.
  Claude Code disables it automatically for a custom `ANTHROPIC_BASE_URL`, so users
  explicitly enable it with `ENABLE_TOOL_SEARCH=true`. Claudex preserves returned
  `tool_reference` blocks, registers one stable `claude_tool` dispatcher with Codex,
  and permits only names both referenced by ToolSearch and defined by Claude Code in
  the continuation request. App-server dynamic tools remain fixed for the thread.
- Claudex reads the effective layered Codex configuration with app-server `config/read`
  and does not override `web_search`. When the exact mode is `disabled`, instructions
  route search through Claude Code's discovered `WebSearch` client tool and its normal
  permission UI. The resulting nested hosted-search Messages request is sent through
  the existing Claude OAuth client on Haiku after removing GPT-only effort and beta
  fields. This fallback consumes Claude subscription or API allowance.
- App-server serializes ordinary dynamic-tool handlers. Claudex does not pretend that
  setting a parallel flag changes this.
- Claudex also registers one reserved structured tool, `claude_parallel`. Instructions
  tell Codex's shipped code-mode `exec` tool to call it once with a `calls` array when
  two or more client tools are independent.
- One `claude_parallel` RPC expands into multiple Anthropic `tool_use` blocks in the
  same response. Claude Code executes them concurrently and sends all `tool_result`
  blocks in its next POST. Claudex validates every child against the registered tools,
  aggregates ordered labeled text/images and per-child error status, and resolves the
  one pending app-server RPC.
- A direct dynamic call still emits one tool block. Model bypass of the aggregate path
  remains serialized. Claudex never parses or executes the arbitrary JavaScript source
  accepted by Codex code mode.

## Streaming and failures

- App-server agent-message deltas map to Anthropic text blocks. Dynamic calls map to
  complete `tool_use` input deltas. Token notifications map to redacted runtime usage
  logs and final Anthropic usage.
- App-server `tokenUsage.last` maps to each Anthropic response so Claude Code sees the
  latest completion's context occupancy. The delta of cumulative `tokenUsage.total`
  across the whole Codex turn remains separate and authoritative for cost accounting.
  Mixing those two views causes cached input to be counted once per tool-loop
  completion and can falsely exceed the model context window.
- Streaming requests receive Anthropic SSE; non-streaming requests receive a complete
  Anthropic Message assembled from the same turn.
- Downstream cancellation sends `turn/interrupt`. No visible output or tool effect is
  replayed automatically.
- JSON-RPC errors and model failures become sanitized Anthropic errors. Raw JSON-RPC
  payloads, prompts, identifiers, tool content, rollout paths, and credentials do not
  enter logs or client errors.
- App-server emits native JSON diagnostics on stderr. Claudex preserves their level,
  target, and sanitized message; malformed lines retain sanitized source text at error
  severity instead of becoming content-free warnings.
- Runtime events use a small local formatter. The default output has RFC 3339 timestamps,
  severity icons, category-specific colors, and a compact event header. Structured fields
  render as a syntax-highlighted, two-space-indented tree below it.
  `CLAUDEX_LOG_FORMAT=json` selects JSON lines for machine consumers; `NO_COLOR=1` removes
  ANSI escapes without changing the multiline layout.
- Runtime fields include request dimensions, child lifecycle, HMAC-shortened thread
  IDs, thread start/resume, dynamic-tool suspend/resume and parallel count, thread
  unsubscribe, disabled plugin/MCP counts, input/output/cache tokens, cache-hit status,
  and estimated cost. Request bodies, prompts, tool arguments and results, raw upstream
  identifiers, and credentials are excluded before the logger boundary.

## Constraints

- The dynamic-tool and history-injection methods are experimental. The exact Codex
  package pin, narrow runtime validation, focused fake-process tests, and real Claude
  Code TTY proof are release requirements.
- Anthropic has no documented conversation ID at this boundary. Correct continuation
  therefore depends on normalized transcript lineage plus tool-use IDs.
- Direct dynamic calls remain serial. Parallel execution requires the model to select
  the instructed `claude_parallel` aggregate.
- Provider-hosted tool mappings must fail explicitly when app-server cannot represent
  them losslessly.
- Anthropic message usage cannot carry a caller-supplied price or total cost. Claude
  Code calculates dollars from its own known-model table and treats gateway `gpt-*`
  identities as unknown. Claudex therefore does not spoof Claude model ids or rescale
  token counters. Instead, the model catalog holds structured input, cached-input,
  output, and long-context rates. Completed turns are priced from app-server cumulative
  thread-usage deltas and accumulated in process memory.
- `GET /v1/claudex/usage` uses the same bearer or API-key authentication as the
  Messages endpoint and exposes only aggregate token and estimated-cost fields for a
  local status-line consumer. It never exposes prompts, tool arguments, thread IDs, or
  credentials. The accumulator resets when Claudex restarts and represents
  API-equivalent model-card estimates, not Codex subscription billing.
- Anthropic hosted web search is not a standalone search endpoint. The disabled-Codex
  fallback therefore requires a separate Haiku Messages turn, while Claude Code
  remains responsible for permission and result handling.
