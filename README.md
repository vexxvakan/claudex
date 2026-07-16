# Claudex

Claudex is a local Anthropic Messages API proxy for Claude Code. It routes native
Claude models through the Anthropic TypeScript SDK and translates gateway model
requests into OpenAI Responses requests sent to the Codex subscription backend using
the credentials already managed by Codex. Gateway Responses events are translated
back into Anthropic JSON or SSE.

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

`ANTHROPIC_AUTH_TOKEN` is only used to protect the local endpoint. The proxy reads
`$CODEX_HOME/auth.json` (defaulting to `~/.codex/auth.json`) for the upstream Codex
subscription token. It never logs either credential.

Claude Code uses pinned model slots for the three gateway models. The proxy translates
these picker-safe aliases back to the private Codex model ids:

| Picker label       | Gateway id                       | Codex model     | Context |
| ------------------ | -------------------------------- | --------------- | ------- |
| GPT 5.6 Sol        | `anthropic-gpt-5.6-sol`          | `gpt-5.6-sol`   | 200K    |
| GPT 5.6 Sol [1M]   | `anthropic-gpt-5.6-sol-1m[1m]`   | `gpt-5.6-sol`   | 1.05M   |
| GPT 5.6 Terra      | `anthropic-gpt-5.6-terra`        | `gpt-5.6-terra` | 200K    |
| GPT 5.6 Terra [1M] | `anthropic-gpt-5.6-terra-1m[1m]` | `gpt-5.6-terra` | 1.05M   |
| GPT 5.6 Luna       | `anthropic-gpt-5.6-luna`         | `gpt-5.6-luna`  | 200K    |
| GPT 5.6 Luna [1M]  | `anthropic-gpt-5.6-luna-1m[1m]`  | `gpt-5.6-luna`  | 1.05M   |

The gateway discovery endpoint returns each picker label plus richer description and
context metadata. Claude Code currently renders only `display_name` for discovered
gateway rows. Native Claude models remain available in Claude Code and are passed
through the Anthropic SDK instead of being silently mapped to a GPT model.

The OpenAI API model cards advertise a 1,050,000-token context window for all three
GPT-5.6 models. Requests with more than 272,000 input tokens use long-context
pricing for the full request: 2x input and 1.5x output. The installed Codex CLI
metadata still reports 372,000 tokens, so the gateway follows the API model cards
and treats that local client metadata as stale. The gateway uses a private `-1m`
discriminator before Claude Code's `[1m]` suffix so its picker keeps the long-context
selection distinct; both parts are removed before the upstream model request.

Both SDKs expose typed SSE streaming for the APIs used here. WebSockets are not used:
OpenAI's WebSocket surface is the separate Realtime API, while Claude Code's
Anthropic Messages transport is SSE.

The gateway uses the pinned SDK declarations directly for provider protocol shapes.
It translates every Codex capability proven against the live subscription backend,
including files, structured output, generic functions, current web search, server tool
search, complete stream terminals, citations, and multi-turn reasoning lineage.
Anthropic features without an observable Codex equivalent fail locally with a
path-aware `invalid_request_error`; they are not silently omitted.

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
