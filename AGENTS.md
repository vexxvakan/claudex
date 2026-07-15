# Repository Guidance

Claudex is a local protocol adapter. Keep the upstream Codex authentication boundary
private, redact credentials from errors and logs, and do not add outbound services or
telemetry.

Use Bun only. Direct dependencies are exact pins. Product behavior gets focused
`bun:test` unit coverage; do not add regression, integration, or end-to-end suites.

Run `bun run fmt`, `bun run check`, `bun run lint`, `bun test`, and `bun run build`
before claiming completion. The live Claude Code proof is separate from unit tests and
must be recorded in `docs/VERIFICATION.md`.
