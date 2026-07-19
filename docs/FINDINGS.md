# Findings

## 2026-07-19 — Direct Claude Code Subagent Tool Stress and Dynamic Tool Bridge Handoff

### Purpose

This document replaces the earlier thinking-trace note. It records the corrected investigation of Claudex under direct Claude Code workflow subagents using the Luna, Terra, and Sol routes.

The original request was to test subagents **in this Claude Code harness**. A first attempt incorrectly launched nested `claude -p` clients; that workflow was stopped and its output is discarded as invalid for this investigation. All evidence below comes from the corrected direct-harness workflows, static inspection of the current bridge, and read-only requests to the already-running local gateway.

### Scope and non-destructive constraints

- Working directory: `/root/repos/claudex`
- Existing gateway: `bun dev` listener on `127.0.0.1:8787`
- No repository files were changed.
- No server or upstream app-server process was restarted or stopped.
- No credentials, account files, request bodies, tool arguments, schemas, or tool-result content were inspected or recorded.
- The gateway health endpoint returned `{"status":"ok"}` at the end of the investigation.

This is a diagnostic handoff, not a release certification and not a claim that a Claudex defect has been reproduced.

---

## Executive conclusion

### What the evidence establishes

1. The live Claudex process accepted and accounted for model traffic under all three requested route names. The final process-level usage snapshot contained:
   - `gpt-5.6-luna`: 2 turns
   - `gpt-5.6-terra`: 4 turns
   - `gpt-5.6-sol`: 2 turns
   - `gpt-5.6-terra-1m[1m]`: 5 turns
2. A Luna workflow agent completed a reported sequential read-only sequence.
3. A Terra workflow agent reported two `Read` calls in parallel, then encountered a `Glob` dispatch failure.
4. The corrected workflows produced three concrete client-tool symptoms:
   - `dynamic tool request failed` for Terra's `Glob` request
   - `dynamic tool request failed` for Sol's `claude_parallel` wrapper request
   - `TypeError: tools.Grep is not a function` for the isolated direct Grep probe
5. The current Claudex source has a dynamic client-tool bridge designed to register valid custom tools, suspend the Codex turn for tool execution, and resume when matching tool results arrive. `Glob` and `Grep` are not explicitly excluded by that source.

### What the evidence does **not** establish

1. It does **not** establish that Claudex, Codex app-server, or the upstream model caused the reported `Glob`, `Grep`, `Read`, or `claude_parallel` failures.
2. It does **not** prove that the failed tool names were declared in the Anthropic request, included in `thread/start.dynamicTools`, registered for the active turn, discovered through ToolSearch, called in the expected namespace, or supplied valid wrapper arguments.
3. It does **not** prove a dynamic-tool suspension/resumption failure, a concurrency failure, a provider failure, or either candidate race condition described below.
4. It does **not** prove that the aggregate usage counters belong to any particular workflow, tool call, model-routing decision, or parallel phase.
5. It does **not** justify enabling Codex's native filesystem or shell tools. Those tools are intentionally disabled so Claude Code remains the execution authority.

The strongest current classification is therefore:

> **The direct workflow-agent tool surface is unavailable or failing in this harness for some dynamic tools. The available evidence is insufficient to classify that as a Claudex gateway defect.**

---

## Evidence collected

### Corrected direct-harness workflows

The following workflow journals are the primary artifacts:

- `/root/.claude/projects/-root-repos-claudex/52d31077-af0a-4e5e-b663-3b1a2250e42a/subagents/workflows/wf_f4f5c738-d65/journal.jsonl`
- `/root/.claude/projects/-root-repos-claudex/52d31077-af0a-4e5e-b663-3b1a2250e42a/subagents/workflows/wf_dd6ac8e7-23a/journal.jsonl`

#### Luna: sequential control

The Luna workflow reported this direct sequence:

1. `Read(/root/repos/claudex/AGENTS.md)`
2. `Bash(grep -n '"scripts"' /root/repos/claudex/package.json)`
3. `Bash(git -c safe.directory=/root/repos/claudex status --short)`

Its report states that it used no nested Claude/Codex client and made no file changes. This establishes a journal-reported sequential tool sequence, not independent raw host-event provenance.

#### Terra: parallel-read control plus Glob failure

The Terra workflow reported:

1. Parallel `Read` calls for `AGENTS.md` and `package.json`
2. A subsequent `Glob src/*.ts` attempt
3. A subsequent `Bash pwd`

The two reads returned. The `Glob` attempt failed with:

```text
dynamic tool request failed
```

This proves neither a successful Glob call nor why dispatch failed.

#### Sol: failed parallel wrapper

The Sol workflow attempted one parallel phase using the `claude_parallel` wrapper with inner Glob and Grep calls. The wrapper returned:

```text
dynamic tool request failed
```

The journal explicitly states that neither inner call returned a result. It must not be counted as successful parallel Glob/Grep execution. Sol then performed a separate read and a successful authenticated local usage request.

#### Isolated direct-tool probes

A second workflow attempted to isolate tool availability without substituting equivalent Bash commands:

- Direct Grep failed with:
  ```text
  TypeError: tools.Grep is not a function
  ```
- Glob was unavailable in that agent's direct tool topology, so no direct Glob call event was produced.
- A direct parallel-Read control was blocked because that workflow-agent surface did not expose direct `Read`; no reads were attempted.

The different Terra and isolation results show that tool exposure varies by workflow-agent context. That inconsistency is itself a harness/client-tool concern, but it does not identify the failing layer.

### Live usage and health

At `2026-07-19T12:51:55.958Z`, `GET /v1/claudex/usage` returned:

```json
{
	"cache_read_input_tokens": 9939456,
	"estimated_cost_usd": 10.6887649,
	"input_tokens": 1046229,
	"output_tokens": 35443,
	"total_input_tokens": 10985685,
	"turns": 13,
	"models": [
		{
			"cache_read_input_tokens": 6796544,
			"estimated_cost_usd": 7.0611895,
			"input_tokens": 735967,
			"model": "gpt-5.6-terra-1m[1m]",
			"output_tokens": 25334,
			"total_input_tokens": 7532511,
			"turns": 5
		},
		{
			"cache_read_input_tokens": 1620992,
			"estimated_cost_usd": 1.592615,
			"input_tokens": 158934,
			"model": "gpt-5.6-terra",
			"output_tokens": 5033,
			"total_input_tokens": 1779926,
			"turns": 4
		},
		{
			"cache_read_input_tokens": 674816,
			"estimated_cost_usd": 0.2352114,
			"input_tokens": 69550,
			"model": "gpt-5.6-luna",
			"output_tokens": 2079,
			"total_input_tokens": 744366,
			"turns": 2
		},
		{
			"cache_read_input_tokens": 847104,
			"estimated_cost_usd": 1.799749,
			"input_tokens": 81778,
			"model": "gpt-5.6-sol",
			"output_tokens": 2997,
			"total_input_tokens": 928882,
			"turns": 2
		}
	],
	"started_at": "2026-07-19T12:25:54.634Z",
	"updated_at": "2026-07-19T12:51:55.958Z"
}
```

This is process-session aggregate telemetry. It demonstrates that the gateway is live and has accounted for all listed routes, but it has no request or workflow correlation identifier. Do not use this snapshot alone to attribute any tokens, tool phases, failures, or successes to the workflows above.

The final health probe returned:

```json
{ "status": "ok" }
```

---

## Static dynamic-tool bridge analysis

The following locations are the current implementation and focused-test map:

| Area                             | Location                                                                                                                                                   | Relevance                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| JSON-RPC transport               | `src/app-server.ts:202-400`                                                                                                                                | Dispatches server requests and converts handler rejection to generic JSON-RPC `-32603 Client tool failed`. |
| App-server initialization        | `src/app-server.ts:407-458`                                                                                                                                | Starts the child, enables `experimentalApi`, and performs initialize/account/config sequencing.            |
| Reserved wrapper schemas         | `src/dynamic-tools.ts:61-90`                                                                                                                               | Defines `claude_tool` and `claude_parallel`.                                                               |
| Anthropic-to-dynamic conversion  | `src/dynamic-tools.ts:135-214`                                                                                                                             | Selects valid custom tools and builds app-server dynamic-tool specs.                                       |
| Registration and call validation | `src/dynamic-tools.ts:216-287`                                                                                                                             | Validates namespace, direct calls, wrapper arguments, and parallel children.                               |
| Tool-result continuation         | `src/dynamic-tools.ts:289-420`                                                                                                                             | Suspends/resumes calls, aggregates batches, handles discovery, and expires pending calls.                  |
| Event wiring                     | `src/codex.ts:496-567`                                                                                                                                     | Registers app-server notifications and `item/tool/call` request handling.                                  |
| Thread/turn startup              | `src/codex.ts:577-788`                                                                                                                                     | Creates/resumes a thread and passes `dynamicTools` on `thread/start`.                                      |
| Active-turn cleanup              | `src/codex.ts:826-920`                                                                                                                                     | Resolves completion, tool-call suspension, timeout, and response finalization.                             |
| Tests                            | `src/app-server.test.ts:134-208`, `src/dynamic-tools.test.ts:32-318`, `src/codex.test.ts:78-127`, `src/codex.test.ts:280-420`, `src/codex.test.ts:546-641` | Cover core bridge mechanics, but not a live exact Glob/Grep stress case.                                   |

### Confirmed bridge behavior

#### Initialization and execution authority

`startAppServer` launches `codex app-server --stdio` with Codex native execution surfaces disabled, including:

- `shell_tool`
- `unified_exec`
- `apply_patch_freeform`
- `apps`
- `plugins`
- `remote_plugin`
- `multi_agent`
- `multi_agent_v2`

It initializes with `capabilities.experimentalApi: true`. This is intentional: Claude Code client tools, not duplicate upstream Codex filesystem/shell tools, are supposed to execute actions.

#### Tool declaration and registration

For an ordinary custom Anthropic tool to become an app-server dynamic function, the request entry must have:

- a string `name`
- a record `input_schema`
- a name matching `[a-zA-Z0-9_-]{1,128}`

Malformed entries are currently skipped. `Glob` and `Grep` meet the name rule and have no special exclusion in the bridge.

When there is at least one usable client tool, Claudex also appends reserved functions:

- `claude_tool`, with `{ name: string, arguments: object }`
- `claude_parallel`, with `{ calls: [{ name, arguments }, ...] }` and at least two calls

A caller may not declare a client tool using either reserved name.

#### Dynamic call lifecycle

For a new Messages request, `CodexBridge`:

1. translates the request;
2. derives dynamic tool specs;
3. hashes scope including those specs;
4. starts or resumes a matching thread; and
5. passes the specs in `thread/start.dynamicTools`.

The app-server then issues `item/tool/call` as a JSON-RPC **server request**. The bridge requires valid `threadId`, `turnId`, `callId`, and tool name; an active turn/segment; the `claude_tools` namespace when non-null; and a registered target.

A valid call produces Anthropic SSE `tool_use` blocks with fresh `toolu_...` identifiers and stops that response segment with `stop_reason: "tool_use"`. The JSON-RPC request stays suspended until a subsequent Messages request supplies all matching tool results. A valid aggregate resolves the same upstream turn so it can continue.

#### Deferred ToolSearch is a separate gate

Hosted BM25 ToolSearch and custom Claude Code `ToolSearch` behave differently. For custom ToolSearch with deferred tools:

1. the deferred tools are **not** initially registered;
2. ToolSearch must return `tool_reference` blocks; and
3. the following Messages request must again include matching definitions.

Only then are the deferred names added to the active registered set. The current workflow artifacts do not show whether this gate applied.

### Why the current error is hard to classify

The JSON-RPC transport normalizes bridge handler rejection to:

```text
-32603 Client tool failed
```

Therefore the external `dynamic tool request failed` symptom does not preserve whether the underlying rejection was:

- an absent or malformed declaration;
- an unregistered/deferred-but-undiscovered tool;
- an unexpected namespace;
- malformed `claude_tool` arguments;
- malformed or invalid `claude_parallel` children;
- a missing active turn;
- an incomplete or cross-batch tool result;
- an unmatched continuation;
- a timeout; or
- a protocol-ordering race.

The workflow journals also contain no raw client-tool event stream, gateway log correlation, or redacted request metadata that could narrow this list.

---

## Hypotheses to test, not findings to assume

These are intentionally unconfirmed. A repair must not be selected until one is reproduced.

| Hypothesis                                  | Why it is plausible                                                                                                | Required evidence                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Invalid declaration at thread start         | Invalid/missing `name` or `input_schema` is skipped; native tools are disabled.                                    | Exact valid Glob/Grep declarations appear in `thread/start.dynamicTools`.                                            |
| Deferred discovery gate not satisfied       | Custom ToolSearch needs both `tool_reference` and matching continuation definitions.                               | Positive and two negative ToolSearch continuation cases.                                                             |
| Invalid dispatch shape                      | Wrapper/parallel validation rejects malformed inputs, reserved children, unregistered children, or bad namespaces. | A redacted reason code and externally observed JSON-RPC result for each variant.                                     |
| Result-batch continuation failure           | Parallel calls require every member of one active batch; stale/orphan results are rejected.                        | Correlated tool-use ids and one complete matching result batch.                                                      |
| Early `item/tool/call` race                 | A tool request before `turn/start` maps the active turn can be rejected as unknown.                                | Deterministic test injecting call-before-registration and matching external symptom.                                 |
| Premature completion race                   | `turn/completed` before tool-result continuation may clear active state.                                           | Deterministic test injecting completion-before-continuation and matching external symptom.                           |
| Workflow harness unavailable before gateway | `tools.Grep is not a function` and unavailable direct tools can arise in the workflow agent surface itself.        | Raw direct-host traces demonstrating the failed call never reaches Claudex, or a correlated request proving it does. |

---

## Repair investigation plan

The following order prevents a broad or speculative change.

### 1. Capture an actual direct client-tool trace

Use the same direct Claude Code harness surface that the user requested. Do **not** create nested `claude -p` processes.

For every operation, preserve only redacted metadata:

- tool name;
- dispatch form: direct, `claude_tool`, or `claude_parallel`;
- ordered tool-use and tool-result event identifiers;
- thread/turn correlation hashes;
- result status; and
- externally visible JSON-RPC outcome.

Do not retain credentials, raw tool schemas, arguments, result content, account data, or full prompt text.

A failed `claude_parallel` wrapper is a failed wrapper, not evidence that its children were called.

### 2. Prove basic bridge registration with exact schemas

Add or run a focused FakeApp case using the actual Claude Code-compatible Glob and Grep declarations. Verify:

1. both names are present in `thread/start.dynamicTools`;
2. both names are in the active registered set;
3. direct calls are accepted; and
4. one valid two-child parallel call is accepted.

This separates bridge registration from workflow harness availability.

### 3. Cover ToolSearch discovery separately

For deferred Glob/Grep using custom ToolSearch, add:

- one positive case with both `tool_reference` and matching continuation definitions;
- one negative case missing `tool_reference`; and
- one negative case missing the matching continuation definition.

The expected result is deterministic and distinguishable in each case. Do not conflate this discovery path with ordinary non-deferred registration.

### 4. Make rejection boundaries locally observable

Before changing control flow, add narrowly scoped, redacted local diagnostics or deterministic test assertions for:

- `invalid_params`
- `unknown_turn`
- `unknown_namespace`
- `unregistered_tool`
- `invalid_dispatch`
- `incomplete_batch`
- `cross_batch_result`
- `unmatched_continuation`
- `timeout`

The externally visible JSON-RPC response may remain generic, but a local test/log path must make the internal reason distinguishable. Do not add outbound telemetry; repository guidance prohibits it.

### 5. Test protocol ordering

Add deterministic tests for:

1. `item/tool/call` arriving before the turn-start response creates the active mapping; and
2. `turn/completed` arriving before matching tool-result continuation.

Do not add race buffering or lifecycle retention unless one test reproduces the real external symptom.

### 6. Run a correlated live request

After the focused boundary is covered, run one bounded direct Claude Code request through Claudex that exercises the exact previously failing operation. Capture:

- redacted gateway/request correlation;
- raw direct tool-use/result ordering;
- the final response; and
- aggregate usage before and after only as supporting telemetry.

Usage deltas alone are not correlation proof.

### 7. Implement only the reproduced fix

If the failure is in the bridge, repair the narrow rejected boundary and preserve Claude Code as the sole tool-execution authority. If the failure is in the workflow harness before the gateway, hand the issue to the harness/tool binding owner instead of changing Claudex.

---

## Acceptance criteria for a future fix

A fix can be considered verified only when all applicable conditions hold:

1. Evidence contains a successful raw direct tool-use/result sequence for each required direct operation and for a valid parallel operation, with ordering and a correlation identifier.
2. Exact valid Glob and Grep declarations are demonstrably present in `thread/start.dynamicTools`, registered for the active turn, and accepted by direct and valid parallel calls.
3. Deferred ToolSearch succeeds only when both `tool_reference` and matching continuation definitions are present; each omitted gate has a deterministic, distinguishable failure.
4. Each tested dynamic-call rejection has a redacted internal reason code plus the matching externally visible JSON-RPC behavior.
5. Both candidate protocol-ordering scenarios have deterministic automated coverage and are either ruled out or reproduce the observed external failure before any race-oriented repair ships.
6. A bounded real Claude Code request through Claudex completes with correlated gateway/request evidence and response evidence.
7. Any code change is limited to the reproduced cause, preserves Claude Code tool authority, passes the focused tests, and makes the previously failing bounded scenario succeed.

### Status at handoff

No source change is recommended or implemented from this investigation. The gateway is currently healthy, model traffic is accounted for, and dynamic workflow-agent tool availability remains an unclassified failure requiring the reproduction plan above.

---

## Resolution

The original workflow records contain no failed Glob or Grep tool-use event. The direct
`TypeError` and unavailable-tool symptoms therefore occurred in the Claude workflow
surface before Claudex received a tool call. No tool-name special case belongs in the
gateway.

A controlled Claude Code `2.1.215` run against an isolated current-tree server then
declared `Agent`, `Glob`, `Grep`, and `Read`. Its Claude-owned subagent produced this
redacted order:

```text
Agent/use -> Glob/use + Grep/use -> Grep/result -> Glob/result
          -> Read/use -> Read/result -> Agent/result
```

Glob and Grep were both issued before either result. Claudex correlated their
`claude_parallel` suspend and resume under hashed thread `4011892dedd4` and turn
`d32ad779d284`, with `tool_call_count: 2` on both events. The parent returned exact
marker `CLAUDEX_GLOB_GREP_AGENT_OK`. There was no tool rejection or request error.

The investigation did reproduce two bridge defects independently of the original
harness failure:

1. An `item/tool/call` arriving before the `turn/start` response was rejected because
   the active turn had not yet been indexed.
2. A completed turn with a suspended client-tool request left that request pending
   until the two-hour timeout.

The bridge now adopts a matching early turn ID, rejects conflicting startup IDs,
expires pending calls on premature completion, and removes an adopted mapping if turn
startup fails. A premature completion is logged as `codex.turn.premature` with the
pending tool count; actual request failures remain `codex.tool.reject`. Local error-level
logs distinguish `invalid_params`, `unknown_turn`, `unknown_namespace`,
`unregistered_tool`, `invalid_dispatch`, `incomplete_batch`, `cross_batch_result`,
`unmatched_continuation`, `premature_completion`, and `timeout`.
Call, thread, and turn identifiers remain shortened hashes; tool names, schemas,
arguments, and results are not logged. The app-server JSON-RPC response remains the
generic `-32603 Client tool failed`, so private diagnostic detail is not sent upstream.

Focused coverage uses exact Glob and Grep schemas for direct and parallel dispatch,
positive and negative ToolSearch gates, all listed rejection boundaries, both ordering
cases, and generic external JSON-RPC behavior. The live proof used Claude Code's Agent
tool; Codex multi-agent features remain disabled.
