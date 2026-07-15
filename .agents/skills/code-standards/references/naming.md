# Naming And Complexity

## Files And Directories

- Use `kebab-case` for authored TypeScript files and web directories.
- Use `snake_case` for Rust modules and files.
- Permit framework or tool-required names such as `main.rs`, `lib.rs`, `index.tsx`, and `vite-env.d.ts`.
- Reserve `.test.ts` for Bun tests and `.test.tsx` for Playwright component tests.
- Do not use generic `.component`, `.service`, `.util`, `.types`, or `.model` filename suffixes. Let directories carry context.

## Functions And Components

- Name every exported authored operation, hook, and handler with exactly two concepts: verb plus noun.
- Render TypeScript operations as `camelCase`, such as `loadWorkspace` or `resolveTheme`.
- Render Rust operations as `snake_case`, such as `load_workspace` or `resolve_theme`.
- Permit a one-word private helper when its local meaning is clear.
- Permit tool-required entrypoints such as `main`.
- Name components with noun `PascalCase`, such as `TaskList` or `WorkspaceSidebar`.
- Name callable props with the same two-concept grammar, such as `onSubmit` or `onRetry`.

## Variables And Types

- Use a singular noun for one value and a plural noun for a collection.
- Prefix booleans with `is`, `has`, `can`, or `should`.
- Name event parameters `event`.
- Limit abbreviations to established forms such as `id`, `url`, `api`, and `ui`.
- Name types with semantic noun `PascalCase`; treat acronyms as words, such as `ApiClient`.
- End error classes and error enums with `Error`.
- Use `Props` only for a component contract.
- Use `camelCase` runtime constants. Reserve `SCREAMING_SNAKE_CASE` for externally defined protocol constants.

## Size And Complexity

- Review cohesion at 250 nonblank lines and split product files before 400.
- Exclude tests, fixtures, generated files, and declarative data from file-size limits.
- Limit a function to 60 nonblank lines, nesting depth four, cyclomatic complexity twelve, and four positional parameters.
- Replace a fifth positional parameter with a named readonly parameter object or decompose the operation.

Concept counts and line thresholds are review obligations. Do not pretend the linter proves them.
