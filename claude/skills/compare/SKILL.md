---
name: compare
description: Compare the cost per answer before and after kv-cache-guard changed settings
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *) PowerShell(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" compare`

Show this to the user as it is, in a code block.
