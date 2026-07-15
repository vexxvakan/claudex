# Dependency Changes

## Approval Boundary

Adding, upgrading, replacing, or removing a direct dependency requires explicit user approval. Before asking, identify the concrete need, standard-library or existing-stack alternative, package name, intended exact version, bundle/native impact, and migration cost.

## Approved Bun Operations

After approval and registry verification:

```bash
bun add --exact package@1.2.3
bun add --dev --exact package@1.2.3
bun remove package
```

Use the actual verified version, not the example. Review both `package.json` and `bun.lock`. Do not use `bun update` across the whole tree as a casual way to change one package.

## Exactness

Direct JavaScript specifications must be numeric exact versions such as `1.2.3` or an exact prerelease. Reject ranges, tags, Git references, and floating aliases. Local workspace or file packages require a deliberate documented exception and approval.

Cargo behaves differently: `version = "2.11.5"` is a compatible requirement while `Cargo.lock` pins the resolved crate. Use `=2.11.5` only when the user explicitly requires an exact Cargo constraint and the ecosystem tradeoff has been considered.

## Upgrade Review

1. Query the registry for the current version.
2. Read official release and migration notes.
3. Identify crossed majors and peer/runtime requirements.
4. Check Bun, Node, Rust, platform, and Tauri compatibility.
5. Apply the narrowest approved change.
6. Search for deprecated APIs and config changes.
7. Run check, test, frontend build, Tauri build, and relevant live behavior.

Do not dismiss lockfile churn as noise. Unexpected package families, lifecycle scripts, native binaries, or source URLs need review.

## Failure Recovery

Do not delete the lockfile first. Reproduce with the current lock, inspect the dependency tree and tool versions, then make the smallest repair. Never introduce a second package manager to work around a Bun issue without approval.
