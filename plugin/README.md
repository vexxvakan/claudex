# Claudex Claude Code Plugin

This plugin adds three session controls:

- `/claudex:compaction [claude|codex]` reports or selects built-in `/compact` handling.
- `/claudex:fast` toggles the Codex priority service tier.
- `/claudex:contextwindow [1m|252k]` selects long or standard context.

Fast and context changes require running the same command twice within five minutes. The
first invocation explains the usage or context consequences; the second confirms it.
Compaction mode changes immediately and defaults to `claude`.

`252k` is the command label for the standard profile. Claudex reports the actual
limits: 272K configured, 258.4K effective, and automatic compaction at 244.8K. If an
oversized history is moved from 1M to this profile, Claudex creates a new long-capacity
Codex thread, injects the complete current history, compacts it, then resumes that new
thread at the standard limit.

The controls are independent and scoped to the current Claude Code session. Fast mode
changes only `serviceTier` on the existing Codex thread. Context changes create a new
physical Codex thread and apply to the next independent turn. An active tool continuation
stays on the settings with which it started. Controls survive Claudex gateway restarts and
are cleared when Claude Code ends the session.

In `claude` mode, built-in `/compact` uses Claude Code's required text-summary workflow.
In `codex` mode, it runs exactly one Codex app-server compaction on the existing bound
thread, emits the encrypted Anthropic compaction block, and then produces the `<summary>`
text Claude Code requires. The next normal turn continues on the same physical Codex
thread. Native compaction has a ten-minute watchdog and can still take several minutes;
the selector changes the mechanism, not the app server's speed. A session without an
established Codex thread is rejected with guidance.

Claude Code's footer continues to show the route selected in `/model`; plugin hooks
cannot rewrite that picker label. The Claudex confirmation reports the server-side
context override actually used for subsequent Codex turns. The same limitation applies
to `/context`: Claude Code's client-side `[1m]` model marker controls its denominator,
while this command changes a session-scoped app-server profile without changing the
model identity. After confirmation, the hook reports the exact `/model` command that
synchronizes the meter. The marker is stripped before inference and does not create
another Claudex model or gateway alias.

The plugin expects Claude Code to have `ANTHROPIC_BASE_URL` and
`ANTHROPIC_AUTH_TOKEN` configured for a Claudex server bound to loopback. Its hook
sends only the Claude session identifier, command name, and argument to the
authenticated local control endpoint. The loopback token is never used as an
Anthropic or Codex credential.
