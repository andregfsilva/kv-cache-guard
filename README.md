# kv-cache-guard

A mechanical KV-cache and context optimizer plugin shared across **Claude Code**, **Antigravity (AGY)**, and **Pi**.

Long coding sessions burn quota even with a 95%+ prompt-cache hit rate for three structural reasons:
1. **Quadratic cached re-reads:** Cached tokens still cost `0.1x` on every tool call. Carrying 300k tokens of duplicate file reads, raw log dumps, and base64 images across 1,000 tool calls costs 30M full-price input tokens.
2. **TTL cache evictions:** When a session sits idle past the provider's 5-minute prompt-cache TTL, the next turn pays `1.25x` (`cache_creation`) to re-upload the entire bloated prefix.
3. **RoPE prefix immutability:** Deleting or editing old tool outputs mid-session shifts downstream token positions and invalidates the KV cache from that point forward.

`kv-cache-guard` operates at each harness's native hook and extension boundary before redundant bytes enter the immutable prefix, without injecting prompt instructions or requiring manual commands.

## What it does

- **Prefix-CAS read deduplication (`src/engine.mjs`):** Tracks `(canonicalPath, mtimeMs, size, coveredLineIntervals)` per session epoch across relative, absolute, `~`, and MSYS `/c/...` paths (including `Read` / `read_file` / `read` and single-file `cat`, `Get-Content`, `head -n`, and `sed -n 'a,bp'` calls, for both source files and images). If the requested slice is already in the active prefix and unmodified on disk, the call short-circuits with a one-line pointer to the turn where it was loaded. Any edit, write, shell file mutation, or tool failure immediately evicts the file from the CAS table, and an immediate retry overrides once so edits cannot deadlock.
- **In-flight argument bounding:** Rewrites bare `git log` commands to `git log -n 25`, adds `--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude=package-lock.json` to bare recursive `grep -r` calls, and bounds raw `>120 KB` `.jsonl` / `.log` / lockfile reads without line limits to 200 lines using each harness's native argument rewrite (`updatedInput` in Claude Code, `overwrite` in Antigravity, in-place `event.input` mutation in Pi).
- **Pre-prefix output projection:** Strips ANSI CSI/OSC sequences, collapses `\r` progress-bar and spinner redraws to their final line, folds consecutive identical log lines into run-length counts, and spills `>24 KB` command outputs to `~/.cache/kv-cache-guard/spill/` while keeping the first 13 KB and last 8 KB.
- **Online ski-rental compaction and working-set restoration:** Separates current context $C_t$ into live working-set tokens $B_t$ and superseded/ephemeral dead weight $D_t = \max(0, C_t - B_t)$, tracking cumulative dead-weight tax $W_{\text{cum}}$ against clean epoch reset cost $C_{\text{reset}}(B_t)$. Drives Pi's `ctx.compact` and `CacheWarmer` cutoff automatically, and persists an incremental Working-Set State (user requests, modified files, studied files, and recent tool errors) that is restored automatically on Claude Code `SessionStart(compact)` and Pi `session_before_compact`.

## Install

Clone the repository and run the installer (Node.js 22+):

```bash
git clone https://github.com/andregfsilva/kv-cache-guard.git
cd kv-cache-guard
node install.mjs
```

`install.mjs` detects and configures whichever of Claude Code (`~/.claude`), Antigravity (`~/.gemini/config`), and Pi (`~/.pi/agent`) are present on Windows, Linux, or macOS.

In Pi, you can also add `"https://github.com/andregfsilva/kv-cache-guard"` directly to `"packages"` in `~/.pi/agent/settings.json` (and run `/kv` in-session to view live epoch metrics).

## Telemetry

```bash
node adapters/cli.mjs report
```

## License

MIT
