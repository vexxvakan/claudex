# Claudex Source Architecture Design

**Date:** 2026-07-19
**Status:** Approved; implementation in progress

## Context

Claudex is an Anthropic Messages-compatible gateway backed by a persistent Codex app-server transport. Its current flat `src/` layout makes protocol boundaries harder to see, and several production and test files have grown broad enough to mix unrelated responsibilities. This refactor will make module ownership explicit, split long functions and test suites along behavioral boundaries, and standardize module-level functions as `const` arrow functions without changing runtime or SDK-facing behavior.

The outcome must preserve Anthropic Messages request/response and SSE correctness, Codex app-server lifetime and replay semantics, logging fields, status codes, error shapes, model discovery, token counting, and existing command-line behavior.

## Goals

1. Replace the flat source layout with domain-first directories and one-way dependency boundaries.
2. Split long production functions into focused modules with narrow interfaces.
3. Split large test files by behavior while sharing only genuinely reusable fixtures.
4. Convert module-level function declarations in `src/**/*.ts` and `scripts/**/*.ts` to `const` arrow functions.
5. Run a disposable spike of `json-rpc-2.0@1.7.1` and adopt it only if it materially deletes local protocol code without weakening correctness.
6. Execute the implementation through the Claude Code harness's ultracode workflow orchestration, never by launching nested Claude Code CLI processes.

## Non-goals

- No Anthropic or Codex protocol behavior changes.
- No public API redesign merely to improve file layout.
- No arbitrary maximum file-length rule.
- No barrel files that conceal dependency direction.
- No dependency upgrades or new packages beyond the approved JSON-RPC spike.
- No conversion of class constructors, class methods, interface signatures, or callback syntax solely for style uniformity.
- No changes to user-owned or unrelated dirty worktree content.

## Target architecture

```text
generated/
  app-server/                   # exact pinned Codex protocol bindings

src/
  main.ts

  gateway/
    server.ts
    routing.ts
    models.ts

  anthropic/
    request.ts
    client.ts
    credentials.ts
    token-count.ts

  codex/
    app-server/
      client.ts
      executable.ts
      diagnostics.ts
    bridge/
      bridge.ts
      history.ts
      message-stream.ts
      events.ts
    tools/
      specs.ts
      bridge.ts
    translate/
      request.ts
      content.ts
      reasoning.ts
    lineage.ts
    models.ts
    usage.ts

  runtime/
    config.ts
    log.ts
    private-file.ts

  shared/
    result.ts
    value.ts
```

### Dependency direction

Dependencies flow in one direction:

```text
shared -> runtime -> anthropic/codex -> gateway -> main
```

- `shared/` contains provider-neutral primitives with no imports from higher layers.
- `runtime/` owns process configuration, logging, and private-file mechanics.
- `anthropic/` owns the external Messages-compatible boundary and direct Claude client concerns.
- `codex/` owns Codex discovery, translation, app-server transport, thread history, tools, usage, and event adaptation.
- `gateway/` composes providers into HTTP routes and responses.
- `main.ts` remains the composition root.
- Provider modules must not import `gateway/`.
- Direct file imports remain explicit; no index/barrel modules are added.

## Production module splits

### Gateway

The current server responsibilities will be separated as follows:

- `gateway/server.ts`: server lifecycle, request context, top-level error boundary, and response dispatch.
- `gateway/routing.ts`: route matching, authentication gates, and provider selection.
- `gateway/models.ts`: model-list response construction and model capability presentation.

HTTP status codes, headers, error envelopes, request logging fields, SSE ordering, and provider-selection behavior remain characterization-tested.

### Anthropic boundary

- `anthropic/request.ts`: parse and validate Messages and token-count requests.
- `anthropic/client.ts`: direct Claude request execution used by native Claude and Claude web-search paths.
- `anthropic/credentials.ts`: credential discovery and refresh behavior.
- `anthropic/token-count.ts`: token count translation and rough fallback estimation where already required.

The gateway continues to accept the same Anthropic-compatible request shapes and omit boundary-only fields upstream as it does today.

### Codex app-server and bridge

- `codex/app-server/client.ts`: process ownership, JSONL transport, request correlation, inbound server requests, notifications, and pending-request rejection.
- `codex/app-server/executable.ts`: executable discovery and launch arguments.
- `codex/app-server/diagnostics.ts`: stderr capture and bounded diagnostic reporting.
- `codex/bridge/bridge.ts`: high-level message creation and thread orchestration.
- `codex/bridge/history.ts`: history comparison, replay boundaries, and thread reuse decisions.
- `codex/bridge/message-stream.ts`: event-to-Anthropic SSE adaptation and terminal stream behavior.
- `codex/bridge/events.ts`: typed event normalization and bridge-facing event helpers.

The persistent process/thread mapping remains intact. Completed text, tool calls, and reasoning are never replayed without the existing explicit replay boundary.

The app-server client is composed from closure-based factories with lexical state and
returned arrow functions; it does not introduce a replacement class, handwritten
protocol adapter, method map, or response registry. Generated request and event
unions under `generated/app-server/` are the compile-time protocol authority, while
focused decoders retain runtime validation. Responses remain `unknown` until decoded
because the official TypeScript generator does not export request-to-response
associations. The binding tree is ignored install output regenerated by the root
`prepare` lifecycle from the exact pinned Codex executable; the runtime model catalog
remains committed beside `codex/app-server/catalog.ts`.

The bridge split replaces `CodexBridge` with `createCodexBridge(...)` only after its
history, event, message-stream, and tool responsibilities have been extracted.
`Segment` becomes `createMessageStream(...)` in the same wave. Converting either
class before those splits would merely move hidden state into an oversized closure.
This split is a required phase of the same implementation plan as the generated
app-server bindings; it is not deferred to a later project. The implementation is
complete only after the `Connection`, `CodexBridge`, and `Segment` class declarations
and their temporary facades have been deleted.

### Codex translation and tools

- `codex/translate/request.ts`: Anthropic request to Codex turn configuration.
- `codex/translate/content.ts`: text, image, document, and tool-result content translation.
- `codex/translate/reasoning.ts`: reasoning/thinking configuration and event mapping.
- `codex/tools/specs.ts`: tool definition conversion and deferred/hosted tool classification.
- `codex/tools/bridge.ts`: dynamic tool request/result lifecycle.

### Runtime and shared utilities

Small utilities move before their consumers so import changes can proceed in dependency order:

- `shared/result.ts`, `shared/value.ts`
- `runtime/config.ts`, `runtime/log.ts`, `runtime/private-file.ts`
- `codex/lineage.ts`, `codex/models.ts`, `codex/usage.ts`

Utilities are not split further unless they currently mix distinct responsibilities; moving a short cohesive file is enough.

## Test architecture

Tests will remain colocated with the module or behavior they verify. Large suites will split by observable contract rather than by arbitrary line count.

Representative splits:

- Codex bridge tests:
  - stream and turn lifecycle
  - tool continuation
  - history and replay
  - cancellation and process lifecycle
- Dynamic tools:
  - tool specification conversion
  - bridge request/result lifecycle
- App-server:
  - executable discovery
  - diagnostic stderr handling
  - JSONL connection and request correlation
- Translation:
  - request configuration
  - content conversion
  - reasoning/thinking mapping
- Gateway:
  - routing/provider selection
  - model listing
  - HTTP/SSE response behavior

Reusable test support may live under `codex/test-support/`, limited to established fixtures such as a fake app-server, request builders, and response-event builders. Test support must not reproduce production logic.

Before moving or splitting production code, characterization tests will pin behavior that is currently implicit: routing, headers, SSE event order, replay/thread reuse, tool continuation, process exit handling, and error envelopes.

## Arrow-function convention

All module-level function declarations in `src/**/*.ts` and `scripts/**/*.ts` will become `const` arrow functions, including exported functions:

```ts
export const parseRequest = (input: unknown): Result<Request> => {
	// ...
}
```

The migration does not change:

- class constructors or class methods,
- interface/type method signatures,
- inline callbacks already expressed idiomatically,
- runtime behavior solely to enable stylistic uniformity.

Because arrow constants are not hoisted, declarations will be reordered within a module or dependency helpers will be extracted so every symbol is initialized before use. Conversion occurs incrementally alongside module moves, with focused type-check and tests after each batch. A final source scan must find no prohibited module-level `function` declarations.

New Codex app-server and bridge modules use functional factory boundaries rather than
new application classes. This does not ban standard-library classes such as `Map`,
`Response`, or `ReadableStream`, and it does not require unrelated classes to be
mechanically rewritten outside their approved module split.

## JSON-RPC package spike

The only dependency candidate in scope is `json-rpc-2.0@1.7.1`. The spike is disposable and precedes architectural dependence on the package.

The package is adopted only if a small branch or isolated worktree proves all of the following against the current app-server contract:

1. Bidirectional JSON-RPC requests and responses work.
2. Notifications and inbound server requests are supported.
3. IDs and request correlation preserve current behavior.
4. Ordered JSONL framing remains under Claudex control.
5. Unknown methods receive the correct error response.
6. All pending requests reject deterministically when the child process exits.
7. Bun, ESM, and TypeScript compatibility pass.
8. Existing app-server and bridge tests remain green.
9. The resulting implementation removes meaningful local protocol machinery rather than wrapping it.

If any criterion fails, the spike is discarded, no dependency is added, and the local transport is reorganized without semantic changes. No other package replacement is in scope for this refactor.

## Implementation sequence

The work proceeds in dependency-aware waves:

1. Add or strengthen characterization tests for protocol-critical behavior.
2. Run and decide the JSON-RPC spike.
3. Move `shared/` and `runtime/` modules.
4. Move and split the Anthropic boundary.
5. Move Codex lineage, models, usage, translation, tools, and app-server support.
6. Split bridge history, events, and message streaming.
7. Split gateway routing, model presentation, and server composition.
8. Split large tests and consolidate only proven reusable fixtures.
9. Finish module-level arrow conversion in remaining source and scripts.
10. Update imports, build entry points, and documentation; run full verification and live protocol probes.

Every move is a semantic-preserving refactor. Focused tests run after each module batch so failures remain attributable.

## Ultracode workflow execution

Implementation will be driven by a deterministic dynamic `Workflow` in this Claude Code session. It must not invoke `claude`, `codex`, or any nested agent CLI through Bash.

The workflow will expose these phases:

1. **Baseline** — verify the current integration state and protocol characterizations.
2. **Spike** — evaluate `json-rpc-2.0` and emit an adopt/reject decision with evidence.
3. **Foundations** — move shared/runtime modules.
4. **Providers** — migrate independent Anthropic and Codex subdomains in dependency waves.
5. **Bridge** — integrate history, events, streaming, and app-server transport.
6. **Gateway** — integrate routing, models, server composition, and entry points.
7. **Verify** — focused tests, full gates, and live listener probes.
8. **Review** — independent adversarial review of protocol correctness, dependency direction, and missed declarations.

Parallel mutation is allowed only for exclusive path sets. Mutating agents use isolated worktrees and return a commit identifier plus verification evidence. The coordinator integrates commits in dependency order and reruns the relevant gate after every wave. Read-only review and discovery agents may run concurrently without isolation. Pipeline execution is preferred; barriers are used only where a downstream phase requires all prior results, such as the package decision or integration verification.

Before starting the workflow, the implementation plan must establish an integration baseline containing the already-approved dirty source changes. This prevents isolated worktrees from silently branching without current work. The workflow must never overwrite or absorb unrelated user-owned changes.

## Error handling and compatibility invariants

The refactor preserves:

- Anthropic-compatible JSON error envelopes and status codes.
- Authentication via Bearer token and `x-api-key`.
- Request logging names and field meanings.
- Hop-by-hop downstream header filtering.
- Streaming event order and terminal event behavior.
- Tool-use IDs, result correlation, and dynamic tool continuation.
- App-server request IDs, notifications, child-process lifecycle, and pending rejection.
- Thread history comparison and explicit replay boundaries.
- Model discovery, aliases, capability presentation, and context suffix handling.
- Usage accounting and token-count response shape.
- Credential discovery without exposing secrets.

When a behavior is unclear, existing tests and observed runtime behavior define the baseline; the refactor does not invent a new policy.

## Verification

### Per-wave gates

Run the narrow test file(s) and type checks covering each moved module before integration. For the JSON-RPC spike, run the existing app-server transport tests against both the baseline and candidate implementation before deciding.

### Full repository gates

```bash
bun run fmt
bun run fmt:check
bun run check
bun run lint
bun test
bun run build
git diff --check
```

### Structural checks

- Confirm imports follow the documented dependency direction.
- Confirm no barrel files were introduced.
- Scan `src/**/*.ts` and `scripts/**/*.ts` for prohibited module-level `function` declarations.
- Confirm no custom `Connection`, `CodexBridge`, or `Segment` class declarations or
  class-backed compatibility facades remain.
- Confirm test files are split by behavior and shared fixtures do not contain production logic.
- Confirm any adopted dependency passes the spike criteria and deletes meaningful local code.

### Live protocol proof

Start the gateway on an isolated port, then verify:

1. health endpoint,
2. model listing,
3. non-streaming `/v1/messages`,
4. raw SSE `/v1/messages` event order and terminal event,
5. tool continuation on the Codex-backed path,
6. usage endpoint accounting,
7. clean process shutdown.

Stop the isolated listener afterward. A direct gateway probe is required; unit tests alone do not establish runtime protocol correctness.
