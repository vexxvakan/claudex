# Command Surface

## Stable Just Verbs

The root command contract is:

| Command                                                                      | Purpose                                       |
| ---------------------------------------------------------------------------- | --------------------------------------------- |
| `just dev`                                                                   | Run the Tauri development app                 |
| `just check-ts`, `just check-rs`, `just check`                               | Run language checks separately or together    |
| `just lint-ts`, `just lint-rs`, `just lint`                                  | Run Oxlint or Clippy separately or together   |
| `just test-ts`, `just test-rs`, `just test-ct`, `just test-e2e`, `just test` | Run focused or aggregate product tests        |
| `just coverage-ts`, `just coverage-rs`, `just coverage`                      | Enforce product coverage floors               |
| `just build`                                                                 | Build the packaged Tauri app                  |
| `just fmt-ts`, `just fmt-rs`, `just fmt`                                     | Format language source separately or together |

Keep aggregate verbs compositional rather than duplicating command text. Do not add an umbrella `verify` recipe.

## Package Scripts

Package scripts are direct JavaScript tool entry points:

- `dev`: Vite only, used by Tauri's `beforeDevCommand`.
- `build`: TypeScript project check followed by Vite build.
- `check`: TypeScript checking without emit.
- `test`: current frontend test contract; do not pretend it covers behavior until a harness exists.
- `tauri:*`: direct CLI entry points used by Just.

Do not make package scripts call `just` when Just already calls package scripts; that creates recursion and obscures the deciding command.

## Script Design

Put reusable logic in `scripts/` or the owning skill's `scripts/`, not in long shell recipes. Use Node/Bun standard APIs before adding a script dependency. Scripts must:

- resolve the repository root explicitly,
- fail nonzero with actionable messages,
- avoid mutating files during checks,
- redact secrets and user content,
- include a direct smoke-proof procedure when parsing or transformation is nontrivial. Repository tooling is outside the product test policy.

## Verification Order

Run the narrowest fast check during iteration, then the stable surface before completion:

```bash
just fmt
# Inspect the Git diff after the mutating formatter.
just check
just lint
just test
just coverage
just build
```

For UI or native changes, follow command verification with the live app. Compilation is necessary and impressively incapable of clicking a dialog.
