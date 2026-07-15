# Ownership And Layout

## Web Ownership

Use the existing owners rather than adding generic layers:

```text
src/
  main.tsx          browser entry
  app/              providers, shell, router wiring
  routes/           route entries and route-local code
  components/ui/    shared Base UI wrappers
  api/              typed transport and native adapters
  lib/              small framework-neutral shared helpers
```

- Keep feature code with its route or feature owner.
- Do not import another feature's private code.
- Promote code to a shared owner only when a second real consumer exists.
- Do not create empty directories or generic catch-all utility folders.

## Rust Ownership

Keep `main.rs` and `lib.rs` to entry and wiring. Put native behavior in named domain modules. Keep Tauri commands thin: validate, call domain behavior, map errors, and serialize deliberate DTOs.

## Modules And Exports

- Export one primary value or component per module plus its colocated types and constants.
- Permit one related multipart UI wrapper family in a module.
- Do not add barrels, export hubs, wildcard re-exports, or Rust `pub use` flattening.
- Import the file or module that owns the symbol.
- Keep generated code in its designated directory, commit it, and regenerate it through the owning tool. Never hand-edit it.

## Import Grammar

- Use `@vakan-app/` for imports crossing source owners.
- Use `./` for sibling files.
- Do not traverse parent directories across ownership boundaries.
- Use `node:` for Node built-ins.
- Include `.ts` only where Node or Bun executes TypeScript directly; omit it for bundled browser imports.
- Keep platform and package imports before one blank line and repository imports after it.

Keep the `@vakan-app/*` mapping synchronized between TypeScript, Vite, Oxlint resolution, tests, and specialist audits.
