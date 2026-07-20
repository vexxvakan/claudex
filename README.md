# Claudex

> Keep Claude Code. Embrace Codex.

Claudex is a small local bridge that lets **Claude Code** use your **ChatGPT / Codex subscription** through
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
them every time you open a terminal. The recommended personal setup is
`~/.claude/settings.json`, which applies to your Claude Code sessions across projects.

Add this `env` object to that file. If the file already has settings, merge this object
into it instead of replacing the file:

```json
{
	"env": {
		"ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
		"ANTHROPIC_AUTH_TOKEN": "local",
		"CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1",
		"ENABLE_TOOL_SEARCH": "true"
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

Open `/model` to select any built-in Claude model or one of the six Claudex routes.
The unsuffixed GPT routes use Codex's standard 272K input context. Choose the
corresponding `-1m` route when the task needs the selectable 1.05M context:

| Gateway route | Model id                  |
| ------------- | ------------------------- |
| Sol           | `claude-gpt-5.6-sol`      |
| Sol [1M]      | `claude-gpt-5.6-sol-1m`   |
| Terra         | `claude-gpt-5.6-terra`    |
| Terra [1M]    | `claude-gpt-5.6-terra-1m` |
| Luna          | `claude-gpt-5.6-luna`     |
| Luna [1M]     | `claude-gpt-5.6-luna-1m`  |

The `claude-gpt-*` ids satisfy Claude Code's gateway discovery contract. Claudex maps
them to the corresponding `gpt-*` Codex models; they remain distinct from Claude's
built-in Haiku, Sonnet, Opus, and Fable routes.

GPT routes advertise the model's 128K maximum output. Claude Code commonly requests
32K through Anthropic's `max_tokens`, but Codex app-server has no per-turn output-limit
field, so Claudex does not lower Codex's server-managed output ceiling to that request.
Native Claude routes continue to pass `max_tokens` through unchanged.

When upgrading from older model ids, remove
`~/.claude/cache/gateway-models.json` once and restart Claude Code so discovery cannot
fall back to stale entries.

### 5. Install the Claude Code plugin

The plugin adds session controls without replacing Claude Code's built-in commands:

```text
/claudex:fast
/claudex:contextwindow [1m|252k]
```

Add this repository as a Claude Code marketplace, then install the plugin:

```sh
claude plugin marketplace add vexxvakan/claudex
claude plugin install claudex@claudex
```

During local development, load the checkout directly instead:

```sh
claude --plugin-dir ./plugin
```

Fast mode selects Codex's priority service tier, which has increased usage. Context
selection is scoped to the current Claude Code session. `1m` selects the 1.05M
profile; `252k` selects the Codex-standard profile and reports its actual limits:
272K configured, 258.4K effective, and compaction at 244.8K.

Run the same control command twice within five minutes to confirm a change. Fast mode
changes only the service tier on the existing Codex thread. A context change starts a
new physical thread with the complete current history. When moving oversized history
to the standard profile, Claudex first compacts it under the long-context profile,
then resumes that new thread with the standard limits.

Claude Code's footer continues to show the route selected in `/model`; plugin hooks
cannot rewrite that picker label. The command confirmation reports the server-side
context override Claudex will actually use.

Claude Code namespaces installed plugin skills, so the supported commands include the
`claudex:` prefix. The plugin payload lives in [`plugin/`](plugin/), while
`.claude-plugin/marketplace.json` is the repository-level catalog Claude Code requires
for installation.

### 6. Make one small request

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

| Variable                   | Purpose                                                               |
| -------------------------- | --------------------------------------------------------------------- |
| `PORT`                     | Run the bridge on another local port, such as `PORT=8790 bun run dev` |
| `CLAUDEX_MODEL`            | Set a server-side gateway model override                              |
| `CLAUDEX_REASONING_EFFORT` | Set `low`, `medium`, `high`, or `max` for the gateway                 |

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
`ANTHROPIC_BASE_URL`. The recommended settings pattern above sets
`ENABLE_TOOL_SEARCH=true` on the Claude Code process so eligible tools load on demand.
Claude Code still owns the actual tool permission and execution flow.

### Temporary diagnostic override

For a one-off test, you can still override the settings file from the shell. This is
handy for debugging, but it is intentionally not the normal setup:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 \
ANTHROPIC_AUTH_TOKEN=local \
ANTHROPIC_MODEL=claude-gpt-5.6-luna \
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
