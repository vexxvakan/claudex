# OAuth Client Discovery

Date: 2026-07-17

## Grounding

- Claude Code and Codex both embed their public OAuth client IDs in installed artifacts.
- The Claude executable is native in the current installation.
- The Codex command is a JavaScript launcher whose platform package contains the native
  executable and OAuth constants.
- Claudex previously compiled both current client IDs into its refresh implementations.

## Decisions

- Inspect whichever `claude` and `codex` commands resolve from `PATH`, including symlink
  targets and the native package selected by the official Codex launcher layout.
- Discover both IDs on every server startup.
- Store only `claudeClientId` and `codexClientId` in
  `$HOME/.claudex/config.json`.
- Persist atomically with private directory and file permissions.
- When fresh discovery fails, use the last valid saved value and emit a warning.
- On first startup, fail rather than guess when either ID cannot be discovered.
- Do not retain compiled fallback client IDs.

## Rejected Alternatives

- Official-install allowlisting was rejected because users may place wrappers or
  alternate installations on `PATH`.
- Compiled fallback IDs were rejected because they recreate the manual maintenance
  problem this feature removes.
- Failing every startup after a previously successful discovery was rejected because a
  transiently missing CLI should not disable an otherwise configured proxy.
- Provenance fields were rejected in favor of the requested IDs-only configuration.

## Open Risk

Claude Code embeds multiple UUIDs around its OAuth constants. Discovery therefore uses
the UUID paired with the Claude Code callback in the installed artifact and rejects
missing or conflicting matches.
