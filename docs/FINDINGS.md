# Findings

## 2026-07-18 — Thinking traces and usage check

### Result

- The Claudex gateway is healthy, and a real Claude Code request completed successfully with `CLAUDEX_TTY_OK`.
- Gateway usage accounting is working for the running process. After the probes, `GET /v1/claudex/usage` reported 4 turns, 70,459 total input tokens, 599 output tokens, and `$0.1851325` estimated cost.
- A streamed blue-analysis probe requested extended reasoning with a 32,768-token thinking budget (translated to `xhigh`). It returned no `thinking_delta` content and only 394 output tokens, so it did not expose the requested 2,000-token thinking trace.
- A direct raw `codex app-server` probe emitted `item/reasoning/summaryTextDelta` (35 characters). The upstream can supply reasoning summaries, but they did not reach the client through the Claudex gateway.

### Likely causes to investigate

1. `src/translate.ts` currently requests `reasoning: { effort, summary: 'concise' }`, so a multi-thousand-token visible trace is not an expected upstream contract.
2. `src/codex.ts` registers the active turn only after `turn/start` resolves. A reasoning notification that arrives earlier can fail to find its active turn and be dropped. Instrument the event ordering before changing behavior.

### Scope

No source files were changed during this check. The pre-existing gateway and its app-server were left running.
