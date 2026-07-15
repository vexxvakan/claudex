---
name: maintain-bun-tooling
description: Maintain Vakan's Bun package workflow, exact JavaScript dependency pins, lockfile, package scripts, Justfile commands, and stack upgrades. Use when adding, removing, or updating packages; changing build commands; diagnosing install drift; verifying chosen versions; or editing package.json, bun.lock, or Justfile.
---

# Maintain Bun Tooling

Keep one package manager, exact direct dependency versions, and a small stable command surface.

**REQUIRED CORE SKILL:** Load `code-standards` before changing product checks, lint, formatting, tests, coverage, hooks, or CI.

## Workflow

1. Inspect `package.json`, `bun.lock`, `Justfile`, relevant config files, and the installed dependency tree before changing tooling.
2. Determine whether the request changes dependencies or only code/config. Do not add, replace, or upgrade a dependency without explicit user approval.
3. For an approved package change, verify the current release from the package registry and read migration notes for every crossed major version.
4. Use Bun with exact pins. Let Bun update `package.json` and `bun.lock`; never hand-edit the lockfile.
5. Keep package scripts as low-level tool entry points and keep `Justfile` as the stable repository command surface.
6. Run the stack audit, install with the frozen lockfile where supported, and execute every affected aggregate gate for upgrades.
7. Report exact versions changed, migration work performed, verification run, and anything not exercised live.

## Core Rules

- Use Bun only. Do not introduce npm, pnpm, Yarn, or a competing lockfile.
- Pin every direct JavaScript dependency to an exact numeric version; no `^`, `~`, tags, Git URLs, or floating aliases.
- Keep runtime packages in `dependencies` and build, type, test, or CLI packages in `devDependencies`.
- Do not modify generated or transitive entries in `bun.lock` by hand.
- Do not claim a version is latest from memory. Query the registry at the time of the approved upgrade.
- Upgrade one coherent stack area at a time when migrations are nontrivial.
- Preserve the root `Justfile` verbs and scoped command graph defined by `code-standards`.
- Keep `just` recipes thin and compositional; reusable logic belongs in a real script with tests.
- Do not hide a failing check with flags, ignored paths, or a replacement no-op script.
- Keep install and build commands free of secrets and unapproved outbound behavior.

## Read Before Editing

- Read [stack.md](./references/stack.md) for the chosen technologies and ownership boundaries.
- Read [dependencies.md](./references/dependencies.md) before any package or lockfile change.
- Read [commands.md](./references/commands.md) before changing scripts, Just recipes, CI entry points, or verification order.

## Audit

Run from the repository root:

```bash
node .agents/skills/maintain-bun-tooling/scripts/check-stack.mjs
just check
just lint
just test
just build
```
