# Full Protocol Translation

Date: 2026-07-16

## Grounding

- Claudex exposes Anthropic Messages over HTTP/SSE and sends OpenAI Responses requests
  to the private Codex subscription endpoint.
- `@anthropic-ai/sdk@0.111.0` and `openai@6.47.0` are exact-pinned dependencies and
  are the compile-time schema authorities.
- Incoming HTTP and SSE data remains untrusted and requires runtime validation; SDK
  TypeScript declarations are not runtime validators.
- The current implementation accepts only a subset of Anthropic content blocks and
  tools, emits only text, thinking, and client tool-use output, and ignores unknown
  OpenAI events.
- `docs/architecture.md` currently excludes file uploads and provider-hosted tools.
  The requested full-fidelity layer supersedes that narrow-contract premise.
- Anthropic and OpenAI expose constructs without exact counterparts. The design must
  distinguish faithful translation, explicit emulation, and terminal capability
  errors; it may not silently discard semantics.
- The private Codex Responses endpoint can reject fields supported by the public
  OpenAI SDK, so SDK validity alone does not prove backend capability.
- Existing unrelated dirty worktree changes must be preserved.

## Planned Phases

1. Problem and constraints: translation direction, fidelity definition, and evolution.
2. Protocol model: canonical ownership, capability matrix, and invariants.
3. Contracts: validation, errors, streaming, and caller-visible behavior.
4. Risks and alternatives: private-endpoint probing, rollback, and verification.
5. Final confirmation, followed immediately by implementation.

## Decisions

- Use the full architecture interview before implementation.
- Public direction: keep Claudex as the focused gateway:
  `Anthropic.MessageCreateParams -> OpenAI.ResponseCreateParamsStreaming` and
  `OpenAI.ResponseStreamEvent -> Anthropic.RawMessageStreamEvent`. Do not build an
  unused bidirectional conversion library.
- SDK evolution: permit additive SDK upgrades and classify newly encountered variants
  at runtime as unknown capabilities rather than blocking every upgrade with an
  exhaustive compile-time matrix.
- Partial mappings: implement them only when the Anthropic client observes equivalent
  meaning and lifecycle. Return a typed capability error rather than substituting
  semantics.
- Runtime validation: perform shallow boundary checks, then use the SDK request types
  directly instead of recreating complete handwritten validators.
- Backend evidence: run the full live Codex subscription probe suite, including hosted
  tools, accepting subscription usage and external tool activity for this assessment.
- Implementation scope: implement every mapping proven by the SDK matrix and live
  Codex probes in this change. This includes files, images, structured output, generic
  functions, current web search, server tool search, full success/failure streaming,
  complete response mapping where source data exists, and early errors for known
  unsupported capabilities.
- Reasoning lineage: serialize the SDK-owned OpenAI reasoning item into a
  Claudex-owned opaque Anthropic thinking signature and reconstruct it when that
  thinking block returns in later message history.
- Capability errors: reject unsupported or semantically lossy Anthropic capabilities
  locally with an Anthropic-style `invalid_request_error`, HTTP 400, and a stable
  SDK-shaped field path identifying the unsupported capability.

## Open Questions

- Fidelity policy is not yet decided. The initial question assumed the private Codex
  endpoint remains the upstream. The user challenged that premise and asked why
  Claudex does not call the public OpenAI Responses API with the Codex authentication
  token as a bearer credential, which they consider cleaner.
- Upstream selection is unanswered. Codex OAuth credentials authenticate the ChatGPT
  subscription backend, while the separately billed public OpenAI API requires
  API-platform credentials. The first upstream-selection prompt returned `{}` and is
  not treated as consent.
- A supplied claim that a ChatGPT `__Secure-next-auth.session-token` cookie can be
  used against `https://api.openai.com/v1` was checked against official OpenAI
  documentation and rejected. The public API accepts API keys or workload-identity
  access tokens; browser session cookies are not API credentials.
- The user correctly challenged the broader claim that Codex OAuth is confined to the
  Codex CLI. OpenClaw documents Codex OAuth as supported for external tools. Its
  implementation routes subscription credentials through the Codex Responses backend,
  while API-key credentials use the direct public OpenAI API. This matches Claudex's
  current transport architecture.

## Interview Log

### Round 1

- Translation direction: `Gateway direction`.
  Rationale: focused current product surface rather than an unused reverse library.
- No-counterpart policy: unanswered because the endpoint/authentication premise was
  challenged.
  User response verbatim: "what private codex endpoint? Why are we not using the OpenAI
  API provider with the codex auth token as bearer? I think thats the much cleaner
  approach than routing something through codex no?"
- Schema evolution: `Unknown capability error`.
  Rationale: allow SDK evolution while classifying new variants explicitly at runtime.

### Endpoint Clarification

- Current code already uses the OpenAI SDK, configured with
  `https://chatgpt.com/backend-api/codex` and the Codex OAuth access token plus
  `chatgpt-account-id`.
- The public OpenAI API is separately billed from ChatGPT subscriptions. Switching the
  SDK base URL would therefore require an API-platform credential rather than reusing
  the Codex OAuth token.
- Upstream-selection response: `{}`. No decision recorded.
- A repeated upstream-selection prompt also returned `{}`. No decision recorded.
- User supplied external instructions proposing a ChatGPT browser session cookie as
  the public API bearer token. The `Authorization: Bearer` header form and public API
  base URL were correct, but the credential claim was not. OpenAI documents API keys
  and workload-identity tokens for API authentication and separate billing between
  ChatGPT and the API platform.
- User response verbatim: "My brother in christ, we do have the codex auth token in
  /root/.codex/ and the docs clearly say that you can add this as login to use in for
  example openclaw or opencode so it has to work."
- Follow-up verification found that OpenClaw explicitly supports external Codex OAuth
  reuse. OpenClaw distinguishes the Codex Responses backend used for subscription
  credentials from the direct OpenAI API used for API-key credentials.

### Round 2

- Route lock: not yet decided.
  User response verbatim: "what external tool route? Explain our current setup first."
- Capability-gap policy: deferred until an evidence-backed feature matrix exists.
  User response verbatim: "Please create a matrix of all features with a mapping on
  both sdk so we can see exactly what is unsupported because right now the claudex
  translation works really well inside claude code already."

## Current Data Flow

1. Claude Code sends Anthropic `POST /v1/messages` requests to local Claudex.
2. Claudex validates its local bearer token and resolves the requested model route.
3. Native Claude routes are forwarded through the Anthropic SDK with Claude
   credentials.
4. Gateway GPT routes are parsed as Anthropic Messages, translated to OpenAI Responses
   input, and sent through the OpenAI SDK to
   `https://chatgpt.com/backend-api/codex/responses`.
5. The GPT route uses the access token and account ID from `/root/.codex/auth.json`,
   with OAuth refresh and one retry after a 401.
6. OpenAI Responses SSE events are accumulated and emitted as Anthropic Messages SSE
   events to Claude Code.

The earlier phrase "external-tool route" referred to steps 4 and 5: reuse of Codex
OAuth by a non-Codex application against the Codex Responses backend.

## Capability Matrix

Sources: the installed declaration files for `@anthropic-ai/sdk@0.111.0` and
`openai@6.47.0`, the current Claudex implementation, and recorded live verification.

Legend:

- `Exact`: direct semantic counterpart with only structural renaming.
- `Transform`: representable without intended semantic loss, but requires reshaping.
- `Partial`: a useful mapping exists but at least one documented semantic is absent.
- `None`: no faithful counterpart exists in the other SDK.
- `Probe`: the SDK mapping exists, but support on the Codex subscription backend has
  not been verified.
- `Verified`: exercised against the live Codex subscription backend.

### Anthropic Request Fields

| Anthropic field        | OpenAI Responses mapping                                            | SDK fidelity                            | Codex evidence                                                                                                    | Current Claudex                                                        |
| ---------------------- | ------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `model`                | `model` plus gateway alias resolution                               | Transform                               | Verified                                                                                                          | Supported                                                              |
| `max_tokens`           | `max_output_tokens`                                                 | Exact                                   | Verified rejected by Codex backend                                                                                | Validated, then silently omitted                                       |
| `messages`             | `input` items                                                       | Transform                               | Core variants verified                                                                                            | Five block types only                                                  |
| `system`               | `instructions` or developer/system input items                      | Transform                               | Text verified                                                                                                     | Text blocks flattened                                                  |
| `stream`               | upstream always uses `stream: true`; downstream selects JSON or SSE | Transform                               | Verified                                                                                                          | Supported                                                              |
| `temperature`          | `temperature`                                                       | Exact                                   | Rejected: `Unsupported parameter: temperature`                                                                    | Forwarded, causing upstream failure when present                       |
| `top_p`                | `top_p`                                                             | Exact                                   | Rejected: `Unsupported parameter: top_p`                                                                          | Forwarded, causing upstream failure when present                       |
| `top_k`                | no Responses field                                                  | None                                    | N/A                                                                                                               | Silently ignored                                                       |
| `stop_sequences`       | no current Responses create field                                   | None                                    | N/A                                                                                                               | Parsed, then silently omitted                                          |
| `metadata.user_id`     | `metadata`, `user`, or `safety_identifier`, depending intent        | Partial                                 | All three candidate fields rejected                                                                               | Parsed, then silently omitted                                          |
| `user_profile_id`      | no equivalent attribution contract                                  | None                                    | N/A                                                                                                               | Silently ignored                                                       |
| `service_tier`         | `service_tier`                                                      | Partial because enum meanings differ    | `default` accepted; `auto` rejected                                                                               | Parsed, then silently omitted                                          |
| `thinking`             | `reasoning` effort/summary plus history reasoning items             | Partial                                 | Effort and summary verified                                                                                       | Budget is heuristically converted to effort; display policy is ignored |
| `output_config.effort` | `reasoning.effort`                                                  | Transform (`max` -> `xhigh`)            | Verified                                                                                                          | Supported                                                              |
| `output_config.format` | `text.format` JSON schema                                           | Exact                                   | Accepted live                                                                                                     | Silently ignored                                                       |
| `tool_choice`          | `tool_choice` and `parallel_tool_calls`                             | Transform                               | Named strict function, `none`, and `parallel_tool_calls: false` accepted live                                     | `none` and `disable_parallel_tool_use` unsupported                     |
| `tools`                | `tools`                                                             | Family-specific                         | Generic function tools verified                                                                                   | Only generic client tools parsed                                       |
| `cache_control`        | content `prompt_cache_breakpoint` plus `prompt_cache_options`       | Partial: provider cache policies differ | Explicit options rejected; breakpoint rejected on GPT-5.6 Luna; `prompt_cache_key` accepted but is not equivalent | Silently ignored                                                       |
| `container`            | `code_interpreter.container` when code execution is selected        | Transform for code execution only       | Probe                                                                                                             | Silently ignored                                                       |
| `inference_geo`        | no Responses request equivalent                                     | None                                    | N/A                                                                                                               | Silently ignored                                                       |

Top-level unknown fields currently pass validation by being ignored. That is convenient,
but it is not full-fidelity behavior.

### Anthropic Message Content

| Anthropic `ContentBlockParam`            | OpenAI Responses counterpart                                                         | SDK fidelity                                                                               | Codex evidence                                             | Current Claudex                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------ |
| `text`                                   | `input_text`; assistant history uses `output_text`                                   | Transform                                                                                  | Verified, including multi-turn assistant history           | Supported                            |
| `image`                                  | `input_image` with URL or data URL                                                   | Transform                                                                                  | Accepted live                                              | Supported for user turns             |
| `document`                               | `input_file`; plain-text/content sources can expand to input content                 | Partial because Anthropic citation controls have no direct input-file equivalent           | Inline text file accepted live                             | Rejected                             |
| `search_result`                          | no first-class input search-result item                                              | None without text emulation                                                                | N/A                                                        | Rejected                             |
| `thinking`                               | `ResponseReasoningItem` history                                                      | Partial: Anthropic signatures and OpenAI encrypted reasoning lineage are provider-specific | Reasoning output verified; round-trip lineage not verified | Flattened to assistant output text   |
| `redacted_thinking`                      | encrypted reasoning item is analogous but not interoperable                          | None without a Claudex-owned opaque envelope                                               | N/A                                                        | Rejected                             |
| `tool_use`                               | `function_call` for client tools                                                     | Exact for generic tools                                                                    | Verified                                                   | Supported                            |
| `tool_result`                            | `function_call_output` with text/image/file content                                  | Transform                                                                                  | Text tool results verified                                 | Content is flattened to text or JSON |
| `server_tool_use`                        | hosted-tool output items such as web search, code interpreter, shell, or tool search | Family-specific partial mapping                                                            | Probe                                                      | Rejected                             |
| `web_search_tool_result`                 | `web_search_call` result data                                                        | Partial: result and citation schemas differ                                                | Probe                                                      | Rejected                             |
| `web_fetch_tool_result`                  | web-search open/find results or generic tool output                                  | Partial                                                                                    | Probe                                                      | Rejected                             |
| `code_execution_tool_result`             | `code_interpreter_call` outputs                                                      | Transform for logs/images; encrypted stdout differs                                        | Probe                                                      | Rejected                             |
| `bash_code_execution_tool_result`        | local/function shell call output                                                     | Partial because execution ownership differs                                                | Probe                                                      | Rejected                             |
| `text_editor_code_execution_tool_result` | `apply_patch` or shell output                                                        | Partial                                                                                    | Probe                                                      | Rejected                             |
| `tool_search_tool_result`                | `tool_search` output/additional tools                                                | Transform                                                                                  | Probe                                                      | Rejected                             |
| `container_upload`                       | `input_file` and code-interpreter `file_ids`                                         | Transform                                                                                  | Probe                                                      | Rejected                             |
| `mid_conv_system`                        | developer/system message input                                                       | Transform                                                                                  | Probe                                                      | Rejected                             |

`tool_result.content` additionally permits text, image, search result, document, and
tool-reference blocks. OpenAI function outputs support text, image, and file content.
Search-result metadata and Anthropic tool references have no exact function-output
counterpart.

### Anthropic Tool Definitions

| Anthropic `ToolUnion` family  | OpenAI Responses tool                                                      | SDK fidelity                                                                                                       | Codex evidence                                                            | Current Claudex                                    |
| ----------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------- |
| Generic `Tool`                | `FunctionTool`                                                             | Exact for name, description, schema, and strictness; partial for caller/defer/cache/input examples/eager streaming | Strict named function and deferred function flow accepted live            | Basic fields only; parser currently loses `strict` |
| `ToolBash20250124`            | `LocalShell` or `FunctionShellTool`                                        | Partial: Anthropic server execution versus OpenAI local/client execution                                           | Shell rejected; local shell explicitly no longer supported                | Rejected                                           |
| `CodeExecutionTool20250522`   | `CodeInterpreter`                                                          | Transform                                                                                                          | Code interpreter rejected as unsupported                                  | Rejected                                           |
| `CodeExecutionTool20250825`   | `CodeInterpreter` plus caller policy                                       | Partial                                                                                                            | Code interpreter rejected as unsupported                                  | Rejected                                           |
| `CodeExecutionTool20260120`   | `CodeInterpreter` plus caller policy                                       | Partial                                                                                                            | Code interpreter rejected as unsupported                                  | Rejected                                           |
| `CodeExecutionTool20260521`   | `CodeInterpreter` plus caller policy                                       | Partial                                                                                                            | Code interpreter rejected as unsupported                                  | Rejected                                           |
| `MemoryTool20250818`          | no Responses memory tool; conversation state is not the same tool contract | None                                                                                                               | N/A                                                                       | Rejected                                           |
| `ToolTextEditor20250124`      | `ApplyPatchTool` or shell                                                  | Partial                                                                                                            | Apply patch and shell rejected                                            | Rejected                                           |
| `ToolTextEditor20250429`      | `ApplyPatchTool` or shell                                                  | Partial                                                                                                            | Apply patch and shell rejected                                            | Rejected                                           |
| `ToolTextEditor20250728`      | `ApplyPatchTool` or shell                                                  | Partial                                                                                                            | Apply patch and shell rejected                                            | Rejected                                           |
| `WebSearchTool20250305`       | `WebSearchTool`/preview                                                    | Partial: domains/location map; max uses and exact result policy differ                                             | Current `web_search` accepted; preview rejected                           | Rejected                                           |
| `WebSearchTool20260209`       | `WebSearchTool`                                                            | Partial                                                                                                            | Current `web_search` accepted live                                        | Rejected                                           |
| `WebSearchTool20260318`       | `WebSearchTool` plus `include` selection                                   | Partial                                                                                                            | Current `web_search` accepted with search and annotation events           | Rejected                                           |
| `WebFetchTool20250910`        | web search open/find behavior                                              | Partial; no standalone Responses web-fetch tool                                                                    | Probe                                                                     | Rejected                                           |
| `WebFetchTool20260209`        | web search open/find behavior                                              | Partial                                                                                                            | Probe                                                                     | Rejected                                           |
| `WebFetchTool20260309`        | web search open/find behavior                                              | Partial                                                                                                            | Probe                                                                     | Rejected                                           |
| `WebFetchTool20260318`        | web search open/find behavior                                              | Partial                                                                                                            | Probe                                                                     | Rejected                                           |
| `ToolSearchToolBm25_20251119` | `ToolSearchTool`                                                           | Transform; search algorithm selection is not equivalent                                                            | Server tool search accepted and emitted search/output/function-call items | Rejected                                           |
| `ToolSearchToolRegex20251119` | `ToolSearchTool`                                                           | Transform; search algorithm selection is not equivalent                                                            | Server tool search accepted and emitted search/output/function-call items | Rejected                                           |

OpenAI-only tool families with no Anthropic request-tool equivalent are file search,
computer use, remote MCP, programmatic tool calling, image generation, custom
free-form tools, namespaces, and OpenAI's specific apply-patch contract. Some can be
exposed to an Anthropic client as generic client tools, but that changes execution
ownership and is not an exact hosted-tool translation.

### OpenAI Output Items to Anthropic Messages

| OpenAI `ResponseOutputItem` family       | Anthropic response counterpart                                | SDK fidelity                                                | Codex evidence                             | Current Claudex                         |
| ---------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------ | --------------------------------------- |
| Output message text                      | `TextBlock`                                                   | Exact for text; annotations need separate mapping           | Verified                                   | Text only                               |
| Output refusal                           | `stop_reason: refusal`, `stop_details`, and optional text     | Transform                                                   | Probe                                      | Ignored                                 |
| Reasoning item summary/content           | `ThinkingBlock`                                               | Partial: raw/encrypted lineage and signature formats differ | Summary and reasoning-text deltas verified | Emits summary text with empty signature |
| Function call                            | `ToolUseBlock`                                                | Exact                                                       | Verified                                   | Supported                               |
| Function call output item                | normally conversation history, not assistant response content | Transform when replayed                                     | Probe                                      | Only consumed from Anthropic input      |
| File-search call                         | no Anthropic generic hosted file-search result block          | None without tool emulation                                 | Probe                                      | Ignored                                 |
| Web-search call                          | `ServerToolUseBlock` plus `WebSearchToolResultBlock`          | Partial result-schema conversion                            | Probe                                      | Ignored                                 |
| Computer call/output                     | no Anthropic Messages computer-use block in the pinned SDK    | None without generic-tool emulation                         | Probe                                      | Ignored                                 |
| Code-interpreter call                    | code-execution server tool/result blocks                      | Transform for common logs/images                            | Probe                                      | Ignored                                 |
| Local/function shell call/output         | bash code-execution blocks                                    | Partial execution-model match                               | Probe                                      | Ignored                                 |
| Apply-patch call/output                  | text-editor code-execution blocks                             | Partial                                                     | Probe                                      | Ignored                                 |
| Tool-search call/output/additional tools | tool-search server tool/result blocks                         | Transform                                                   | Probe                                      | Ignored                                 |
| MCP calls/list/approval                  | no Anthropic Messages MCP response block                      | None without generic-tool emulation                         | Probe                                      | Ignored                                 |
| Custom tool call/output                  | generic `ToolUseBlock`/`ToolResultBlock`                      | Transform; free-form string input must be wrapped           | Probe                                      | Ignored                                 |
| Image-generation call                    | no Anthropic image output content block                       | None without file/tool emulation                            | Probe                                      | Ignored                                 |
| Compaction item/trigger                  | no Anthropic response content counterpart                     | None                                                        | Probe                                      | Ignored                                 |
| Program/program output                   | code-execution blocks                                         | Partial                                                     | Probe                                      | Ignored                                 |

### Streaming Events

Anthropic's stream union has six lifecycle event types. OpenAI's pinned Responses SDK
has 53 event variants. The event count difference is not itself a fidelity problem:
many OpenAI state events collapse into one Anthropic content-block lifecycle.

| OpenAI event family                         | Anthropic SSE mapping                                      | SDK fidelity                  | Current Claudex                                                                        |
| ------------------------------------------- | ---------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------- |
| `response.created`, `in_progress`, `queued` | `message_start` and internal state                         | Transform                     | Created/in-progress partly consumed; message start is emitted before upstream creation |
| output item added/done                      | content block start/stop                                   | Transform                     | Function, reasoning, and message items partly supported                                |
| output text delta/done                      | text block delta/lifecycle                                 | Exact                         | Supported                                                                              |
| reasoning summary/text part and delta/done  | thinking block delta/lifecycle                             | Partial due signature/lineage | Supported for text, empty signature                                                    |
| function arguments delta/done               | tool-use `input_json_delta`                                | Exact                         | Supported                                                                              |
| refusal delta/done                          | message refusal semantics                                  | Transform                     | Ignored                                                                                |
| annotation added                            | text citations                                             | Partial schema conversion     | Ignored                                                                                |
| hosted-tool progress/completion events      | corresponding Anthropic server-tool blocks where available | Family-specific               | Ignored                                                                                |
| MCP/custom-tool events                      | generic tool blocks at best                                | Partial or none               | Ignored                                                                                |
| audio events                                | no Anthropic Messages audio-output stream block            | None                          | Ignored                                                                                |
| response completed                          | `message_delta` then `message_stop`                        | Transform                     | Supported                                                                              |
| response incomplete                         | `message_delta` with mapped stop reason, then stop         | Transform for known reasons   | Ignored                                                                                |
| response failed/error                       | Anthropic `error` event; do not emit successful completion | Exact lifecycle intent        | Ignored; current stream can still finish normally                                      |

### Response Envelope and Usage

| Anthropic response field             | OpenAI source                                   | SDK fidelity                          | Current Claudex                         |
| ------------------------------------ | ----------------------------------------------- | ------------------------------------- | --------------------------------------- |
| `id`, `model`, `role`, `type`        | response metadata plus constants                | Transform                             | Supported                               |
| `content`                            | output items                                    | Family-specific                       | Text, thinking, generic tool use only   |
| `stop_reason`                        | response status/incomplete details/output kinds | Transform                             | End turn, max tokens, and tool use only |
| `stop_details`                       | refusal/failure details                         | Transform                             | Missing                                 |
| `stop_sequence`                      | no OpenAI stop-sequence output field            | None                                  | Always null                             |
| `container`                          | code-interpreter container                      | Transform when present                | Missing                                 |
| `usage.input_tokens`/`output_tokens` | response usage                                  | Exact                                 | Supported                               |
| cache usage fields                   | OpenAI cached-input details                     | Partial: no cache-creation/read split | Missing                                 |
| output token details                 | OpenAI reasoning-token details                  | Transform                             | Missing                                 |
| server-tool usage                    | count hosted-tool calls                         | Transform                             | Missing                                 |
| service tier                         | response service tier                           | Exact where backend returns it        | Missing                                 |
| inference geography                  | no OpenAI response equivalent                   | None                                  | Missing                                 |

### Preliminary Finding

The current translator is strong on the Claude Code path it has actually exercised:

- text and multi-turn assistant history;
- generic client function tools and tool results;
- reasoning summary/text streaming;
- common image input;
- streaming lifecycle for successful responses;
- basic usage and stop reasons.

The largest correctness problems are not handwritten type duplication alone:

- valid SDK fields and blocks are silently ignored at the request boundary;
- `max_tokens`, stop sequences, metadata, and service tier are parsed but not
  translated;
- thinking history is converted to visible assistant text rather than preserved as
  reasoning lineage;
- refusal, incomplete, failed, and error events are ignored;
- hosted-tool and citation output is ignored;
- the response object does not conform to the full pinned Anthropic `Message` shape.

The matrix does not yet call every `Probe` row unsupported. Doing so requires live
Codex backend probes, which would make real outbound model/tool requests and must be
explicitly authorized.

### Round 3

- Live probes: `Full probe suite`.
  Rationale: replace backend assumptions with observed behavior, including hosted
  capabilities.
- Partial mappings: `Observable fidelity`.
  Rationale: structural reshaping is allowed, semantic substitution is not.
- Runtime validation: `Shallow SDK cast`.
  Rationale: SDK request types remain authoritative and Claudex avoids rebuilding both
  provider schemas as handwritten validators.

## Live Codex Probe Results

Authorized full probe suite, 2026-07-16. Model: `gpt-5.6-luna`. The probe logged only
HTTP status, sanitized error details, event types, output-item types, and response
statuses. It did not print credentials or request headers.

### Accepted

| Probe                         | Observed evidence                                                       |
| ----------------------------- | ----------------------------------------------------------------------- |
| Baseline Responses stream     | Normal created/in-progress/text/completed sequence                      |
| Structured JSON-schema output | HTTP 200 and completed text output                                      |
| Inline text file              | HTTP 200; reasoning and text output                                     |
| Base64 image input            | HTTP 200 and completed text output                                      |
| `service_tier: default`       | HTTP 200                                                                |
| `prompt_cache_key`            | HTTP 200                                                                |
| `parallel_tool_calls: false`  | HTTP 200                                                                |
| `tool_choice: none`           | HTTP 200                                                                |
| Strict named function tool    | Function-call argument events and completed function call               |
| Current `web_search` tool     | Search in-progress/searching/completed events, text, and URL annotation |
| Server `tool_search`          | Tool-search call, tool-search output, then function call                |

### Rejected

| Probe                            | Sanitized backend result                                 |
| -------------------------------- | -------------------------------------------------------- |
| `max_output_tokens`              | `Unsupported parameter: max_output_tokens`               |
| `metadata`                       | `Unsupported parameter: metadata`                        |
| `temperature`                    | `Unsupported parameter: temperature`                     |
| `top_p`                          | `Unsupported parameter: top_p`                           |
| `service_tier: auto`             | `Unsupported service_tier: auto`                         |
| `safety_identifier`              | `Unsupported parameter: safety_identifier`               |
| deprecated `user`                | `Unsupported parameter: user`                            |
| `prompt_cache_options`           | `Unsupported parameter: prompt_cache_options`            |
| explicit prompt-cache breakpoint | `prompt_cache_breakpoint is not supported on this model` |
| `web_search_preview`             | `Unsupported tool type: web_search_preview`              |
| code interpreter                 | `Unsupported tool type: code_interpreter`                |
| function shell                   | `Unsupported tool type: shell`                           |
| local shell                      | `The local_shell tool is no longer supported`            |
| apply patch                      | `Unsupported tool type: apply_patch`                     |

### Interpretation

- The Codex backend is not merely a stripped text endpoint. It supports files, images,
  structured output, strict functions, current web search, tool search, and the
  successful streaming events needed to translate them.
- It is also not the full public Responses contract. Several ordinary public request
  fields and hosted tools are explicitly rejected.
- `prompt_cache_key` acceptance does not make it a faithful translation of Anthropic
  cache control. The two fields express different cache identity and breakpoint
  semantics.
- The existing translator currently forwards `temperature` and `top_p`, which the live
  backend rejects. Those fields need capability errors rather than passthrough.

### Round 4

- Implementation scope, reasoning-lineage policy, and capability-error contract were
  presented together. The response was `{}`; no decisions were recorded.
- Implementation scope was retried alone. The response was `{}` again; no decision was
  recorded.
- The user then explicitly selected: "implement **all proven mappings now**".
- Reasoning lineage and capability-error behavior were retried together. The response
  was `{}` again; no decisions were recorded.
- The user then explicitly selected `opaque signature (recommended)` and
  `path-aware 400 (recommended)`.

## Decision

Claudex remains a focused Anthropic Messages to Codex Responses gateway. The pinned
Anthropic and OpenAI SDK declarations own protocol shapes; Claudex keeps only internal
translation state and shallow runtime boundary checks. Every mapping proven equivalent
by the SDK matrix and the live Codex probe suite is implemented. Unsupported,
unproven, or observably lossy semantics fail before the upstream request with a stable,
path-aware Anthropic invalid-request response.

OpenAI reasoning lineage is preserved across Anthropic message history with an opaque
Claudex signature envelope. The envelope is an adapter detail rather than a public
provider schema and must reject malformed or foreign payloads without exposing
credentials or upstream internals.

## Rejected Alternatives

- A deliberately narrow Claude Code subset: rejected because the product requires a
  high-fidelity translation layer.
- Bidirectional provider conversion: rejected because there is no current reverse
  product surface.
- Silent omission or semantic substitution: rejected because it produces successful
  requests whose observable meaning changed.
- Full handwritten runtime schemas: rejected because they duplicate the pinned SDK
  contracts and recreate the drift this change is intended to remove.
- Forwarding unsupported fields for upstream rejection: rejected because the private
  backend may ignore fields, emits unstable errors, and adds avoidable latency.
- Replaying reasoning as visible assistant text: rejected because it loses reasoning
  item identity.

## Consequences And Risks

- SDK additions compile but are classified at runtime until their mapping is proven.
- The private Codex backend remains narrower than the public OpenAI SDK contract.
- Anthropic `max_tokens` remains unenforceable because the live backend rejects
  `max_output_tokens`; Claudex must document that backend limitation rather than claim
  an exact limit.
- Opaque reasoning signatures are Claudex-specific and require strict versioning and
  validation for later evolution.
- Hosted-tool output translation depends on event shapes observed in the pinned SDK
  and live probe suite; unknown variants terminate with an explicit capability error.

## Verification

- Focused unit tests cover each mapped block, tool, request option, response item,
  stream lifecycle, opaque reasoning replay, and capability error.
- Run `bun run fmt`, `bun run check`, `bun run lint`, `bun test`, and
  `bun run build`.
- Run the separate live Claude Code proof and record it in `docs/VERIFICATION.md`.
