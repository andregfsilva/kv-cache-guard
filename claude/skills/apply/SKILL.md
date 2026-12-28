---
name: apply
description: Apply the token-saving settings now, hand over a value you had set yourself, or add a choice by name
argument-hint: "[window | skills | output-limit | cache | agent-cache | sonnet-agents | block-connectors | effort-high | status-line]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *) PowerShell(node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" apply $ARGUMENTS`

Tell the user what changed and the trade-off of each choice, as printed. For each setting that was left alone, say why, what this plugin would choose, and how to hand it over. That is for the user to decide: do not run anything else.
