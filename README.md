# Claudex

> Keep Claude Code. Embrace Codex.

Claudex is a small local bridge that lets **Claude Code** talk to **Codex** through
the Anthropic Messages API it already understands. Your prompts, tools, permissions,
skills, and shell workflow stay where they are. Only the model endpoint changes.

```text
                 your existing workflow
  Claude Code  ------------------------------>  Claude Code tools and permissions
       |
       |  Anthropic Messages API
       v
  Claudex (127.0.0.1)  ---------------------->  Codex app-server
       |
       +--> native Claude models can still pass through normally
```

Claudex is deliberately local. It does not replace Claude Code as the agent, and it
does not ask you to rebuild your harness around a new tool protocol.

## The short version

You need three things:

1. Claude Code installed and signed in.
2. Codex installed and signed in.
3. Bun 1.3.14 or newer.

Then:

```sh
bun install --frozen-lockfile
bun run dev
```

In another terminal, after the one-time Claude Code setting below:

```sh
claude
```

That is the whole switch. The two terminals are intentional: Claudex stays running
as the local bridge while Claude Code remains your normal interactive client.

## From zero

### 1. Install and sign in to the clients

Install Claude Code using the [official Claude Code setup guide](https://docs.anthropic.com/en/docs/claude-code/getting-started).
Start `claude` once and complete its sign-in flow. Claudex uses the Claude Code
installation to discover the client configuration it needs for native Claude requests.

Install Codex using the [official Codex CLI guide](https://help.openai.com/en/articles/11096431),
then sign in:

```sh
codex --login
```

Claudex uses the Codex app-server bundled with this project. Your existing Codex login
is still the source of authentication; Claudex does not need you to copy an API key
into the repository. If you use a custom `CODEX_HOME`, export it before starting
Claudex.

Check the tools are visible in the same shell you will use for setup:

```sh
command -v claude
command -v codex
claude --version
codex --version
bun --version
```

### 2. Get Claudex ready

From this checkout:

```sh
bun install --frozen-lockfile
```

The lockfile is part of the project. Keep the frozen install; it prevents a casual
dependency update from becoming part of your first run.

### 3. Start the local bridge

Terminal one:

```sh
bun run dev
```

Wait for a `server.ready` message. The default listener is:

```text
http://127.0.0.1:8787
```

Claudex initializes Codex and checks authentication before opening that listener. If
startup fails, fix the client login or `PATH` issue first; Claude Code cannot connect
to a bridge that never became ready. A quick health check is:

```sh
curl http://127.0.0.1:8787/health
```

Expected response:

```json
{ "status": "ok" }
```

### 4. Point Claude Code at Claudex once

Claude Code can load these values from its settings, so you do not need to export
three variables every time you open a terminal. The recommended personal setup is
`~/.claude/settings.json`, which applies to your Claude Code sessions across projects.

Add this `env` object to that file. If the file already has settings, merge this object
into it instead of replacing the file:

```json
{
	"env": {
		"ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
		"ANTHROPIC_AUTH_TOKEN": "local",
		"ANTHROPIC_MODEL": "gpt-5.6-luna"
	}
}
```

For a repo-specific setup, use `.claude/settings.local.json` at the repository root
instead. This is useful when you want normal Claude models everywhere else. Keep the
file out of version control; it is a personal machine setting, not project source.

With either setup, start the bridge in terminal one and run Claude Code normally in
terminal two:

```sh
claude
```

`local` is the token Claudex expects for its loopback endpoint. It is not your
Anthropic or OpenAI credential.

Claude Code's [`settings.json` documentation](https://code.claude.com/docs/en/settings)
covers the available user, project, and local scopes. After editing settings, use
`/status` inside Claude Code to confirm the file was loaded.

To try another gateway model, change only `ANTHROPIC_MODEL`:

| Gateway route        | Model id                         |
| -------------------- | -------------------------------- |
| Sol                  | `gpt-5.6-sol`                    |
| Terra                | `gpt-5.6-terra`                  |
| Luna                 | `gpt-5.6-luna`                   |
| Long-context variant | Append `-1m[1m]` to the model id |

The model picker can also discover the gateway models through `GET /v1/models`.
Use the ids shown there rather than older `anthropic-gpt-*` aliases.

### 5. Make one small request

After restarting Claude Code, verify the complete path with a tiny prompt:

```sh
claude -p 'Reply with exactly CLAUDEX_OK. Do not use tools.'
```

If the response is `CLAUDEX_OK`, Claude Code reached the local bridge, Claudex reached
Codex, and the response made the trip back through the unchanged Claude Code client.

## What stays the same

- Claude Code remains the agent and the user-facing interface.
- Claude Code still owns permissions and executes its client-defined tools.
- Existing prompts, skills, hooks, and project instructions remain in place.
- Native Claude model names such as `haiku`, `sonnet`, and `opus` remain available.
- GPT conversations can resume through Claudex across normal turns and restarts.

What changes is the model behind the Anthropic-compatible endpoint. That is the point:
you can test Codex without first migrating every surrounding piece of your workflow.

## Optional server switches

Claudex has useful defaults. These variables control the bridge process itself; they
are not required for the Claude Code setup above.

| Variable                   | Purpose                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `PORT`                     | Run the bridge on another local port, such as `PORT=8790 bun run dev`    |
| `CLAUDEX_MODEL`            | Set a server-side gateway model override                                 |
| `CLAUDEX_REASONING_EFFORT` | Set `low`, `medium`, `high`, or `max` for the gateway                    |
| `ENABLE_TOOL_SEARCH=true`  | Re-enable Claude Code's client-side tool discovery for a custom endpoint |

If you change `PORT`, change `ANTHROPIC_BASE_URL` to match it. Keep the address on
`127.0.0.1` unless you have a specific reason to expose the service; the default is
local on purpose.

## Troubleshooting

### Claudex exits before `server.ready`

Usually one of the two clients is not available to the process that launched Bun.
Check `command -v claude`, complete the Claude Code sign-in, and run `codex --login`.
If you use multiple shells, compare their `PATH`, `HOME`, and `CODEX_HOME` values.

### Claude Code returns `401`

Make sure the Claude Code process uses the same local token as the bridge:

```sh
ANTHROPIC_AUTH_TOKEN=local
```

This is Claudex's local guard, not a provider credential.

### Claude Code cannot connect

Confirm the bridge is still running and that both terminals use the same port:

```sh
curl http://127.0.0.1:8787/health
```

For a different port, start with `PORT=<port> bun run dev` and point
`ANTHROPIC_BASE_URL` at that port.

### Tools or discovery behave differently

Claude Code disables some client-side discovery features when it sees a custom
`ANTHROPIC_BASE_URL`. Start Claudex with `ENABLE_TOOL_SEARCH=true` when you need that
behavior. Claude Code still owns the actual tool permission and execution flow.

### Temporary diagnostic override

For a one-off test, you can still override the settings file from the shell. This is
handy for debugging, but it is intentionally not the normal setup:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 \
ANTHROPIC_AUTH_TOKEN=local \
ANTHROPIC_MODEL=gpt-5.6-luna \
claude -p 'Reply with exactly CLAUDEX_OK. Do not use tools.'
```

## Privacy and boundaries

- The HTTP server binds to loopback by default.
- Codex authentication stays with Codex's own app-server and `CODEX_HOME`.
- Claude authentication stays with Claude Code's credential store or the supported
  environment overrides.
- Claudex does not log prompts, tool contents, or credentials.
- A small private config under `~/.claudex` stores the client metadata needed to start;
  it does not store conversation text.

Treat the local endpoint like any other local development service: do not bind it to a
public interface unless you have added your own access controls.

## Development commands

```sh
bun run fmt      # format authored files
bun run check    # type-check
bun run lint     # lint source
bun test         # focused unit tests
bun run build    # compile the distributable and bundle its Codex sidecar
```

For the protocol boundary and deeper behavior, see [`docs/architecture.md`](docs/architecture.md).
For current live Claude Code proof, see [`docs/VERIFICATION.md`](docs/VERIFICATION.md).
