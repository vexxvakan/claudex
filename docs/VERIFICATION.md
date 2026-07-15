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
  `ANTHROPIC_AUTH_TOKEN=local`, and `ANTHROPIC_MODEL=gpt-5.6-luna` returned exact
  status tokens at effort levels `low`, `medium`, `high`, `xhigh`, and `max`.
- The same TTY executed Bash and returned `CLAUDEX_BASH_TOOL_OK`, entered plan mode and
  invoked Explore/Plan subagents, rendered an interview question and accepted choice 2,
  created the open TodoWrite goal `Verify Claudex proxy capabilities`, and launched
  custom `claude_reviewer` and `gpt_reviewer` agents in parallel. The agents returned
  `CLAUDEX_CLAUDE_SUBAGENT_OK` and `CLAUDEX_GPT_SUBAGENT_OK`.

The live checks also caught and fixed three compatibility issues rather than masking
them: the private route rejects `max_output_tokens`, Claude Code sends system-role
history plus adaptive thinking, and Responses requires assistant history as
`output_text` with function-call IDs beginning `fc`.
