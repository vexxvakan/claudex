# Claudex

Claudex is a local Anthropic Messages API proxy for Claude Code. It translates
Anthropic requests into OpenAI Responses requests sent to the Codex subscription
backend using the credentials already managed by Codex, then translates the streamed
Responses events back into Anthropic JSON or SSE.

## Run

```bash
bun install --frozen-lockfile
bun run dev
```

Start Claude Code in another terminal with the proxy as its endpoint:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 \
ANTHROPIC_AUTH_TOKEN=local \
ANTHROPIC_MODEL=gpt-5.6-luna \
claude
```

`ANTHROPIC_AUTH_TOKEN` is only used to protect the local endpoint. The proxy reads
`$CODEX_HOME/auth.json` (defaulting to `~/.codex/auth.json`) for the upstream Codex
subscription token. It never logs either credential.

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
