# Claudex Source Architecture Refactor Implementation Plan

> **For Claude Code:** Execute this plan with subagent-driven development inside the current harness. Do not launch nested `claude` or `codex` CLI sessions.

**Goal:** Reorganize Claudex into the approved domain-first source tree, split broad production/test modules, standardize module-level arrow functions, and preserve Anthropic/Codex protocol behavior.

**Architecture:** Move dependency-neutral foundations first, then migrate provider domains behind temporary compatibility entry points so independent worktrees can own exclusive paths. Integrate the Codex bridge and gateway only after provider commits land, remove all compatibility facades, then run structural, unit, build, and live protocol verification.

**Tech stack:** Bun, TypeScript 7, `bun:test`, Oxfmt, Oxlint, `@anthropic-ai/sdk`, `@openai/codex`.

**Approved design:** `docs/superpowers/specs/2026-07-19-src-architecture-design.md`

## Non-negotiable execution rules

- Preserve the unrelated dirty `README.md`; never stage, overwrite, or revert it.
- Establish a feature-branch integration baseline containing only the already-approved dirty source/config/spec files before isolated worktree agents start.
- Every production extraction follows RED → GREEN: add or move a focused test that imports the intended module, run it and observe the expected missing-module/behavior failure, then implement the minimum extraction.
- Pure code moves must remain behavior-preserving; existing characterization tests are the oracle.
- Parallel mutation is limited to the exclusive ownership sets listed below.
- Each implementation subagent returns a commit SHA and focused verification output. A separate reviewer inspects that commit before integration.
- No barrel files in the final tree. Temporary compatibility facades are allowed only during a provider wave and must be deleted during bridge/gateway integration.
- Do not install or upgrade packages except the disposable `json-rpc-2.0@1.7.1` spike.
- Commit messages must end with `Co-Authored-By: Claude <noreply@anthropic.com>`.

---

## Task 1: Establish the clean integration baseline

**Files:**

- Preserve without staging: `README.md`
- Baseline approved changes: `.oxfmtrc.json`, `src/lineage.ts`, `src/model-catalog.ts`, `src/private-file.ts`, `src/translate.ts`
- Add: `docs/superpowers/specs/2026-07-19-src-architecture-design.md`
- Add: `docs/superpowers/plans/2026-07-19-src-architecture-refactor.md`

**Steps:**

1. Run `git status --short` and record the dirty baseline.
2. Create branch `refactor/src-architecture` from the current commit.
3. Run the full pre-refactor gate:
   `bun run fmt:check && bun run check && bun run lint && bun test && bun run build && git diff --check`.
4. Stage only the approved files above; confirm `README.md` remains unstaged with `git diff --cached --name-only`.
5. Commit the baseline.
6. Re-run `git status --short`; `README.md` must be the only unrelated dirty file.

**Review gate:** A read-only reviewer checks staged/committed scope and confirms no user-owned hunk was absorbed.

---

## Task 2: Strengthen protocol characterizations

**Files:**

- Modify: `src/server.test.ts`
- Modify: `src/provider.test.ts`
- Modify: `src/app-server.test.ts`
- Modify: `src/codex.test.ts`
- Modify: `src/dynamic-tools.test.ts`
- Modify: `src/translate.test.ts`

**Behaviors to pin:**

- Provider routing, authentication, downstream header filtering, JSON error envelope, and SSE terminal order.
- App-server ID correlation, notifications, inbound requests, unknown methods, and rejection of pending requests on process exit.
- Codex history/thread reuse, explicit replay boundaries, tool continuation, and terminal stream behavior.
- Translation of content/reasoning and dynamic-tool request/result IDs.

**TDD steps:**

1. Add one missing characterization at a time.
2. Run the focused test and verify it fails for the expected unpinned edge case or fixture deficiency.
3. Make only the minimum fixture/test-support correction needed; do not refactor production code yet.
4. Re-run the focused file until green.
5. Run `bun test src/server.test.ts src/provider.test.ts src/app-server.test.ts src/codex.test.ts src/dynamic-tools.test.ts src/translate.test.ts`.
6. Commit.

**Review gate:** Reviewer verifies assertions describe observable contracts rather than implementation details or mocks.

---

## Task 3: Run the disposable JSON-RPC spike

**Isolated worktree ownership:**

- `package.json`, `bun.lock`
- Spike-only copies of `src/app-server.ts` and `src/app-server.test.ts`

**Steps:**

1. Create an isolated spike branch from the baseline.
2. Install exactly `json-rpc-2.0@1.7.1` with Bun.
3. Write failing transport tests for bidirectional requests/responses, notifications, inbound server requests, unknown methods, ordered JSONL framing, ID correlation, and pending rejection on exit.
4. Replace only enough local RPC machinery to exercise the package.
5. Run `bun test src/app-server.test.ts && bun run check && bun run build`.
6. Compare production LOC and responsibilities against the baseline.
7. Emit a decision:
   - **Adopt** only if every approved criterion passes and meaningful local protocol code is deleted.
   - **Reject** on any failed criterion, unavailable install, semantic wrapper, or negligible simplification.
8. If rejected, discard the worktree and make no dependency change. If adopted, return the reviewed commit for integration.

**Review gate:** Independent reviewer attempts to refute the decision using the approved nine criteria.

---

## Task 4: Move shared and runtime foundations

**Files:**

- Move: `src/result.ts` → `src/shared/result.ts`
- Move: `src/value.ts` → `src/shared/value.ts`
- Move: `src/config.ts` → `src/runtime/config.ts`
- Move: `src/config.test.ts` → `src/runtime/config.test.ts`
- Move: `src/log.ts` → `src/runtime/log.ts`
- Move: `src/log.test.ts` → `src/runtime/log.test.ts`
- Move: `src/private-file.ts` → `src/runtime/private-file.ts`
- Modify imports across `src/**/*.ts` and `scripts/**/*.ts`

**TDD steps:**

1. Update one focused test import to the desired path and run it to observe the missing-module failure.
2. Move the implementation and update its direct imports.
3. Run `bun test src/runtime/config.test.ts src/runtime/log.test.ts`.
4. Update consumers in dependency order: shared → runtime → provider files → gateway/main.
5. Run `bun run check && bun test && bun run build`.
6. Convert module-level declarations in owned files to `const` arrows.
7. Commit.

**Review gate:** Reviewer checks one-way dependencies and confirms no compatibility barrel was introduced.

---

## Task 5: Migrate independent provider domains in parallel

Run Tasks 5A–5C concurrently from the integrated Task 4 commit. Each agent owns only its listed old paths, new directory, and tests. Shared callers remain untouched until Tasks 6–7.

### Task 5A: Anthropic boundary

**Exclusive files:**

- `src/anthropic.ts`, `src/claude.ts`, `src/token-count.ts`
- `src/token-count.test.ts`
- New: `src/anthropic/request.ts`, `client.ts`, `credentials.ts`, `token-count.ts`
- New focused tests under `src/anthropic/*.test.ts`

**Steps:**

1. Add focused new-path tests and observe missing-module failures.
2. Extract request parsing, client execution, credential discovery, and token counting.
3. Keep temporary old-path compatibility facades only where required by unchanged callers.
4. Convert owned module-level declarations to arrows.
5. Run `bun test src/anthropic/*.test.ts src/provider.test.ts src/token-count.test.ts && bun run check`.
6. Commit.

### Task 5B: Codex app-server transport

**Exclusive files:**

- `src/app-server.ts`, `src/app-server.test.ts`
- `package.json`, `tsconfig.json`, and formatter/linter configuration
- New ignored install output: `generated/app-server/**`
- New committed catalog resources beside `src/codex/app-server/catalog.ts`
- New generator: `scripts/generate-app-server.ts`
- New: `src/codex/app-server/client.ts`, `connection.ts`, `process.ts`,
  `executable.ts`, `catalog.ts`, `diagnostics.ts`, `config.ts`
- New focused tests under `src/codex/app-server/*.test.ts`

**Steps:**

1. Add generator write/check tests and split executable, diagnostics, and JSONL
   connection behavior tests; run the first new-path test to RED.
2. Generate the complete experimental TypeScript bindings from the exact installed
   `@openai/codex` executable into ignored `generated/app-server/` during the root
   `prepare` lifecycle, and wire byte-for-byte drift checking into `bun run check`.
3. Extract executable discovery, process lifecycle, catalog handling, diagnostics,
   and config projection before composing the connection client.
4. Replace `Connection` with `createJsonlConnection()`, preserving process ownership,
   IDs, sequential framing, inbound requests, notifications, and pending rejection.
5. Type outbound requests and inbound discriminators from generated unions. Require
   focused throwing decoders before request promises resolve; do not add a handwritten
   method map, response registry, protocol adapter, or generated JSON Schema.
6. Leave at most a temporary old-path facade for Task 6 callers, with no class-backed
   facade surviving Task 6.
7. Convert owned module-level declarations to arrows.
8. Run `bun run check:app-server && bun test src/codex/app-server/*.test.ts && bun run check`.
9. Commit.

### Task 5C: Codex translation, tools, and leaf utilities

**Exclusive files:**

- `src/translate.ts`, `src/translate.test.ts`
- `src/dynamic-tools.ts`, `src/dynamic-tools.test.ts`
- `src/lineage.ts`, `src/lineage.test.ts`
- `src/model-catalog.ts`, `src/model-catalog.test.ts`
- `src/usage.ts`, `src/usage.test.ts`
- New: `src/codex/translate/**`, `src/codex/tools/**`, `src/codex/lineage.ts`, `models.ts`, `usage.ts`

**Steps:**

1. Split tests into request/content/reasoning and tool-spec/tool-bridge contracts; observe missing-module RED failures.
2. Extract translation content, reasoning, then request composition.
3. Extract tool specifications before the dynamic bridge.
4. Move cohesive lineage/models/usage utilities without inventing additional abstraction.
5. Leave temporary old-path facades only for unchanged callers.
6. Convert owned module-level declarations to arrows.
7. Run focused new test files plus `bun run check`.
8. Commit.

**Per-commit review gate:** One reviewer per commit checks protocol preservation and exclusive ownership. Integrate reviewed commits in order 5A, 5B, 5C, resolving no overlapping production paths.

---

## Task 6: Split the Codex bridge and remove provider facades

This task is mandatory in the same implementation as Task 5B. The old classes may
exist only during intermediate, tested extraction steps. The task is not complete
until `CodexBridge` and `Segment` have become `createCodexBridge()` and
`createMessageStream()`, `Connection` is already gone, and all three class-backed
facades have been deleted. Do not mechanically turn either bridge class into one
oversized closure before its responsibilities have been extracted.

**Files:**

- Replace: `src/codex.ts`
- Add: `src/codex/bridge/bridge.ts`, `history.ts`, `message-stream.ts`, `events.ts`
- Split: `src/codex.test.ts` into focused `src/codex/bridge/*.test.ts`
- Add only proven reusable fixtures: `src/codex/test-support/{fake-app,requests,response-events}.ts`
- Remove obsolete provider compatibility files after all imports are updated.

**TDD steps:**

1. Move one bridge behavior test to its intended file/import and observe the missing-module failure.
2. Extract event normalization, history/replay decisions, then the SSE message stream
   behind `createMessageStream()`.
3. Replace `CodexBridge` with `createCodexBridge()` after those extractions, leaving
   `bridge.ts` responsible only for high-level thread/message orchestration.
4. Update bridge imports to the integrated app-server, translate, tools, lineage, models, and usage paths.
5. Delete temporary facades and the old `Connection`, `CodexBridge`, and `Segment`
   class declarations.
6. Convert owned module-level declarations to arrows.
7. Scan for those three class declarations and class-backed compatibility facades;
   the result must be empty.
8. Run `bun test src/codex/bridge src/codex/app-server src/codex/tools src/codex/translate && bun run check && bun run build`.
9. Commit.

**Review gate:** Reviewer adversarially checks replay boundaries, tool continuation, SSE terminal ordering, process lifecycle, and fixture purity.

---

## Task 7: Split gateway composition and entry points

**Files:**

- Replace: `src/server.ts`
- Add: `src/gateway/server.ts`, `routing.ts`, `models.ts`
- Split: `src/server.test.ts`, `src/provider.test.ts` into `src/gateway/*.test.ts`
- Modify: `src/main.ts`, `scripts/build.ts`
- Remove obsolete root-level gateway/provider facades.

**TDD steps:**

1. Add focused routing/models tests importing the intended modules; verify missing-module RED.
2. Extract provider selection/auth/route matching into `routing.ts`.
3. Extract model capability/list construction into `models.ts`.
4. Keep HTTP lifecycle, request context, logging boundary, response dispatch, and SSE forwarding in `server.ts`.
5. Update `main.ts` and build entry points.
6. Convert owned module-level declarations to arrows.
7. Run `bun test src/gateway && bun run check && bun run build`.
8. Commit.

**Review gate:** Reviewer checks exact status codes, headers, error shapes, logging fields, routing, models, and downstream stream behavior.

---

## Task 8: Finish test split and arrow convention

**Files:**

- All `src/**/*.test.ts`
- Remaining `src/**/*.ts`
- Remaining `scripts/**/*.ts`

**Steps:**

1. Run a structural scan for module-level `FunctionDeclaration` nodes in `src/**/*.ts` and `scripts/**/*.ts`; record the expected failing list.
2. Convert only module-level declarations to `const` arrows, reordering helpers where hoisting was previously required.
3. Keep class methods, constructors, interface signatures, and inline callbacks unchanged.
4. Remove obsolete monolithic test files only after all cases exist in focused suites.
5. Confirm shared test support contains fixtures/builders only, never production logic.
6. Run `bun run fmt && bun run fmt:check && bun run check && bun run lint && bun test && bun run build`.
7. Repeat the structural scan; it must report zero prohibited declarations.
8. Commit.

**Review gate:** Reviewer checks for missed declarations, accidental class-method conversion, lost tests, hidden barrels, and dependency-direction violations.

---

## Task 9: Full verification and live protocol proof

**Repository gates:**

```bash
bun run fmt
bun run fmt:check
bun run check
bun run lint
bun test
bun run build
git diff --check
```

**Structural evidence:**

- Enumerate final `src/` tree.
- Confirm no `index.ts` barrels.
- Confirm dependency direction.
- Confirm no prohibited module-level function declarations.
- Confirm no custom `Connection`, `CodexBridge`, or `Segment` class declarations or
  class-backed compatibility facades remain.
- Compare test count before/after and ensure no characterization disappeared.
- If `json-rpc-2.0` was adopted, document criterion-by-criterion evidence and net local-code deletion; otherwise confirm no dependency/lockfile residue.

**Live proof:**

1. Start the built gateway directly on an isolated port; do not launch Claude Code or Codex CLI sessions.
2. Probe health and `/v1/models`.
3. Probe non-streaming `/v1/messages`.
4. Capture raw SSE event order and terminal event from streaming `/v1/messages`.
5. Exercise Codex-backed tool continuation and inspect usage accounting.
6. Stop the isolated listener and confirm clean shutdown.

**Review gate:** Run independent correctness, architecture, and completeness reviewers in parallel. Verify every surviving finding directly; fix Critical/Important findings with a failing regression test first, then rerun the full gates.

---

## Parallel orchestration map

```text
Baseline
  ├─ characterization task
  └─ JSON-RPC spike (isolated, disposable)
          │ decision barrier
Foundations
          │ integration barrier
Providers (parallel exclusive worktrees)
  ├─ Anthropic boundary
  ├─ Codex app-server
  └─ Codex translation/tools/leaves
          │ reviewed-commit integration barrier
Codex bridge
          │
Gateway
          │
Arrow/test cleanup
          │
Verify ── parallel reviewers ── fix/verify loop
```

The coordinator cherry-picks only reviewed commits, in dependency order, and reruns the focused gate after every integration wave.
