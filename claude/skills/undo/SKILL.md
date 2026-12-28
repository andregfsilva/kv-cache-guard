---
name: undo
description: Take back every setting kv-cache-guard changed and stop changing settings
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *) PowerShell(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" undo`

Tell the user what was taken back. Settings the user changed since then were left alone.
