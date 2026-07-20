# Compaction Modes Interview

Date: 2026-07-20

## Grounding

- Claudex already persists session-scoped `fast` and `contextWindow` controls through the authenticated loopback control endpoint.
- The plugin uses `UserPromptExpansion` hooks with model invocation disabled; it can add selector and action commands without sending their prompts to a model.
- Claude Code 2.1.215 built-in `/compact` is a client text-summary workflow. It requires assistant text containing `<summary>` and cannot be replaced honestly with a native compaction-only response.
- Codex app-server native compaction is `thread/compact/start`. Its lifecycle can produce `contextCompaction`, raw encrypted compaction data, `thread/compacted`, and `turn/completed` events.
- Claudex can already encode a native Anthropic `{ type: "compaction", content, encrypted_content }` response block and round-trip its opaque content into subsequent Codex history.
- The current live failure showed that native compaction of a very large seeded thread can take more than three minutes. Waiting, cancellation, and UI feedback therefore need an explicit contract.
- Native compaction must target the current physical Codex thread bound to the Claude Code session. A control command cannot compact a session that has not yet established such a binding.

## Planned Phases

1. Intent and command contract.
2. Workflow and native lifecycle/UI behavior.
3. State ownership, concurrency, failure, and cancellation.
4. Defaults, persistence, rollout, and verification.

## Decisions

- Use a full design interview before implementation.
- Treat Claude Code text-summary compaction and Codex app-server native compaction as distinct internal mechanisms. The persisted mode selects which mechanism owns the built-in `/compact`; Codex mode uses a hybrid response only because Claude Code's private command contract still requires summary text.

### Round 1: Intent And Command Contract

**Question: Which command contract should expose the two genuinely different compaction mechanisms?**

- Chosen: `Override built-in`.
- Stated rationale: no free-text rationale supplied.
- Conflict: this asks native Codex mode to replace Claude Code's built-in `/compact`, whose private handler requires `<summary>` assistant text and does not accept a native compaction block as the manual summary result.

**Question: How should `/claudex:compact` complete when native app-server compaction may take minutes?**

- No answer supplied; carry this question into the next round.

**Question: What must count as a successful native compaction before the command reports completion?**

- Chosen: `Block plus continuation`.
- Stated rationale: no free-text rationale supplied.
- Requirement: success needs a non-null encrypted Anthropic compaction block and a subsequent normal user turn that resumes the same physical Codex thread.

### Round 2: Collision And Foreground Lifecycle

**Question: Which requirement should move so the implementation has a valid end-to-end contract?**

- Chosen: `Allow hybrid output`.
- Stated rationale: no free-text rationale supplied.
- Supersedes: "app-server compaction only" now means native app-server compaction is the only operation that rewrites Codex history; a follow-up Codex summary turn is allowed to produce Claude Code's required `<summary>` text.
- Response contract: the overridden built-in `/compact` response contains the native Anthropic compaction block and text summary in one assistant response.

**Question: How should the native command complete when app-server compaction may take minutes?**

- Chosen: `Wait and stream`.
- Stated rationale: no free-text rationale supplied.
- Requirement: open the Anthropic SSE response immediately, wait for app-server completion, emit the native block, run the compatibility summary turn, and finish the same command response.

**Question: What should happen when the user cancels a foreground native compaction?**

- Chosen: `Interrupt Codex`.
- Stated rationale: no free-text rationale supplied.
- Requirement: propagate response cancellation to the native compaction turn and keep the prior logical history active rather than allowing detached completion.

### Round 3: State And Continuation

**Question: What should the compaction mode default and persistence contract be?**

- Chosen: `Claude default, persisted`.
- Stated rationale: no free-text rationale supplied.
- Requirement: new sessions use Claude-compatible compaction; an explicit Codex choice persists through gateway restarts and clears at `SessionEnd`.

**Question: How should `/claudex:compaction [claude|codex]` update the mode?**

- Chosen: `Explicit and immediate`.
- Stated rationale: no free-text rationale supplied.
- Requirement: no argument reports the current mode; `claude` or `codex` applies immediately to the next built-in `/compact` without a confirmation round.

**Question: After Claude Code rewrites its transcript from the hybrid response, which continuity rule should Claudex enforce?**

- Chosen: `Same physical thread`.
- Stated rationale: no free-text rationale supplied.
- Requirement: persist a one-shot post-compact session marker, validate the expected summary lineage on the next request, and bind it to the already-compacted physical Codex thread.

### Round 4: Preconditions, Partial Failure, And Evidence

**Question: In Codex mode, what should `/compact` do when the Claude session has no physical Codex thread bound yet?**

- Chosen: `Fail with guidance`.
- Stated rationale: no free-text rationale supplied.
- Requirement: do not seed a synthetic Codex thread from Claude history and do not silently fall back to Claude compaction. Return an actionable error explaining that a normal Codex turn must establish the session binding first.

**Question: If native Codex compaction commits but the required Claude compatibility-summary turn fails or is cancelled, how should recovery work?**

- Chosen: `Return generic summary`.
- Stated rationale: no free-text rationale supplied.
- Requirement: after native commit, finish the same response with a deterministic generic `<summary>` that contains no invented conversation facts and identifies the already-compacted physical Codex thread as the continuing source of truth. The one-shot rebind must validate this exact fallback lineage; it must not repeat native compaction.

**Question: What counts as proving the Anthropic compaction block reached Claude Code?**

- Chosen: `UI plus transcript`.
- Stated rationale: no free-text rationale supplied.
- Requirement: live verification must show Claude Code's visible compact boundary or status and independently inspect the saved transcript for a native compaction block with non-empty encrypted content. Literal encrypted payload rendering in the UI is not required.

### Round 5: Foreground Coordination And Watchdog

**Question: After native compaction commits, how should a cancelled command recover on the next `/compact`?**

- Chosen: unresolved; the question's wording was rejected.
- Free-text answer (verbatim): "I dont understand ithat question at all. What do you mean by \"next compact\"? If its cancelled, its cancelled and we will be able to continue normally."
- Conflict to resolve: before app-server commit, cancellation can interrupt Codex and preserve the old thread state. After app-server commit, the physical thread is already compacted and cannot be rolled back; a closed Claude response may also mean the native block and compatibility summary were not recorded locally.

**Question: How should a second request in the same Claude session behave while native compaction is active?**

- Chosen: rely on Claude Code's existing foreground-turn queue; exact server fallback remains to be confirmed.
- Free-text answer (verbatim): "While compaction is running we are seeing this UI in Claude Code:\n\n✳ Compacting conversation…\n ▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱ 4%\n\nand thats like a running turn where following messages are queued by default in Claude Code."
- Requirement: Claudex must not add a second application-level queue in the normal path.

**Question: How long may the gateway wait for native compaction before interrupting it?**

- Chosen: `Ten minutes`.
- Stated rationale: no free-text rationale supplied.
- Requirement: replace the current two-minute timeout with a ten-minute watchdog for native compaction; user cancellation remains available sooner.

### Round 6: Commit-Boundary Recovery

**Question: If cancellation lands after `thread/compacted` but before Claude Code records the block and summary, how should the next ordinary queued prompt continue?**

- Chosen: `Auto-reconcile` based on the prior explicit requirement that cancellation must allow normal continuation; the follow-up selector returned no answer.
- Stated rationale: "If its cancelled, its cancelled and we will be able to continue normally."
- Requirement: keep the already-compacted physical thread, reconstruct the missing local lineage internally, and then serve the next ordinary prompt without requiring another `/compact` command.

**Question: Claude Code normally queues messages itself; what should Claudex do if a second same-session HTTP request nevertheless overlaps active compaction?**

- Chosen: `Reject conflict` based on the stated ownership of foreground queuing; the follow-up selector returned no answer.
- Stated rationale: Claude Code presents compaction as a running turn and queues following messages by default.
- Requirement: do not add a second gateway queue. Return a retryable conflict for an unexpected overlapping same-session request; normal Claude Code queuing remains unchanged.

### Round 7: Rollout And Live Verification

**Question: How should Codex mode judge native compaction quality when the app server controls the resulting size?**

- Chosen: `Single pass, report`.
- Stated rationale: no free-text rationale supplied.
- Requirement: accept one successful app-server compaction with a non-empty encrypted block, measure and report before/after usage when available, and do not impose a ratio threshold or silently run a second compaction.

**Question: Which Claude Code session should the final end-to-end `/compact` verification modify?**

- Chosen: `Current session`.
- Stated rationale: no free-text rationale supplied.
- Requirement: perform the final destructive native-compaction verification against the current large session that exposed the bug rather than a disposable substitute.

**Question: May the implementation restart the current user-owned `bun dev` process for live verification?**

- Chosen: `Restart it`.
- Stated rationale: no free-text rationale supplied.
- Requirement: stop and replace the existing gateway with the verified implementation for the live test, then leave the intended development gateway state clear to the user.

## Final Design

### Command And Persistence

- Add `/claudex:compaction` with no argument to report the current session mode.
- Add `/claudex:compaction claude` and `/claudex:compaction codex` as immediate, single-step changes; unlike costly `fast` and `contextwindow` changes, they do not require double confirmation.
- Default to `claude`. Persist an explicit choice in the existing private session-control file across gateway restarts and clear it on `SessionEnd`.
- Migrate valid schema-1 session controls by adding the `claude` default rather than invalidating the user's existing `fast` and `contextWindow` settings.
- Extend the existing model-free plugin hook and skill surface. The selector prompt is suppressed and never reaches Codex.

### Claude Mode

- Keep the bounded Claude Code compatibility-summary path currently used for built-in `/compact`.
- Do not invoke `thread/compact/start` for that manual command.
- Existing automatic Codex context recovery outside a manual compact request remains unchanged.

### Codex Mode

1. Recognize Claude Code's structured built-in `/compact` request without pruning its history.
2. Require an existing, inactive physical Codex thread bound to the Claude session. If none exists, fail with guidance to complete a normal turn first. Never seed a synthetic thread or silently fall back to Claude mode.
3. Open the Anthropic SSE response immediately and register native compaction as the session's foreground operation.
4. Invoke exactly one `thread/compact/start` on the bound physical thread. Wait up to ten minutes and propagate an early client cancellation through `turn/interrupt` once the compaction turn id is known.
5. Do not declare success until the app-server lifecycle has committed and a non-empty raw encrypted compaction payload has been captured. Emit one Anthropic `compaction` block onto the same response.
6. Run the original Claude Code summary prompt as a compatibility turn on that same already-compacted physical thread. This turn may describe the compacted state but does not rewrite Codex history.
7. If the compatibility turn fails after native commit, finish with a deterministic generic `<summary>` containing no conversation facts. It states only that the bound Codex thread owns the compacted history.
8. Record a one-shot lineage marker for the emitted summary. On the next ordinary Claude request, validate that marker and bind the rewritten Claude transcript to the same physical Codex thread without starting or seeding another thread.

### Cancellation And Concurrency

- Before native commit, cancellation interrupts the compaction turn and preserves the previous logical lineage.
- After native commit, rollback is impossible. If delivery is cancelled before Claude records the block and summary, persist the compacted result and automatically reconcile the missing local lineage before serving the next queued ordinary prompt.
- Claude Code remains the foreground queue owner. If another same-session HTTP request bypasses that queue and overlaps active native compaction, return a retryable conflict; do not add a gateway queue or fork the thread.
- A ten-minute watchdog interrupts an unfinished native operation and returns a timeout. It does not detach work in the background.

### Evidence And Observability

- Log redacted phase transitions and durations for native start, commit, block capture, compatibility summary, fallback, cancellation, timeout, rebind, and the next successful turn. Never log encrypted content, summaries, credentials, or raw thread ids.
- Capture before/after Codex usage when the app server exposes it and report the measured reduction. One successful native pass is accepted regardless of ratio; Claudex neither truncates the result nor invokes a second compact pass.
- Live success requires all of the following on the current large session: select `codex`, run built-in `/compact`, see Claude Code's compacting/boundary UI, find a saved transcript compaction block with non-empty encrypted content, and complete a normal prompt on the same redacted physical thread id without `thread/start`.
- The live test may restart the existing `bun dev` gateway and irreversibly compact the current physical Codex thread.

### Files

```text
plugin/.claude-plugin/plugin.json
plugin/bin/control.ts
plugin/hooks/hooks.json
plugin/skills/compaction/SKILL.md
plugin/README.md
src/control.ts
src/control.test.ts
src/server.ts
src/server.test.ts
src/codex/bridge/claude-code.ts
src/codex/bridge/claude-code.test.ts
src/codex/bridge/bridge.ts
src/codex/bridge/bridge.test.ts
README.md
```

No dependency, telemetry, outbound service, integration suite, or generated protocol edit is planned.

## Rejected Alternatives

- A native compaction block without text under built-in `/compact`: Claude Code 2.1.215 requires a `<summary>` result and otherwise leaves the command stuck or failed.
- A separate native action command instead of mode-selecting built-in `/compact`: rejected in favor of `/claudex:compaction [claude|codex]`.
- Seeding native compaction for an unbound session: rejected because it creates a synthetic physical history at the most failure-prone point.
- A second native pass or a ratio failure threshold: rejected because Codex owns the algorithm and the first pass has already irreversibly modified the thread.
- A second gateway-side request queue or physical-thread fork: rejected because Claude Code already queues behind the foreground compact turn and same-thread continuation is required.
- The current two-minute timeout and the proposed five-minute timeout: rejected because the observed native operation took 3 minutes 26 seconds; the selected watchdog is ten minutes.

## Open Risks

- Native compaction can still take several minutes. The selector exposes that tradeoff; it does not make app-server compaction faster.
- Claude Code may render only its normal compact boundary rather than the protocol block contents. Transcript inspection is therefore required evidence.
- App-server lifecycle and raw payload events can arrive in either order. The operation state must join both signals and emit exactly once.
- Cancellation after commit is necessarily reconciliation, not rollback.
- The current-session live test is destructive by explicit choice.

## Implementation Finding

- Codex app-server 0.144.1 writes the non-empty opaque `compaction` response item into the
  native rollout's committed `compacted.replacement_history`, but its manual compaction path
  consumes that upstream item internally and does not emit `rawResponseItem/completed` for it.
  Claudex therefore records the rollout offset before `thread/compact/start`, waits for the
  normal commit and turn lifecycle, then reads only the newly appended opaque compaction item
  from the app-server-provided thread path. The app server remains the only history rewriter.

## Confirmation

- Confirmed for implementation on 2026-07-20, including the destructive live test on the current session.
