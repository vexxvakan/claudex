---
name: verify
summary: Drive a temporary Claudex server through its HTTP surface
---

1. Build with `bun run build` before launching.
2. Start on an unused port: `PORT=<port> bun run start`; do not disturb an existing server.
3. If real command discovery or `$HOME/.claudex/config.json` is unavailable, use an isolated `HOME` and `PATH` containing executable fixtures with the Claude callback/token endpoint + one UUID and the Codex token endpoint + one `app_...` ID.
4. Drive `/health`, authenticated/unauthenticated `/v1/models`, malformed `/v1/messages`, then live GPT and native Claude message flows when credentials are available. Never print credentials.
5. Stop the temporary server and remove fixtures. Run repository gates separately; they are not runtime verification.
