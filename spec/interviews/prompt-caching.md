# Prompt Caching

Date: 2026-07-16

## Grounding

- Claudex translates Anthropic Messages requests into streaming Codex Responses
  requests at `https://chatgpt.com/backend-api/codex/responses`.
- The current translated request emits no `prompt_cache_key`,
  `prompt_cache_options`, or `prompt_cache_retention`.
- The pinned OpenAI SDK types expose `prompt_cache_key` and
  `prompt_cache_options: { mode: 'implicit' | 'explicit'; ttl: '30m' }`.
- Claude Code supplies Anthropic `cache_control` markers, currently including
  `system[1].cache_control`; Claudex presently rejects most of those markers and
  has begun accepting the system form without using it upstream.
- The private Codex route is not the public OpenAI API, so live request evidence
  is required before treating the SDK type surface as supported behavior.

## Planned phases

1. Intent: define observable cache behavior, scope, and non-goals.
2. Mapping: decide key identity, breakpoint translation, and retention.
3. Delivery: define errors, tests, live proof, and documentation updates.
4. Final confirmation before implementation.

## Decisions

### Phase 1: Intent

- Question: What should Claudex cache across requests?
- Chosen option: Stable prefix.
- Rationale: Cache repeated system prompt and stable tool definitions while
  excluding mutable conversation turns, maximizing reuse without coupling cache
  identity to chat history.

### Phase 2: Mapping

- Question: How should Claudex derive the Codex `prompt_cache_key`?
- Chosen option: Deterministic digest.
- Rationale: Hash model, translated instructions, and tool definitions into a
  non-reversible key so prompt or tool changes cannot collide.
- Question: What retention policy should the first implementation request?
- Chosen option: Default implicit.
- Rationale: Enable implicit caching without adding an explicit TTL, minimizing
  private-route request surface while leaving cache lifetime backend-dependent.

### Phase 3: Delivery

- Question: If the private Codex route rejects cache fields, what should Claudex
  do?
- Chosen option: Fail explicitly.
- Rationale: Cache support is a required contract rather than a best-effort
  optimization, so incompatible backend behavior must be visible.
- Question: What evidence establishes that caching is active?
- Chosen option: Live usage plus request capture.
- Rationale: Prove emitted fields with a redacted capture, then run repeated real
  Codex turns and record cached-token usage when the route exposes it.

## Decision summary

Claudex will actively request implicit Codex prompt caching for a stable prefix.
It will derive `prompt_cache_key` from a deterministic non-reversible digest of
the resolved model, translated instructions, and translated tool definitions.
It will not forward Anthropic `cache_control` as explicit Codex breakpoints in the
first pass. The request will use implicit cache mode with no explicit TTL. If the
private route rejects the cache fields, Claudex will fail explicitly rather than
silently retrying uncached. Verification must include request-shape capture,
private-route acceptance, and repeated-turn cache usage where exposed.

## Rejected alternatives and risks

- Whole-request cache identity was rejected because mutable conversation history
  would destroy reuse.
- A fixed key was rejected because different system prompts and tool schemas could
  collide.
- Client metadata identity was rejected because it is absent or unstable and the
  metadata field is not supported upstream.
- Explicit 30-minute and 24-hour retention were rejected because the private route
  contract is not established and retention is a separate policy decision.
- Retry-without-cache was rejected because it would make the requested feature
  silently disappear during backend drift.

Open risk: the private route may accept the SDK-shaped fields but not honor them,
or may reject `prompt_cache_key`/implicit mode despite the public SDK types. The
cheapest falsifying experiment is a redacted request capture against the live
route followed by two identical-prefix turns and inspection of returned usage.
