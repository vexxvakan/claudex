---
name: code-standards
description: Use when writing, moving, reviewing, testing, or refactoring Vakan product code under src or src-tauri/src, especially when choosing syntax, names, ownership, imports, error handling, tests, coverage, or verification commands.
---

# Code Standards

Keep product code predictable across the React and Rust sides. This skill owns cross-cutting rules; stack skills own framework behavior.

## Scope And Authority

- Apply this skill to authored product code in `src/` and `src-tauri/src/`.
- Exclude generated output, dumps, assets, fixtures, declarations, declarative data, build output, and existing repository or skill tooling.
- Load this skill together with the relevant specialist: `build-react-vite`, `build-tauri-desktop`, `maintain-bun-tooling`, `style-base-ui`, `use-tanstack-query`, or `use-tanstack-router`.
- Follow this skill for naming, layout, syntax, errors, and tests when a specialist overlaps. Follow the specialist for framework-specific behavior.

## Workflow

1. Inspect the owner, consumers, nearby tests, configs, and current repository changes before editing.
2. Classify the file as product, generated, declarative, or tooling code; do not apply product rules blindly outside scope.
3. Read only the references needed for the change.
4. Place code with its owner, define names and failure types, then write behavior tests before implementation when behavior changes.
5. Implement without weakening lint, types, tests, permissions, or coverage.
6. Run the narrow checks while iterating, then every relevant aggregate gate and live proof before completion.

## Reference Map

| Read                                        | When                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------- |
| [syntax.md](./references/syntax.md)         | Formatting, linting, comments, mutation, or suppressions               |
| [naming.md](./references/naming.md)         | Files, functions, variables, types, constants, or complexity           |
| [layout.md](./references/layout.md)         | Ownership, directories, exports, imports, sharing, or generated code   |
| [typescript.md](./references/typescript.md) | TypeScript types, React boundaries, neverthrow, or async failures      |
| [rust.md](./references/rust.md)             | Rust modules, visibility, Result handling, Clippy, or Tauri boundaries |
| [testing.md](./references/testing.md)       | Test layers, mocks, coverage, hooks, CI, or live verification          |

## Non-Negotiable Review

- Reject barrels, re-export indirection, cross-feature imports, hidden failure paths, lint suppressions, snapshots, and unapproved dependencies.
- Reject product TypeScript throws and product Rust panics, unwraps, expects, or assertion termination.
- Reject claims of completion without command evidence and the required browser or live Tauri proof.
- Keep review-only rules visible in review. Automation does not enforce every concept count, ownership decision, or line threshold.
