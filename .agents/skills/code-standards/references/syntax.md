# Syntax And Static Analysis

## Oxfmt

Format product TypeScript, TSX, and supporting configuration with Oxfmt:

- tabs, one tab per nesting level, displayed at width two;
- print width 100;
- no semicolons;
- single quotes in JavaScript and double quotes in JSX attributes;
- trailing commas where valid;
- sorted imports, Tailwind classes, and `package.json` fields.

`fmt-ts`, `fmt-rs`, and aggregate `fmt` write changes. Human verification runs `just fmt` and inspects the Git diff. Hooks use `oxfmt --check` and `cargo fmt --check` so staged content is never silently rewritten.

## Oxlint

Run type-aware Oxlint on `src/` only. Native TypeScript 7 remains the type-checking authority; do not enable Oxlint's experimental type checker.

- Enable every non-nursery category, including every restriction rule.
- Enable relevant TypeScript, React, import, JSX accessibility, promise, Unicorn, and Oxc plugins.
- Fail on any error or warning; the warning budget is zero.
- Do not add inline, file, override, or config suppressions.
- Redesign code rejected by a literal restriction rather than disabling the rule.

Known consequences include avoiding `async`/`await`, optional chaining, console calls, direct environment access, process exits, array `forEach`/`reduce`, and other constructs rejected by the installed rule set. Treat the installed Oxlint rule inventory as authoritative rather than copying a stale list into code review.

## TypeScript Checks

Keep `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, unused checks, switch fallthrough protection, and override checks enabled. `just check-ts` runs native TypeScript 7 checking; `just check` composes TypeScript and Rust checks.

## Rust Checks

Use rustfmt defaults. Run Clippy for all targets and features with the full pedantic group and warnings denied. Do not add `allow` attributes or lower lint severity.

## Comments And Mutation

- Comment exported cross-boundary contracts, safety or invariant reasoning, and non-obvious tradeoffs.
- Do not narrate clear assignments, branches, or calls.
- Use `const`, readonly domain and boundary shapes, and immutable React or query updates.
- Limit mutation to a small local builder or a measured hot path whose ownership is obvious.
