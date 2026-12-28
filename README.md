# kv-cache-guard

Makes Claude Code use fewer tokens, without any work from you. **Installing it changes Claude Code settings**: when long chats are summarised (`autoCompactWindow`), how much of each skill's description Claude sees (`skillListingMaxDescChars`), how long a command's output may be before it goes to a file (`bashOutputMaxChars`), and how long the prompt cache lives (`promptCacheTtl`, `subagentPromptCacheTtl`). It picks the values from your own logs, leaves alone what you or your administrator set (unless you [hand yours over](#a-value-you-set-yourself)), tells you what it changed, and takes everything back with one command. It also adds an agent that Claude can pick for simple work, because it starts with less text, and a way for Claude to look things up in your earlier chats.

On the logs it was built with, this would have saved an estimated 9 to 13% of all cost. That comes from replaying one person's chats, not from a live comparison, so [your number will differ](#how-much-it-saves).

## Install

In a terminal:

```bash
claude plugin marketplace add andregfsilva/kv-cache-guard
claude plugin install kv-cache-guard@kv-cache-guard
```

Or inside Claude Code: `/plugin marketplace add andregfsilva/kv-cache-guard`, then `/plugin install kv-cache-guard@kv-cache-guard`.

It needs [Node.js](https://nodejs.org) 22 or newer (`brew install node` on macOS, `winget install OpenJS.NodeJS.LTS` on Windows). Without Node, or in an app that cannot find it, the plugin changes nothing and shows no errors. Tried on macOS with Claude Code 2.1.358; Linux and Windows are covered by automated tests only.

What happens then:

1. In your first new session it reads your Claude Code logs in the background, on your computer only. That takes a few seconds, or up to a minute with very large logs.
2. The next session you start lists each change it made.
3. About once a week it measures again. It adjusts only values it set itself; once you change one, it is yours.

With fewer than about 2,000 Claude responses in your logs it only shortens the skill descriptions, and decides about the rest later.

## What it does by itself

| | What changes | What you may notice |
| --- | --- | --- |
| **Summaries at the right moment** | Claude reads the whole chat again at every step, so long chats get dear. A summary costs money too. The plugin sets the size from which Claude Code summarises ("compacts") a chat, and then holds each summary back until the chat has spent as much on re-reading old text as a summary costs. It also stops summaries that Claude Code writes in advance, because these leave a much larger chat. | Long chats are summarised earlier than the default of about 367,000 tokens (on models with room for a million). You wait while the summary is written: some seconds, up to about a minute. Claude keeps less of the last messages word for word, so it opens a file again more often. If you prefer summaries in advance, set `precomputeCompactionEnabled` to `true`. |
| **Shorter skill descriptions** | Claude sees the first 150 characters of each skill's description instead of up to 1,536. | A skill whose description starts vaguely may be picked less often. In two test runs of 20 requests each, Claude picked the same skills as with the full text. |
| **Long command output to a file** | Above 30,000 characters, Claude Code saves a command's output to a file and shows Claude the start of it. The plugin lowers that limit, first to 20,000 characters and later to 8,000 at the lowest. It takes one step at a time, only while your logs show that Claude rarely needs the rest, and steps back when it does. | Claude opens the file or runs the command again when it needs more. On our logs it did so for about half of the outputs that were cut. |
| **A cache that lives as long as you need** | Claude Code keeps a chat in a cache for an hour or for five minutes. An hour costs more to write, and pays if you often come back after more than five minutes. The plugin sets the other lifetime, for chats or for subagents, only when your own pauses show that it saves more than 2%. With a gateway or a cloud provider it only tells you, because not each of them has both. | Often nothing: on our logs Claude Code's own choice was right. While the cache lives an hour, Claude Code may summarise a chat of over 200,000 tokens that you leave alone for about that long. With five minutes it does not. |
| **A light agent** | `kv-cache-guard:light` has files, commands and the web, but no skills or connectors. For the same small task its first request was 7,833 tokens, against 20,294 for a general-purpose agent. | Claude picks it by itself where it fits. The general-purpose agent stays available. |
| **Earlier chats, when needed** | When you refer to earlier work, Claude can start `kv-cache-guard:recall`. The light agent then searches this project's old chats on your computer, and only its answer comes into your chat: about 500 tokens in our tests. Until then, Claude sees one line of about 50 tokens. | The answer can be out of date. Claude Code deletes chats after 30 days unless you raise `cleanupPeriodDays`. It searches other projects only when you ask, and in the default permission mode Claude Code then asks you too. Nobody has measured whether it saves tokens. |

The plugin itself adds about 230 tokens to a chat, by Claude Code's own estimate (`claude plugin details`).

### A value you set yourself

The plugin leaves it alone. `audit` and `apply` then say why, what the plugin would choose, and how to hand it over. With your own `autoCompactWindow`, for example, summaries are not held back either. To let the plugin decide, run `/kv-cache-guard:apply` with the name:

| Name | Setting |
| --- | --- |
| `window` | `autoCompactWindow`, also where you set it per model or in `env` |
| `skills` | `skillListingMaxDescChars` |
| `output-limit` | `bashOutputMaxChars` or `BASH_MAX_OUTPUT_LENGTH` |
| `cache` | `promptCacheTtl` or `CLAUDE_CODE_PROMPT_CACHE_TTL` |
| `agent-cache` | `subagentPromptCacheTtl` or `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` |

It remembers your value, and `undo` puts it back. A variable that decides about the cache in all chats, such as `ENABLE_PROMPT_CACHING_1H` or `DISABLE_PROMPT_CACHING`, is yours to remove first. What an administrator set cannot be handed over, and a read-only settings file is never changed.

One thing it cannot see is a size given on the command line, with `claude --autocompact`. In such a chat a summary may come later than you asked. An agent of your own is never held back, because its definition can have a size too.

### Only when you ask

These change what you get, so they stay off until you run `/kv-cache-guard:apply` with the name:

| Name | Effect | Trade-off |
| --- | --- | --- |
| `sonnet-agents` | Subagents run on Sonnet unless Claude or their definition names a model. Explore and Plan keep their own. | Cheaper, but weaker on hard tasks. |
| `block-connectors` | Blocks the claude.ai connectors that you did not use in the last 30 days, and lists them by name. | Claude cannot use one until you take it off the list. |
| `effort-high` | Sets effort to high where you saved xhigh. | [Anthropic measured](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence) Claude Opus 5.5 on SWE-bench Pro: xhigh scored about 1.4 points above high, for 2.5 times the cost. |
| `status-line` | Shows the context size, when the cache expires, and what a rebuild would cost. | Uses no tokens. Never replaces a status line you already have. |

It never changes your main model, and never turns on something you turned off.

### Commands

| Command | |
| --- | --- |
| `/kv-cache-guard:audit` | Shows where your tokens go (cache, subagents, models, chat sizes, start-up text) and what each part of this plugin would save on your logs. |
| `/kv-cache-guard:compare` | Compares the cost per response before and after the change. Says "too early" below about 2,000 responses. |
| `/kv-cache-guard:undo` | Takes back every setting the plugin changed, and stops it. Values you changed since then stay. |
| `/kv-cache-guard:apply` | Measures and applies now. With a name, also hands over a value of yours or adds a choice. Also turns the plugin on again after an undo. |
| `/kv-cache-guard:recall` | Searches this project's earlier chats for what you type after it. Claude also starts it by itself. |

### Remove it

Run `/kv-cache-guard:undo` first, because Claude Code runs nothing when a plugin is removed and the settings would stay. Then:

```bash
claude plugin uninstall kv-cache-guard@kv-cache-guard
```

The plugin stays off if you install it again later, until you run `/kv-cache-guard:apply`. To make it forget everything, delete the folder `~/.claude/kv-cache-guard`.

Before each change, the plugin puts a copy of your settings file next to it (`settings.json.kv-cache-guard-backup-…`). It keeps the oldest copy and the two newest.

## How much it saves

Share of all cost at API list prices, estimated on the logs of one person: 21 days, 251 chats, 2,967 subagents and 32,553 responses, without the test sessions of this plugin.

| Part | Saves |
| --- | --- |
| Summaries from a better size | 2.5% |
| The same, written when needed and held back until they pay | 6.5% (perfect timing, known only afterwards: 11%) |
| Shorter skill descriptions | 2.9% |
| Command output over 20,000 characters to a file, the first step | 1.0% |
| Light agent, if Claude picks it every time it fits | 5.2% |
| **All automatic parts together** | **13% if Claude does that, 9.3% if it never picks the light agent** |
| With `sonnet-agents` and `block-connectors` too | 31% |

The parts overlap, so the total comes from one replay with all of them and is less than the sum. The cache lifetime adds nothing here, because Claude Code's own choice was right: the other one would have cost up to 12% more in chats, and 11% more in subagents. After a summary in advance, a chat restarts at about 106,000 tokens on these logs. For one that is written when it is needed we assume 85,000, until your own logs show it: only three were seen in chats that large, and by what they kept they would have restarted at 70,000 to 78,000. If chats restarted at 100,000, and subagents at 90,000 instead of the 75,000 we assume, holding back would save 5.1% instead of 6.5%. About half of these sizes is start-up text, so a shorter start also makes every summary cheaper.

**How it is estimated.** `audit` replays your chats request by request: what they cost, and what they would have cost with other settings. The size of a chat after a summary comes from your own summaries. A size for summaries is applied only when it saves more than 2%, saves on the newest 40% of the chats as well as on the older 60% it was chosen on, and still saves in 95% of 1,000 random draws of your chats. The limit for command output goes down only after 40 outputs were cut at the step before, and only if the next step still saves in 95% of such draws when Claude goes back to a file 1.5 times as often as it did. A cache lifetime has to pass the same tests as a size for summaries. Nobody outside Anthropic knows how a subscription counts the higher price of an hour, so five minutes must pay even if only half of it counts. In 95% of the draws, all automatic parts together save 10% or more on these logs, if Claude picks the light agent every time it fits.

**What was checked live.** In a real chat, Claude Code asked nine times whether it could summarise. An earlier version of the rule held it back eight times and let go at 254,000 tokens. Each step cost exactly what it should, so holding back is free. With the limit at 20,000, a command's output of 23,893 characters went to a file and Claude got 2,270. In another test Claude chose between the light and the general-purpose agent for eight tasks, and was right each time. After 20 agents that could have been light, `audit` uses how often Claude really picked it.

**Do the answers stay right?** Three small live tests:

- The light agent against general-purpose, on Sonnet, 6 small tasks with checkable answers, 3 runs each: 18 of 18 right against 17 of 18 (the miss was a refused permission, not a wrong answer), at 38% lower cost per task.
- The limit for command output, 4 tasks where the needed fact was in the part that was cut, 2 runs per setting: 8 of 8 right without a limit, at 20,000 and at 12,000 characters. In this hard case Claude made 1.0 to 1.25 extra calls per cut output and read back about half of the text.
- Summaries in advance against summaries when needed, on Haiku, two chats each of about 170,000 tokens, with 16 facts planted shortly before the summary. From memory, Claude knew all that the user had said and all that was announced as needed later, in both cases. Of the details nobody had announced it still knew 15 of 16 after a summary in advance and 10 of 16 otherwise; for the rest it said so, opened the files again, and then had all answers right.

**What is not known.** These are too few runs to exclude small differences, and none of the tasks tested a rule from CLAUDE.md. The logs are from one person who uses many subagents, and the replay assumes that Claude does the same work with either setting. With a subscription, list prices are a yardstick and not your bill.

### Why version 2 dropped the hooks of version 1

Version 1 blocked repeated file reads and shortened others, and reported large savings. We replayed 279 sessions with 32,369 tool calls through its real hooks. Of 477 blocks, 2 were right; most of the others refused a file that the agent had never seen. That made the work 0.6 to 1.2% dearer. With its main mistake fixed (mixing up agents) it lands between 0.2% dearer and 0.2% cheaper, and a perfect version could save 0.03%, because Claude rarely reads the same thing twice. So nothing runs per tool call any more. These are the same person's logs, and 589 of 4,523 file reads could not be rebuilt exactly.

## What we left out and why

| Idea | Why not |
| --- | --- |
| Rewriting all command output | JetBrains measured [rtk](https://blog.jetbrains.com/ai/2026/07/rtk-claude-code-token-savings/): 7.6% dearer at low effort, no difference at high effort. |
| Making Claude write tersely | JetBrains measured the [caveman skill](https://blog.jetbrains.com/ai/2026/07/speak-to-ai-agents-like-cavemen-tosave-tokens/): 8.5% fewer output tokens, where 65% was advertised. |
| Removing old tool results from a chat | [38 to 116% dearer](https://arxiv.org/abs/2611.22238) when cached text costs a tenth of new text. |
| Removing colour codes and repeated lines from output | Saves 0.15% at most on our logs. |
| Removing lines Claude has already seen | Saves 0.7% at most on our logs. |
| Summarising a chat before the cache expires | Did not save reliably: many chats are never opened again, and a summary leaves about 106,000 tokens. |
| Keeping the cache alive while you are away | Saves 0.7 to 1.3%, seen in only 27 cases, and your computer has to stay awake. |
| Lower effort for everyone | That is your choice. `effort-high` is there when you want it. |

## Pi and Antigravity

```bash
git clone https://github.com/andregfsilva/kv-cache-guard.git
cd kv-cache-guard
node install.mjs --dry-run   # shows every change, writes nothing
node install.mjs
```

This installs the plugin in Claude Code and Pi where it finds them, asks about `sonnet-agents` and `block-connectors`, and adds a `kv-cache-guard` command with the same commands as above. `node install.mjs --uninstall` undoes all of it.

- **Pi 1.12**: skips a repeated read when the same lines are still in the chat, starts large logs and lock files with their first 200 lines, shortens command output (it removes colour codes, repeated lines and blank lines, and cuts what is over 12 KB; the full text of the last 48 that were cut stays in a file), and summarises at 250,000 tokens. Nobody has measured what this saves in Pi. `/kv` shows what it did.
- **Antigravity**: its documentation has no setting worth changing, so the installer leaves it alone. With `--with-antigravity` it starts large logs with their first 200 lines, and does nothing else.

## Your data

The plugin runs on your computer and sends nothing anywhere. `audit` reads Claude Code's logs and prints totals, plus the names of your own unused skills and connectors. As a slash command its report becomes part of your chat, like anything else you show Claude. The same goes for what `recall` finds in earlier chats; it is told to leave out keys and passwords, but check that yourself. The plugin keeps numbers and the settings it changed in `~/.claude/kv-cache-guard`, readable only by you. For Pi, the full text of output that was cut is in `~/.cache/kv-cache-guard`.

## Develop

```bash
npm test
```

The tests run the real commands, hooks and installer in throwaway home folders and download nothing. [CLAUDE.md](CLAUDE.md) explains the design and what we learned.

## Changelog

**2.0.0**

- New: settings chosen from your own logs, `audit`, `compare`, `apply` and `undo`, the light agent, `recall` for earlier chats, and an install straight from GitHub.
- Removed: every hook that ran on a tool call in Claude Code, the text added after a summary, the shortened `git log` and `grep`, the smaller images in Antigravity and Chrome, and the savings counter, which counted tokens that were never at stake.
- Changed: version 1 set `autoCompactWindow` to 85,000, below the documented minimum of 100,000, and allowed only two subagents at a time. The first makes long chats dearer and the second saves nothing. If they are still in your settings, the plugin names them so that you can remove them.
- Fixed in Pi: automatic summaries never started, a read inside a script counted as seen, and trimming could lose text.
- Changed: the marketplace is now called `kv-cache-guard` instead of `local`. If you installed version 1 from a clone, update the clone and run `node install.mjs`.

## License

MIT
