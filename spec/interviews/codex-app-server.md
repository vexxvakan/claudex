# Codex App-Server Transport

Date: 2026-07-18

Confirmed: 2026-07-18. Implementation authorized after the full architecture interview.

## Grounding

### Settled

- Claude Code remains the agent, conversation UI, permission surface, and only executor
  of client tools. Claudex must not expose Codex's built-in shell, patch, MCP, web, or
  agent tools.
- GPT requests continue to enter through the Anthropic Messages HTTP/SSE contract.
  Native Claude pass-through remains separate and unchanged.
- A Codex app-server child uses stdio JSON-RPC. Claudex supervises it and must not depend
  on a separately installed `codex` command.
- App-server dynamic tools are experimental and require the experimental capability at
  initialization. A live probe already proved that an `item/tool/call` request can stay
  pending while Claude Code executes the corresponding Anthropic `tool_use`, then resume
  the same Codex turn when the next HTTP request supplies `tool_result`.
- App-server `thread/start` accepts thread-scoped dynamic tools and instructions;
  `turn/start` accepts user input, model, effort, and output schema. Token usage arrives
  through `thread/tokenUsage/updated`.
- Claude's Messages boundary carries `metadata.user_id`, tool-use IDs, and complete
  conversation history, but it has no documented first-class conversation ID. Session
  identity therefore needs an explicit policy rather than an assumed field.
- The current Responses implementation is stateless but actively cached. The final TTY
  proof used 20,502 input tokens with a 19,968-token cache read. The migration must prove
  that persistence reduces repeated input without losing Claude-owned context or tools.
- Runtime logs remain local one-line JSON and must never contain prompts, tool arguments,
  credentials, OAuth IDs, or raw session identifiers.
- Bun, exact dependency pins, focused `bun:test` coverage, loopback-only serving, and the
  repository's existing full verification gates remain binding.

### Current Evidence

- Installed Codex is `0.144.4`; current published `@openai/codex` and
  `@openai/codex-sdk` are `0.144.5`.
- `@openai/codex-sdk@0.144.5` depends exactly on `@openai/codex@0.144.5`, but its
  high-level API runs complete Codex agent turns through `codex exec`. App-server is a
  lower-level protocol of the bundled `@openai/codex` executable, not an SDK client API.
- App-server defaults analytics off. Claudex will keep it off explicitly and add no
  outbound service.

## Planned Phases

1. Problem and constraints: package/process boundary, identity, initial capability scope.
2. Data model: threads, active turns, pending tool calls, request lineage, invariants.
3. Contracts: JSON-RPC supervision, Anthropic streaming, errors, cancellation, logging.
4. Storage and lifecycle: restart recovery, expiry, cleanup, migration, rollback.
5. Risks and alternatives: falsification tests, rejected designs, final confirmation.

## Decisions

### Phase 1, Round 1

#### Runtime package

- Question: Which package should own the bundled app-server executable?
- Chosen: Direct Codex package.
- Rationale: Use exact `@openai/codex@0.144.5` and spawn its app-server directly rather
  than depend on an installed CLI or the high-level SDK's transitive package layout.

#### Session identity

- Question: How should Claudex associate stateless Claude HTTP requests with persistent
  Codex threads?
- Answer, verbatim: "Why is claude using stateless http requests? I think the anthropic
  sdk also has streaming support?"
- Resolution: Open. The next round must distinguish server-to-client response streaming
  from bidirectional tool-result transport.

#### Hosted-tool scope

- Question: What should the first app-server transport do with Anthropic hosted tools?
- Chosen: Codex executes hosted.
- Rationale: Not stated.
- Conflict: This collides with the previously settled constraint that Claude Code remains
  the only tool executor. The next round must decide whether hosted tools are a narrow
  exception or whether this choice should change.

### Phase 1, Round 2

#### Streaming and thread matching

- Clarification: Anthropic Messages SSE is server-to-client response streaming, not a
  bidirectional session. Claude Code receives `tool_use`, the response ends, Claude Code
  executes the tool, and a new Messages POST carries `tool_result`.
- Question: Which thread-matching contract should Claudex use?
- Chosen: Tool ID plus lineage.
- Rationale, verbatim: "Tool ID plus lineage sounds good but we have to be careful to
  make subagents in claude code work as well."
- Consequence: Subagent branching and concurrent lineage matching are explicit Phase 2
  invariants, not deferred edge cases.

#### Hosted-tool ownership

- Question: Resolve the conflict between Codex-hosted tools and Claude-owned tools.
- Chosen: Narrow hosted exception.
- Rationale: Claude executes every client-defined dynamic tool. Codex may execute only
  provider-hosted tools explicitly requested through the Anthropic request. Codex shell,
  patch, MCP, and agent tools remain disabled.

#### Process allocation

- Question: How should app-server processes be allocated?
- Chosen: One supervised child.
- Rationale: One bundled stdio child per Claudex process multiplexes persistent threads,
  avoiding per-session process and startup overhead. A child crash temporarily affects
  all GPT sessions and therefore requires bounded restart/recovery behavior.

### Phase 2, Round 1

#### Registry persistence

- Question: Should thread lineage survive a Claudex or app-server restart?
- Chosen: Private persisted registry.
- Rationale: Atomically store only hashed lineage, Codex thread/turn IDs, and timestamps
  under `~/.claudex`. Prompts, tool arguments, credentials, and raw Claude identifiers
  are excluded.

#### Existing-history migration

- Question: How should an existing Claude transcript seed a new app-server thread?
- Chosen: Inject typed history.
- Rationale: Translate prior user, assistant, reasoning, and tool items into typed
  Responses history, append them with `thread/inject_items`, then start only the current
  user turn. This accepts a second experimental app-server method to preserve semantics.

#### Subagent branching

- Question: When a Claude subagent diverges from a known parent transcript, how should
  its Codex context begin?
- Answer, verbatim: "Explore how subagents are handled in claude code, I am pretty sure
  there is no history forking"
- Resolution: Open. Inspect current Claude Code request topology and local transcript
  structure before presenting another branch policy.

### Phase 2 Subagent Evidence

- Current Claude Code documentation says ordinary subagents start with a fresh isolated
  context, a separate system prompt, and one delegation task. They do not receive parent
  conversation history. Explicit fork mode is a separate exception.
- A redacted live Claude Code `2.1.211` TTY probe launched two parallel general-purpose
  subagents and returned exact text `CLAUDEX_SUBAGENT_TOPOLOGY_OK`.
- Parent and subagent requests all carried the same `metadata.user_id` hash. Metadata
  alone therefore cannot identify a conversation or worker.
- The two ordinary subagents had the same system hash, tool hash, role sequence, and
  message count, while their delegation message content differed. Parent and subagent
  system/tool hashes differed.
- Consequence: ordinary subagents are independent transcript roots, not forks of the
  parent. Distinct content hashes separate their initial requests. If concurrent initial
  requests have an identical root fingerprint, each active request must receive a
  separate thread; later tool-result IDs provide authoritative continuation routing.
- The probe used only salted hashes and structural counts. It recorded no prompts,
  tool arguments, credentials, raw metadata values, or raw identifiers. Its temporary
  proxy, Claude TTY, and gateway process were removed or stopped after the proof.

### Phase 2, Round 2

#### Subagent roots

- Question: Should ordinary Claude subagents receive independent Codex threads?
- Chosen: Independent roots.
- Rationale: Each distinct parent or ordinary subagent transcript root owns a separate
  Codex thread. Concurrent identical roots allocate separately while active. Tool-result
  IDs and later transcript extension route continuation. No parent context is inferred.

#### Registry retention

- Question: How long should inactive thread mappings remain resumable?
- Chosen: 30 days and 256 roots.
- Rationale: Prune adapter mappings idle for 30 days and retain at most 256 roots. Codex
  rollout storage remains under Codex's own policy. An older Claude resume seeds a new
  thread from its typed history.

#### Instruction source

- Question: Which instruction surface should the model see?
- Chosen: Claude authoritative.
- Rationale: Claude Code's system text replaces Codex base instructions. Codex project
  document injection and unrequested built-in tools are disabled. Client-defined tools
  become dynamic tools, and only explicitly requested hosted tools are enabled. This
  deliberately forgoes the native Codex coding-agent prompt.

## Data Model

- `ThreadRecord`: schema version, opaque local record ID, Codex thread ID, model,
  instruction/tool scope hash, salted metadata bucket hash, ordered transcript-item
  hashes, completed Codex turn IDs, created/last-used timestamps, and status.
- `PendingTurn`: in-memory Codex thread/turn IDs, downstream request binding, emitted
  Anthropic blocks, pending dynamic calls, latest token usage, and cancellation state.
- `PendingToolCall`: app-server JSON-RPC request ID, Codex call ID, Claude tool-use ID,
  tool name, thread/turn IDs, and resolution state. Tool arguments remain only in the
  active downstream response and are never persisted or logged.
- Codex rollout history is the source of truth for model context. The registry is only
  a private content-blind index from Claude lineage to Codex thread/turn IDs.
- A pending tool-result ID is authoritative. Otherwise a request may continue a thread
  only when its scope hash matches and its prior transcript hashes exactly match the
  record. Divergence creates a new independent thread seeded from typed history.
- One `ThreadRecord` may have at most one active Codex turn. Different parent/subagent
  roots may run concurrently through the shared app-server child.

### Phase 3, Round 1

#### Dynamic-tool batching

- Question: How should Claudex determine when a parallel tool batch is complete?
- Chosen: Raw Responses events.
- Rationale: Enable app-server's raw Responses item notifications and use completed
  function-call items to establish the expected dynamic-call batch before ending the
  Anthropic SSE response. This avoids a timing heuristic but accepts an explicitly
  internal app-server event surface in addition to experimental dynamic tools.

#### App-server crash

- Question: What should happen when app-server dies during an active or suspended turn?
- Chosen: Stop Claudex.
- Rationale: Treat the supervised child as a required part of the gateway. Any unexpected
  child exit terminates Claudex rather than replaying effects or continuing only native
  Claude routes. The process supervisor is responsible for restarting the service.

#### Unresolved tool timeout

- Question: How long may a Claude-owned dynamic tool suspend a Codex turn?
- Chosen: Two hours.
- Rationale: After two idle hours, interrupt the turn and mark the root for typed-history
  reseeding. This bounds abandoned turns while allowing long builds and background
  subagents.

### Phase 3, Round 2

- The first question submission returned no selections and authorized no decisions. The
  round was repeated rather than interpreting an empty response as consent.

#### Wire types

- Chosen: Narrow validated types.
- Rationale: Define and runtime-validate only the JSON-RPC methods and notifications
  Claudex consumes. Unknown or malformed state-bearing messages fail the transport
  loudly. This avoids committing the full generated app-server schema.

#### Downstream cancellation

- Chosen: Interrupt and roll back.
- Rationale: Send `turn/interrupt`, discard uncompleted deltas and pending calls, and
  retain only the last completed turn in the registry. Later requests reseed any partial
  Claude-visible history.

#### Concurrency

- Chosen: Unlimited.
- Rationale: Claudex imposes no adapter-level active-turn cap. App-server and upstream
  limits remain authoritative. Memory and pending RPC state are therefore not bounded
  by a turn count; the two-hour pending-tool timeout and 256-root registry limit remain.

### Phase 4, Round 1

#### Codex state home

- Chosen: Existing `CODEX_HOME`.
- Rationale: App-server reads the user's existing Codex auth and persists native rollouts
  there. Threads use `threadSource: "claudex"`. Credentials are never copied or linked
  into a second state directory.

#### Codex auth ownership

- Chosen: App-server owns auth.
- Rationale: Remove Claudex's direct Codex token parser, refresh client, OAuth discovery,
  and auth-file writes. The bundled Codex runtime exclusively reads and refreshes Codex
  credentials. Native Claude credential handling remains unchanged.

#### Transport cutover

- Chosen: Hard app-server cutover.
- Rationale: Remove the direct GPT Responses transport and keep one context/tool state
  model. There is no runtime or automatic fallback; Git/deployment rollback is the
  recovery path for protocol regressions.

### Phase 4, Round 2

#### Corrupted registry

- Chosen: Quarantine and reseed.
- Rationale: Atomically move malformed state aside with private permissions, log only a
  content-free warning, and start with an empty registry. The next request seeds typed
  history rather than taking the gateway down for recoverable index damage.

#### Startup readiness

- Chosen: Initialized auth check.
- Rationale: Spawn the bundled child, complete JSON-RPC initialization, and confirm
  `account/read` before opening the HTTP listener. Health never reports ready while the
  required GPT transport is unavailable.

#### Live acceptance

- Chosen: Parent, tools, subagents, and restart.
- Rationale: A real Claude Code TTY must prove plain follow-up context, a dynamic-tool
  continuation, two parallel subagents, token/cache logs, and persisted resume after a
  Claudex process restart. Protocol probes and unit tests are necessary but insufficient.

## Risk Experiment: Dynamic-Tool Batch Ordering

- Riskiest assumption: completed raw Responses function-call items identify the entire
  dynamic-tool batch before app-server waits for client tool results.
- Experiment: A real app-server thread exposed two dynamic tools, requested both in
  parallel, enabled raw events, and withheld client responses while recording only event
  types and tool names.
- Result: app-server emitted `item/tool/call` for the first dynamic tool before any
  matching raw function-call item, then blocked waiting for its response. Waiting for a
  raw batch deadlocked.
- Source confirmation: Codex's `DynamicToolHandler` inherits
  `supports_parallel_tool_calls() = false`. The tool runtime serializes handlers that do
  not opt into parallel execution.
- Consequence: The selected raw-event batching contract is not implementable against
  pinned Codex `0.144.x`. It must be replaced explicitly. Parallel Claude subagents are
  unaffected because they own separate app-server turns; only multiple dynamic tools
  within one turn are serialized.

### Phase 5, Tool-Ordering Conflict

- Question: Resolve app-server's enforced serialization of dynamic tools.
- Initial selection: Keep Responses for tools.
- Conflict: Claude Code includes its tool definitions on essentially every main request,
  before anyone knows whether the model will invoke a tool. Routing by tool presence
  therefore keeps almost every main turn on Responses and leaves app-server handling
  only zero-tool auxiliary calls. Switching only after app-server emits a tool call would
  require replaying a partially executed turn through a different context engine, with
  duplicate-output/effect risk. This choice conflicts with and functionally defeats the
  earlier hard app-server cutover.
- Correction: The user reported clicking the wrong answer. The first replacement
  selection was not recorded, and the question was re-asked.
- Initial resolution: Accept serialized tools. The user then explicitly reopened this
  decision to investigate Codex's shipped multi-tool execution path.

### Phase 5, Codex Multi-Tool Investigation

- Codex's shipped multi-tool surface is a code-mode `exec` custom tool. A real probe
  produced arbitrary JavaScript equivalent to
  `Promise.all([tools.alpha({}), tools.beta({})])`.
- App-server does not expose the nested code-mode calls before dispatch. It emitted the
  first dynamic RPC, waited for its result, and only then emitted the second. Parsing the
  raw JavaScript in Claudex would require an unsafe ad hoc JavaScript interpreter or AST
  contract and is rejected.
- A second real probe registered one synthetic dynamic `claude_parallel` tool with a
  structured `calls` array. Codex's shipped `exec` called that tool exactly once with
  both child names and arguments. App-server emitted one structured
  `item/tool/call`; after its response, the same Codex turn completed normally.
- Viable bridge: instruct Codex's shipped `exec` multi-tool path to call
  `claude_parallel` once for independent client calls. Claudex expands that one dynamic
  call into multiple Anthropic `tool_use` blocks, Claude Code executes them in parallel,
  and Claudex aggregates their results into the one pending app-server response.
- Direct single dynamic calls remain supported. If the model bypasses the batch tool,
  app-server serializes them. The bridge improves the intended parallel path without
  pretending the pinned runtime itself changed.
- Chosen: Use `claude_parallel`.
- Rationale: The live structured-batch probe preserved Claude-side parallelism without
  parsing arbitrary code, retaining Responses fallback, or maintaining a Codex fork.

## Decision

Replace the direct GPT Responses bridge with one supervised
`@openai/codex@0.144.5` app-server sidecar using stdio JSON-RPC. Claude Code remains the
agent and executes every client-defined tool. Codex executes only hosted tools explicitly
present in the Anthropic request. GPT conversations use persistent Codex threads selected
through a private hashed-lineage registry; normal Claude subagents own independent
threads. Dynamic tool calls suspend one Codex turn across successive Anthropic Messages
requests. Independent calls use the proven `claude_parallel` aggregate bridge.

## Process And Storage

- One app-server child starts before the HTTP listener and must complete `initialize` and
  `account/read`. Unexpected child exit terminates Claudex.
- The child uses the existing `CODEX_HOME`, existing Codex auth, analytics disabled, and
  `threadSource: "claudex"`. Claudex no longer reads or refreshes Codex credentials.
- The exact `@openai/codex` package supplies the runtime. Development resolves its native
  executable from the dependency; builds place the matching native executable beside the
  compiled Claudex binary. No PATH lookup is used.
- The registry lives under `~/.claudex` with schema version, a private HMAC key, hashed
  lineage, Codex IDs, and timestamps. Files and its directory retain `0600`/`0700`
  permissions and atomic writes.
- Registry mappings expire after 30 idle days and are capped at 256 roots. Malformed
  state is quarantined privately and rebuilt from typed Claude history.

## Request Lifecycle

1. Parse and validate the Anthropic request. Native Claude models retain the current
   pass-through route.
2. Hash the model, Claude system instructions, tool definitions, metadata bucket, and
   ordered transcript items. Resolve pending tool results first, then an exact prior
   lineage, otherwise create a new thread.
3. New/reseeded threads replace Codex base instructions with Claude's system text,
   disable project-document loading and every unrequested Codex tool, register Claude
   function tools plus `claude_parallel` as dynamic tools, and inject typed prior
   history. The tool instruction tells Codex's shipped `exec` to use
   `claude_parallel` once for two or more independent Claude tools.
4. Start only the current user input as a Codex turn. Stream reasoning, text, hosted-tool
   items, usage, and errors into Anthropic SSE.
5. On a direct `item/tool/call`, emit one Anthropic `tool_use` and `message_stop` while
   leaving the JSON-RPC request pending. On a confirmed `claude_parallel` call, emit each
   validated child as a separate tool block in the same Anthropic response and retain
   their mapping to the one pending JSON-RPC request.
6. The next matching `tool_result` request resolves a direct call. A parallel response
   must contain every expected child result; Claudex combines ordered labeled text/image
   content and per-child error status into the one app-server dynamic response.
7. On completion, append hashes of the emitted assistant response and persist the
   completed turn ID. On downstream cancellation, interrupt and retain only the last
   completed turn. Pending tools time out after two idle hours and force reseeding.

## Error Contract

- Anthropic validation/capability errors remain HTTP 400 `invalid_request_error`.
- App-server JSON-RPC errors and upstream model failures map to sanitized Anthropic API
  errors. No JSON-RPC payload, prompt, tool argument, raw identifier, or credential enters
  an error response or runtime log.
- Malformed state-bearing app-server messages are fatal to the required child transport
  and therefore stop Claudex. Unknown non-state notifications may be ignored only when
  explicitly classified as irrelevant.
- Visible output and tool calls are never replayed. There is no automatic or per-request
  Responses fallback.

## Logging

- Keep the current local one-line JSON events and add child lifecycle, thread
  start/resume/reseed, turn ID hashes, dynamic-tool suspend/resume/timeout, and
  app-server token-usage fields.
- Log only salted/HMAC-shortened identifiers and counts. Never log raw prompts, tools,
  arguments, results, credentials, OAuth IDs, metadata values, or Codex rollout paths.

## Rejected Alternatives

- High-level `@openai/codex-sdk`: it drives completed `codex exec` agent turns and does
  not expose app-server's suspended dynamic-tool protocol.
- Installed Codex CLI: version drift and an undeclared runtime dependency.
- Metadata-only identity: the live topology probe showed parent and parallel subagents
  share the same `metadata.user_id`.
- Parent-thread forks for ordinary subagents: current Claude Code starts them with fresh
  isolated context.
- Raw-event dynamic-tool batching: the live experiment deadlocked, and pinned Codex
  serializes dynamic tool handlers.
- Responses fallback: Claude includes tools on almost every main request, so fallback
  routing would defeat the cutover or replay a partial turn.
- Custom Codex fork: parallel dynamic tools do not justify permanent Rust/platform
  maintenance.
- Parsing code-mode JavaScript: the shipped multi-tool accepts arbitrary code, not a
  stable child-call envelope.
- Automatic replay after visible output: duplicate text and tool-effect risk.

## Consequences

- Persistent app-server threads stop resending the entire Claude transcript on ordinary
  follow-ups and retain model context across Claudex restarts.
- Typed history seeding still pays a one-time input cost for first migration, compaction,
  expired mappings, corrupted state, and fresh subagents.
- Direct dynamic tools execute serially within one Codex turn. The synthetic batch path
  restores Claude-side parallel execution for model-selected independent calls without
  changing Codex.
- App-server dynamic tools and history injection are experimental, and selected raw
  app-server internals are no longer required for batching. Exact pinning, runtime
  validation, and live acceptance are release requirements.
- An app-server crash stops native Claude routing too because the user chose one required
  process boundary over partial degraded operation.

## Verification

- Focused unit tests cover JSON-RPC framing/validation, lineage and subagent isolation,
  registry persistence/pruning/quarantine, typed history, direct and parallel tool
  continuation, cancellation, timeout, usage mapping, and redaction.
- A deterministic fake app-server covers process startup, protocol errors, unexpected
  exit, and interleaved threads without adding an integration-test suite.
- Full repository format, typecheck, lint, unit test, build, and diff checks pass.
- A real Claude Code TTY proves plain parent follow-up, client tool continuation, two
  parallel subagents, runtime token/cache logging, and resume after Claudex restart.
- The verification record captures observed counts and markers without prompts,
  credentials, or raw identifiers.

## Open Risks

- Experimental app-server methods can change despite the exact package pin. Upgrade is a
  deliberate protocol migration, never a floating dependency update.
- The Anthropic boundary has no documented conversation ID. Hashed transcript lineage is
  correctness-oriented but requires careful handling of identical concurrent roots,
  compaction, and abandoned requests.
- Empty-input continuation after typed tool-result recovery must be proven against the
  pinned runtime; if unsupported, a tool-suspended crash cannot recover invisibly.
- Provider-hosted tool parity depends on the app-server item surface and must fail
  explicitly where no lossless Anthropic mapping exists.
