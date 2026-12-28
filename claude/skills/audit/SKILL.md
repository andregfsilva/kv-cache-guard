---
name: audit
description: Show where your Claude Code tokens go, from the logs on this computer
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *) PowerShell(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" audit`

Show this report to the user as it is, in a code block. Add at most three sentences on what matters most in it. Do not run anything else.
