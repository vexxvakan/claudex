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
- `ANTHROPIC_MODEL=gpt-5.6-luna`
- each supported Claude effort level (`low`, `medium`, `high`, `max`)

The proof should exercise a normal answer and a tool call. Claims about plans,
interviews, goals, or subagents require an actual Claude Code session transcript; the
proxy can only guarantee that the tool protocol reaches the model and back.

## Evidence ledger

Live results are appended here with the date, exact command shape (without secrets),
HTTP status, and observed Claude Code outcome. Credentials and user content are never
recorded.
