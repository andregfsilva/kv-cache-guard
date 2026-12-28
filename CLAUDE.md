# Working on kv-cache-guard

This plugin changes people's settings without asking again, so a wrong change is worse than a missed saving. When a
value, a file or a log is unclear, leave things as they are.

- `src/usage.mjs` reads Claude Code's logs: prices, totals, causes. Every answer counts once.
- `src/compaction.mjs` models a compaction: the rule, the replay of chats, the choice of a size. The PreCompact hook
  uses the same arithmetic as the replay; a test keeps them equal. `restarts` holds two sizes of a chat after a summary:
  `now`, as this user gets it, and `held`, with the hook, which stops summaries in advance.
- `src/outputs.mjs` decides when long command output goes to a file. It goes one step at a time, on evidence from the
  step before, because how often Claude needs the rest cannot be predicted.
- `src/lifetime.mjs` prices each chat with a prompt cache of five minutes and of an hour, from the pauses in it. What the
  logs cannot tell counts against five minutes, because Claude Code's own hour is the choice for a subscription.
- `src/advice.mjs` says what each choice saves, alone and together. Together means one replay, never a sum.
- `src/tune.mjs` changes settings and takes them back, runs once a week, and holds both hooks.
  `src/config-file.mjs` does the careful file edits and the locks. In the record, `previous` is a value that the user
  handed over, an entry without `value` is one that we took out, and `rollback` is the record from before a change that
  is being saved.
- `src/engine.mjs` is for Pi and Antigravity only. `adapters/` holds the command and the Pi extension.
- `claude/skills/recall` is the only skill that Claude starts itself. It has no code: the light agent searches the logs
  with one `grep` line. It is here because users want it, not as a proven saving.
- `claude/` holds the light agent and the slash commands. Root folders called `agents` and `skills` would also be
  loaded by Antigravity, which has other tool names.

Rules:

- No runtime dependencies. No regular expressions in the engine. Reports and saved files hold numbers only.
- A feature is on by default only if a replay of real logs shows a saving in the low case too.
- `npm test` before and after a change. Tests use a temporary `HOME`; never try the installer on a real one first.
- `KVG_ROOT=<other copy> npm test` runs the same tests against another version. A new regression test must fail there,
  so it has to reach the code through `ROOT`: `import "../src/…"` always loads this copy.
- The version comes from `package.json`; a test keeps the other manifests and the README equal to it.

## Lessons

- **Version 1 reported millions of saved tokens and saved none.** Cause: it counted what it blocked, not what the
  model did next. Of 477 blocks in a replay of real logs, 2 were right. Instead: replay the logs, count cost per answer.
- **Compacting early made chats dearer.** Cause: the model assumed that a chat restarts at 80,000 tokens; real ones
  restart at about 106,000. Instead: take sizes from the logs before trusting a simulation.
- **A summary written in advance leaves a much larger chat**, because it keeps some 88,000 characters word for word
  (`compactMetadata.precomputed` marks it). Once the hook stops them the logs no longer show that this user would get
  them, so the record remembers it. In a live test, use a window of 200,000 or more: at 100,000 and 150,000 Claude Code
  2.1.358 wrote none in advance.
- **The audit told people on five minutes to stay there, although an hour was up to 45% cheaper.** Cause: it corrected
  the logged price for what the other lifetime would have kept, and forgot that this text would not be written again.
  Instead: rebuild each request for the other setting and price that. A test compares it with a chat that ran that way.
- **Two more cache ideas that do not pay (tested on real logs, December 2026).** A compaction rule that also counts
  how long the chat already runs: the best of 168 variants, picked with hindsight, saves 3.4%, the same as the plain
  rule, and the one that won on the older chats did worse on the newest. Keeping the cache alive with a small request
  every 55 minutes while the user is away: 0.7 to 1.3% from only 27 cases, and the computer has to stay awake. Do not
  build either.
- **Tried on the same logs and not worth it** (shares of all cost, December 2026):
  - A lower limit for file reads or connector results costs 0.1 to 0.8% more: Claude later used the part beyond the limit
    in about 8 of 10 cases.
  - A compaction window of its own for the light agent is no better than the general one.
  - Letting agents that start together wait for the first one's cache saves 0.2%.
  - Waiting longer between two looks at a running job saves 0.1%.
  - Scripts that Claude writes a second time cost 0.5%, and nothing prevents that automatically.
  - Sending general-purpose agents to the light one with a hook: in auto mode, Claude Code can refuse a call that a hook
    changed.
- **The transcripts' `api-request` rows omit most tool results.** Do not use them to decide what was in context.
- **The compaction hook did nothing in the home folder.** Cause: there, the project's settings file is the user's own,
  so our own value looked like the project's. Instead: compare resolved paths.
- **Tests that pass at once prove little.** Of 14 deliberate mistakes in new code, 4 went unnoticed at first. Instead:
  break the code in a scratch copy and check that a test fails.
- **A new rule looked better than it was.** Cause: it was compared with a fixed size at its own window. Instead:
  compare with the best alternative. Test it on chats of different lengths: identical ones all end at the same moment,
  which hides or exaggerates an effect.
- **What a blocked compaction does (checked live, 2.1.358).** It costs nothing, and Claude Code asks again before each
  request. It also stops the summary that is normally written in the background, so the later one makes the user wait.
  The transcript is often one answer behind when the hook runs, so with large steps a compaction comes one or two steps
  later than the rule says. What the hook prints when it lets go becomes instructions for the summary, so print nothing.
- **Subagents share `session_id` and `transcript_path` with the main chat.** Use `agent_id`; their own log is in
  `<transcript without .jsonl>/subagents/`.
- **The audit's estimate would have shrunk to nothing after the install.** Cause: later chats already contain the
  saving. Instead: judge on chats that did not offer the light agent yet; `agent_listing_delta` rows show that per chat.
- **The slash commands print through the same limit for command output that we lower.** Keep `audit` under 8,000
  characters; a test checks it.
- **Undo found nothing to undo.** Cause: the record was in `~/.cache`, which people empty and containers do not keep,
  while the settings stayed. Instead: keep it next to the settings, in `~/.claude/kv-cache-guard`.
- **The settings came back after an uninstall.** Cause: the record that says "off" was deleted while Claude Code still
  had the plugin, or while a run was measuring. Instead: `forget` only when neither is the case. Sessions that are still
  open keep the hooks of a removed plugin, too: its folder then holds `.orphaned_at` (documented), and `isDue` checks that.
- **Nobody read what was changed.** Cause: `claude -p` in a script also starts the SessionStart hook, and took the
  message. Instead: `CLAUDE_CODE_ENTRYPOINT` (not documented) starts with `sdk` there.
- **Users never saw the message of an async hook.** Instead: a normal SessionStart hook that prints `systemMessage` at
  once, and the work in a detached process.
- **Blocking a connector did nothing.** Cause: `deniedMcpServers` needs the exact display name, such as
  `claude.ai Slack`, not the prefix of its tools.
- **A hook works in the terminal and not in an app.** Cause: apps may start with a minimal `PATH` without `node`.
  Instead: check with `env -i HOME="$HOME" "$SHELL" -lc 'command -v node'`.
- **On Windows the light agent would have had no shell.** Cause: there the shell tool is called `PowerShell`, and `Bash`
  exists only with Git Bash. Instead: name both; Claude Code skips a listed tool that is not available.
- **Parallel runs lost changes.** Cause: read, change and write in separate processes. Instead: `withLock`, and start
  over when the file changed meanwhile. The lock of a killed run counts for ten minutes. A process id would tell sooner,
  but `~/.claude` is often shared with containers, where the id of a live run looks dead.
- **A run that was cut off gave up our settings for good.** Cause: the record is written before the settings, so a change
  that never arrived looked like one that the user had removed. Instead: keep both sides in the record until the settings
  are saved, and let the settings tell which one is true. A test kills the run before each of its file changes.
- **One run with a wrong clock stopped all later ones.** Cause: `now - stored < limit` also holds for a time in the
  future. Instead: a stored time in the future counts as unknown, also for locks and file dates.
- **Another program's save was lost.** Cause: the last look at the file came before writing the temporary one. Instead:
  write that first, then compare, then rename.
- **A read-only file was replaced.** Cause: a rename needs rights on the folder, not on the file. Instead: ask
  `readOnly` first.
- **Temporary files and backups stayed behind, and settings can hold secrets.** Instead: put our name in the file name,
  and remove only exact matches: another program's file may differ by one character.
- **A setting was left alone and the user never knew what they missed.** Instead: every reason not to act is said in
  `audit` and `apply`, with the way out.
- **Trying hooks live without touching your own settings.** Copy the plugin, put `HOME=<temporary folder>` in front of
  the hook commands, and start `claude --plugin-dir <copy>`. `--no-session-persistence` leaves no transcript for the
  hook to read, and another `CLAUDE_CONFIG_DIR` is not logged in. A Python helper must not be named like a standard
  module: `tty.py` broke `pty`.
- **Check behaviour in the vendor's docs, not from memory.** Version 1 set `autoCompactWindow` to 85000 while the
  documented minimum is 100000.
- **A skill with `allowed-tools` asks the user before Claude may start it (checked live, 2.1.358).** Instead: leave it out
  and use only commands that run without a question. In `~/.claude/projects/<this project>` those are `grep`, `ls`, `cut`,
  `fold` and `head`, but not `rg`, `grep -P`, `cd`, variables, or the folder of another project.
- **A search that was right in every practice chat found 1 in 6 messages in real logs.** Cause: copies of requests and long
  texts filled its output. Instead: also try it on real logs, and print rates only.
- **Trying a skill without cost.** Start the real `claude` with a temporary `HOME` and `ANTHROPIC_BASE_URL` set to a small
  scripted server on 127.0.0.1: it shows what runs, what needs permission and what the agent is told. In live sessions,
  `CLAUDE_CODE_SHELL_PREFIX` can give only the shell another home folder.
