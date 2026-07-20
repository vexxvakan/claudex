---
description: Select the Codex context profile used by Claudex for this Claude Code session.
argument-hint: '[1m|252k]'
disable-model-invocation: true
---

The Claudex control hook should handle this command before model invocation.
If this text reaches the model, tell the user that the Claudex plugin hook is unavailable
and do not claim that the context window changed.
