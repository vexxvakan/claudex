# Rust Standards

## Edition And Modules

- Use Rust edition 2024.
- Use `domain.rs` with optional `domain/child.rs`; do not create `mod.rs`.
- Keep items private by default.
- Use `pub` only for a genuine crate or Tauri boundary.
- Do not use `pub(crate)` or flatten ownership with `pub use`.
- Keep one app crate until a second binary or genuinely reusable crate exists.

## Failures

- Return `Result` for every fallible product operation, including unexpected failures.
- Define semantic error types ending in `Error` and preserve useful sources without exposing unsafe details across the webview.
- Do not call `panic!`, `unwrap`, `expect`, `unreachable!`, or assertion macros in product code.
- Assertions remain valid inside tests.
- Let `main` or the narrowest platform entry return a Result when the platform supports it; do not convert startup failure into a panic.

## Tauri Boundary

- Validate every frontend-provided value before domain use.
- Keep commands to validation, domain invocation, error mapping, and serialization.
- Return deliberate serializable DTOs rather than internal structs or raw error chains.
- Register each command once and grant only the capability scope required by its target window.
- Never interpolate untrusted input into shell, path, URL, or SQL strings.
- Do not add plugins, crates, permissions, telemetry, or outbound calls without explicit approval.

## Naming And Checks

Apply the exact two-concept operation grammar using `snake_case`. Run stable `cargo check`, rustfmt, Clippy, tests, and builds for ordinary work. Coverage may use floating nightly only for the selected critical-branch gate; do not move the normal Rust toolchain to nightly by accident.
