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
Start `claude` once and complete its sign-in flow. Claudex has no Anthropic login of
its own. For native Claude passthrough, it reads Claude Code's existing platform
credential store into process memory and returns OAuth rotations to that same store.
It does not copy the credential into `~/.claudex` or another environment variable.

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

Before opening that listener, Claudex checks Claude Code's existing credential store
locally and then initializes the authenticated Codex app-server. The Claude check is
read-only: startup does not refresh credentials or contact Anthropic. Successful
startup logs `claude.auth.ready`, `codex.process.ready`, and then `server.ready`. If a
login is unavailable, Claudex exits before starting the listener. A quick health
check is:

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

Open `/model` to select any built-in Claude model or one of the three Claudex routes.
Each GPT route defaults to Codex's standard 272K input context. Use
`/claudex:contextwindow 1m` when the current Claude Code session needs the 1.05M
profile:

| Gateway route | Model id               |
| ------------- | ---------------------- |
| Sol           | `claude-gpt-5.6-sol`   |
| Terra         | `claude-gpt-5.6-terra` |
| Luna          | `claude-gpt-5.6-luna`  |

The `claude-gpt-*` ids satisfy Claude Code's gateway discovery contract. Claudex maps
them to the corresponding `gpt-*` Codex models; they remain distinct from Claude's
built-in Haiku, Sonnet, Opus, and Fable routes.

GPT routes advertise the model's 128K maximum output. Claude Code commonly requests
32K through Anthropic's `max_tokens`, but Codex app-server has no per-turn output-limit
field, so Claudex does not lower Codex's server-managed output ceiling to that request.
Native Claude routes continue to pass `max_tokens` through unchanged.

The removed context-specific model ids are not compatibility aliases. When upgrading,
select one of the three ids above, remove `~/.claude/cache/gateway-models.json`, and
restart Claude Code so discovery cannot fall back to stale entries.

### 5. Install the Claude Code plugin

The plugin adds session controls for the gateway and selects how Claude Code's built-in
`/compact` is handled:

```text
/claudex:compaction [claude|codex]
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
272K configured, 258.4K effective, and compaction at 244.8K. Confirmed controls are
stored privately under `~/.claudex`, survive gateway restarts, and clear at session end.

Claude Code derives `/context` from its active client-side model identity rather than
the gateway's `max_input_tokens` discovery field. Its `[1m]` model suffix makes the
meter show 1M, but the plugin hook cannot add or remove that suffix when a session-scoped
context control changes. After confirming a context change, the plugin reports the exact
`/model` command that synchronizes Claude Code's client-side meter. The `[1m]` text is a
Claude Code annotation stripped before inference; it is not another Claudex model or a
gateway alias. `/claudex:contextwindow` reports the app-server profile actually used for
subsequent Codex turns.

Run `fast` or `contextwindow` twice within five minutes to confirm a costly change.
`compaction` changes immediately; omit its argument to report the current mode. Fast mode
changes only the service tier on the existing Codex thread. A context change starts a new
physical thread with the complete current history. When moving oversized history to the
standard profile, Claudex first compacts it under the long-context profile, then resumes that
new thread with the standard limits.

Compaction defaults to `claude`. In that mode, Claudex recognizes Claude Code's exact
built-in `/compact` envelope, removes tools from the summary turn, and replaces oversized
historical tool results and generated skill references until its preflight estimate fits below
244.8K. If Codex still rejects that summary turn, Claudex returns the failure directly instead
of starting native recovery behind Claude Code's progress bar.

In `codex` mode, built-in `/compact` runs one `thread/compact/start` operation on the
existing physical Codex thread and waits up to ten minutes. Claudex emits the returned
encrypted context as an Anthropic compaction block, then runs a tool-free compatibility
summary on that already-compacted thread because Claude Code still requires `<summary>`
text to finish its command. Current app-server versions store the opaque encrypted item in
the committed local Codex rollout but do not forward it through the public compaction item
notification, so Claudex reads that one item from the app-server-provided rollout path. It
does not decrypt, rewrite, or log the item. The next normal turn is rebound to the same
physical thread, including across a gateway restart. An unbound session fails with guidance
instead of seeding a replacement thread or silently falling back to Claude mode. Claudex
reports before/after usage when Codex supplies it, but does not enforce a reduction ratio or
invoke a second native pass.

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

## Claude Desktop limitation

Claude Desktop does not use `ANTHROPIC_BASE_URL` from `~/.claude/settings.json` for
provider routing. Its supported local third-party inference mode is a separate
deployment, not an additive provider, and it accepts only Anthropic model routes.
Claudex's `claude-gpt-*` routes therefore cannot be appended to Desktop's built-in
model picker today; use the Claude Code CLI for additive Claude and Claudex selection.
See Anthropic's [Desktop gateway guidance](https://code.claude.com/docs/en/llm-gateway-connect#desktop-app).

## What stays the same

- Claude Code remains the agent and the user-facing interface.
- Claude Code still owns permissions and executes its client-defined tools.
- Existing prompts, skills, hooks, and project instructions remain in place.
- Native Claude model names such as `haiku`, `sonnet`, and `opus` remain available.
- GPT conversations can resume through Claudex across normal turns and restarts.

What changes is the model behind the Anthropic-compatible endpoint. That is the point:
you can test Codex without first migrating every surrounding piece of your workflow.

## Optional port

The bridge listens on `127.0.0.1:8787` by default. `PORT` can change only the local
listener:

| Variable | Purpose                                                               |
| -------- | --------------------------------------------------------------------- |
| `PORT`   | Run the bridge on another local port, such as `PORT=8790 bun run dev` |

If you change `PORT`, change `ANTHROPIC_BASE_URL` to match it. Keep the address on
`127.0.0.1` unless you have a specific reason to expose the service; the default is
local on purpose.

## Troubleshooting

### Claudex exits before `server.ready`

Read the preceding `claude.auth.error` or `codex.startup.error`. Complete the official
Claude Code sign-in with `claude auth login`, or run `codex --login` for a Codex auth
failure, then start Claudex again. If you use multiple shells, compare their `PATH`,
`HOME`, and `CODEX_HOME` values.

### Native Claude requests report missing credentials

Confirm `claude auth status` reports `"loggedIn": true`. Claude Code currently stores
subscription credentials in macOS Keychain, `~/.claude/.credentials.json` on Linux
and WSL, and `%USERPROFILE%\.claude\.credentials.json` on native Windows. Claudex
uses those same locations and does not create a replacement credential store.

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
- Claude authentication stays with Claude Code. Native Claude passthrough necessarily
  holds its OAuth bearer token in memory while sending the request to Anthropic, then
  discards it with normal process state.
- OAuth rotation updates only the existing Claude Code store from which the token was
  read. Claudex does not create a login, credential copy, or credential environment
  variable.
- Claudex does not read any `CLAUDEX_*` environment configuration. Model and effort
  selections come from Claude Code requests; Codex account state comes from app-server.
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
