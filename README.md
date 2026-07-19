# Claudex

Claudex is a local Anthropic Messages API proxy for Claude Code. It routes native
Claude models through the Anthropic TypeScript SDK and GPT gateway models through a
supervised Codex app-server sidecar. Claude Code remains the agent and tool executor;
Codex supplies the model, persistent threads, authentication, and token usage.

## Run

```bash
bun install --frozen-lockfile
bun run dev
```

Start Claude Code in another terminal with the proxy as its endpoint:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 \
ANTHROPIC_AUTH_TOKEN=local \
ANTHROPIC_MODEL=haiku \
claude
```

`ANTHROPIC_AUTH_TOKEN` only protects the loopback endpoint. App-server reads and
refreshes the Codex credentials already stored in `CODEX_HOME`; Claudex never reads,
copies, or logs them. The HTTP listener opens only after app-server initialization and
an authenticated `account/read`.

Runtime logs default to compact colored headers with indented structured fields.
`CLAUDEX_LOG_FORMAT=json` selects JSON lines and `NO_COLOR=1` removes ANSI colors.
Events cover lifecycle, tools, usage, and cost without request content or credentials;
thread IDs are HMAC-shortened.

Claude Code uses pinned model slots for the three gateway models. The proxy translates
the long-context picker aliases back to their Codex model ids:

| Picker label       | Gateway id             | Codex model     | Context |
| ------------------ | ---------------------- | --------------- | ------- |
| GPT 5.6 Sol        | `gpt-5.6-sol`          | `gpt-5.6-sol`   | 200K    |
| GPT 5.6 Sol [1M]   | `gpt-5.6-sol-1m[1m]`   | `gpt-5.6-sol`   | 1.05M   |
| GPT 5.6 Terra      | `gpt-5.6-terra`        | `gpt-5.6-terra` | 200K    |
| GPT 5.6 Terra [1M] | `gpt-5.6-terra-1m[1m]` | `gpt-5.6-terra` | 1.05M   |
| GPT 5.6 Luna       | `gpt-5.6-luna`         | `gpt-5.6-luna`  | 200K    |
| GPT 5.6 Luna [1M]  | `gpt-5.6-luna-1m[1m]`  | `gpt-5.6-luna`  | 1.05M   |

The gateway discovery endpoint returns each picker label plus richer description and
context metadata. Claude Code currently renders only `display_name` for discovered
gateway rows. Native Claude models remain available in Claude Code and are passed
through the Anthropic SDK instead of being silently mapped to a GPT model.
The former `anthropic-gpt-*` aliases are not accepted; settings and saved commands must
use the canonical `gpt-*` ids.

Each response maps app-server's latest completion usage to Anthropic's uncached and
cache-read counters. Claudex separately prices the full turn from cumulative usage.
Runtime `codex.turn.complete` events and this authenticated endpoint expose the
process-session estimate:

```sh
curl -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN" \
  http://127.0.0.1:8787/v1/claudex/usage
```

The endpoint reports token totals, turns, model breakdowns, and `estimated_cost_usd`.
These are model-card API estimates, not Codex subscription charges. Inputs above
272,000 tokens use the documented long-context rates.

`POST /v1/messages/count_tokens` uses local `o200k_base` BPE over deterministic request
content. It makes no provider request or Codex turn. The result remains a rough estimate
because private Codex framing is unavailable; completed app-server usage is authoritative.

GPT conversations persist through a private HMAC lineage registry under `~/.claudex`.
Prompts and tool content are never stored there. Thread lifecycle, history injection,
parallel tool aggregation, usage accounting, and failure contracts are documented in
`docs/architecture.md`.

Claude Code disables tool discovery for custom `ANTHROPIC_BASE_URL` values. Set
`ENABLE_TOOL_SEARCH=true` to pass `ToolSearch` and deferred client tools through
Claudex. App-server inherits the user's Codex web-search mode; when disabled, search
falls back to Claude Code's approved `WebSearch` tool on Haiku. Plugins, connectors,
and standalone MCP servers remain disabled for every GPT thread.

## Commands

| Command         | Purpose                           |
| --------------- | --------------------------------- |
| `bun run dev`   | Run the local server              |
| `bun run fmt`   | Format authored files with Oxfmt  |
| `bun run check` | Type-check with TypeScript 7      |
| `bun run lint`  | Lint source with Oxlint           |
| `bun test`      | Run focused unit tests            |
| `bun run build` | Type-check and compile the server |

The protocol boundary and scope decisions are recorded in `docs/architecture.md`.
