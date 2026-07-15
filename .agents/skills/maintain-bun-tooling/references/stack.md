# Chosen Stack

`package.json` and `src-tauri/Cargo.toml` are authoritative. This table records the scaffold baseline; update it in the same change when direct stack versions change.

| Area                  | Technology                 | Baseline                                                                    |
| --------------------- | -------------------------- | --------------------------------------------------------------------------- |
| Desktop shell         | Tauri JS API / CLI         | 2.11.1 / 2.11.4                                                             |
| Native crate          | Tauri / tauri-build        | 2.11.5 / 2.6.3                                                              |
| UI runtime            | React / React DOM          | 19.2.7 / 19.2.7                                                             |
| Routing               | TanStack Router            | 1.170.18                                                                    |
| Async resource state  | TanStack Query             | 5.101.2                                                                     |
| Accessible primitives | Base UI React              | 1.6.0                                                                       |
| Styling               | Tailwind CSS / Vite plugin | 4.3.2 / 4.3.2                                                               |
| Icons                 | Lucide React               | 1.24.0                                                                      |
| Class composition     | clsx / tailwind-merge      | 2.1.1 / 3.6.0                                                               |
| Language              | TypeScript                 | 7.0.2                                                                       |
| Bundler               | Vite / React plugin        | 8.1.4 / 6.0.3                                                               |
| Package manager       | Bun                        | `bun.lock` is authoritative                                                 |
| Native language       | Rust 2024                  | stable for product work; floating nightly for critical branch coverage only |
| Task runner           | Just                       | root `Justfile`                                                             |

## Responsibility Boundaries

- React renders interaction and owns transient UI state.
- TanStack Router owns URL and navigation state.
- TanStack Query owns asynchronous resource state.
- `src/api/` owns typed transport adapters.
- Tauri commands validate and translate the webview boundary.
- Rust domain modules own native behavior and durable local operations.
- Base UI owns composite interaction semantics; local wrappers own appearance.
- Tailwind tokens own visual roles and themes.

Do not add overlapping libraries without first showing why the current owner cannot handle the requirement.
