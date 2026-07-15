# Testing And Enforcement

## Test Layers And Files

- Put Bun unit tests beside logic as `*.test.ts`.
- Put Playwright component tests beside components as `*.test.tsx`.
- Put browser end-to-end tests under `tests/e2e/` and exclude that directory from Bun discovery.
- Use Rust `#[cfg(test)]` modules beside the implementation. Reserve top-level Rust `tests/` for true crate-boundary tests.
- Do not require adapter or command contract suites solely to counter mocked collaborators.

## Test Shape

- Name cases as observable “outcome when condition” sentences without `should`.
- Cover a happy path and at least one representative failure for every tested unit.
- Assert returned state, rendered behavior, and effects before mock choreography.
- Ban snapshots.
- Use runner-default timeouts and zero retries. Fix flakes rather than hiding them.
- Start with minimal inline data. Promote a typed feature-local builder on second use; do not create a global fixture dump.
- Allow `skip`, `todo`, or Rust `ignore` only with `ISSUE`, `OWNER`, and `EXPIRES=YYYY-MM-DD` metadata whose expiry is no more than fourteen days away.

## Bun Mocks

Mock every active imported collaborator outside the unit:

- use `mock()` for injected or value collaborators;
- use `spyOn()` only when the real implementation must run;
- use preloaded `mock.module()` only for a hard platform or package seam.

Clear function histories and restore spies after every test. Isolate module overrides by file because `mock.restore()` does not restore `mock.module()` replacements. Assert calls only when the interaction itself is a contract.

## UI And Live Proof

Every interactive Playwright component test asserts semantic role, accessible name, state, keyboard behavior, focus behavior, and an axe scan. Playwright automates browser-reachable flows with native seams mocked.

Run live Tauri proof for startup, permissions, persistence or migrations, destructive actions, native commands or events, and release or build changes.

## Coverage

- Bun gates testable product `.ts` logic at 90% lines, 90% functions, and 85% statements.
- Playwright behavior and axe cover TSX outside the Bun numeric denominator.
- Stable cargo-llvm-cov gates non-bootstrap Rust product logic at 85% lines.
- Floating nightly branch instrumentation gates critical Rust security, parsing, persistence, and error-mapping files at 100% branches through a machine-readable report.
- Require concurrency, large-input, or performance cases when code introduces concurrency, caching, unbounded parsing, latency claims, or measured hot paths.

## Command Contract

- Checks: `check-ts`, `check-rs`, and aggregate `check`.
- Lint: `lint-ts`, `lint-rs`, and aggregate `lint`.
- Format: `fmt-ts`, `fmt-rs`, and aggregate `fmt`.
- Keep scoped and aggregate test and coverage recipes plus stable `dev` and `build`.
- Do not add an umbrella `verify` verb.

Pre-commit runs non-mutating format checks, checks, and lint. Pre-push runs tests, coverage, and build. GitHub Actions runs the complete gate on Ubuntu with a frozen Bun lockfile and commit-SHA-pinned third-party actions.
