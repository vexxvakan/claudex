---
description: Select Claude Code or Codex app-server compaction for this Claudex session.
argument-hint: '[claude|codex]'
disable-model-invocation: true
---

The Claudex control hook should handle this command before model invocation.
If this text reaches the model, tell the user that the Claudex plugin hook is unavailable
and do not claim that the compaction mode changed.
