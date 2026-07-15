# TypeScript Standards

## Type Boundaries

- Forbid explicit and implicit `any`.
- Accept `unknown` only at a trust boundary and validate it before domain use.
- Prefer narrowing and `satisfies` over assertions.
- Permit an assertion only after code has proven the narrower invariant.
- Do not use non-null assertions.
- Make request, response, domain, component-prop, and collaborator contracts readonly.

## Result Model

Use neverthrow for every operation that can fail:

- `Result` for synchronous validation, parsing, conversion, and decisions;
- `ResultAsync` for Tauri calls, persistence, files, and other promise-backed work;
- total helpers return plain values rather than ceremonial Results.

Represent failures with domain-specific `Error` subclasses carrying typed context and a safe cause. Return them inside `Err`; do not throw for expected or unexpected product failures.

Every Result must be returned, chained, or terminally consumed with `match` or `unwrapOr`. Do not discard a Result or use an unsafe unwrap. Avoid `async`/`await`; compose `ResultAsync` and promises through their chaining APIs to satisfy the literal Oxlint restriction set.

## React And Boundaries

- Keep render functions pure and derive values during render.
- Use effects only to synchronize with an external system.
- Keep transient interaction in components, URL state in the router, and asynchronous resource state in TanStack Query.
- Keep Tauri or transport calls behind typed `src/api/` adapters.
- Translate a Result into explicit loading, empty, error, or success UI at the owning boundary.
- Do not leak raw native errors, stack traces, secrets, or sensitive paths into rendered messages.

## Dependencies

Do not add or upgrade a package without explicit approval. Pin approved direct packages to exact numeric versions and let Bun update `package.json` and `bun.lock`.
