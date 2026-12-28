# kv-cache-guard

## v1.1.1

Repair release: Pi tool-call rewrites are applied in place; resident and edited working-set tables and session groups are bounded deterministically; compaction state is committed only after successful completion; and Pi-reported usage costs are persisted separately from estimated tokens saved. The working-set text is metadata used to guide restoration, not a guarantee of full context recovery. No dollar savings are reported when the avoided request price is unknown.

A mechanical KV-cache and context optimizer plugin shared across **Claude Code**, **Antigravity (AGY)**, and **Pi**.

Long coding sessions can burn quota even with strong prompt-cache reuse for three structural reasons:
1. **Quadratic cached re-reads:** Cached tokens still cost `0.1x` on every tool call. Carrying 300k tokens of duplicate file reads, raw log dumps, and base64 images across 1,000 tool calls costs 30M full-price input tokens.
2. **TTL cache evictions:** When a session sits idle past the provider's 5-minute prompt-cache TTL, the next turn pays `1.25x` (`cache_creation`) to re-upload the entire bloated prefix.
3. **RoPE prefix immutability:** Deleting or editing old tool outputs mid-session shifts downstream token positions and invalidates the KV cache from that point forward.

`kv-cache-guard` operates at each harness's native hook and extension boundary before redundant bytes enter the immutable prefix, without injecting prompt instructions or requiring manual commands.

## What it does

- **Prefix-CAS read, search, and URL deduplication (`src/engine.mjs`):** Tracks `(canonicalPath, mtimeMs, size, coveredLineIntervals)` per session epoch across relative, absolute, `~`, MSYS `/c/...`, and compound `cd <dir> && ...` shell reads (`Read` / `read_file` / `read`, `cat`, `Get-Content`, `head -n`, and `sed -n 'a,bp'`, for both source files and images), plus workspace-mutation-keyed `Grep` / `grep_search` queries and `WebFetch` URLs. Unchanged requests short-circuit with a one-line pointer to the turn where the data entered context. Any edit, write, shell file mutation, or tool failure immediately evicts affected CAS entries, and an immediate retry overrides once so edits cannot deadlock.
- **Vision and browser screenshot bounding:** Sets `ImageOptions: { MediaResolution: "medium" }` automatically when Antigravity `read_file` is called on an image without explicit `ImageOptions`, downscales unscaled `claude-in-chrome` screenshots (`computer` and `browser_batch`) to `scale: 0.5`, enables `images.autoResize: true` in Pi, and counts ephemeral browser poll frames as dead weight in the compaction ledger.
- **In-flight argument bounding:** Rewrites bare `git log` commands (including after `cd <dir> &&`) to `git log -n 25`, adds `--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude=package-lock.json` to bare recursive `grep -r` calls, and bounds any raw `>64 KB` non-image file read (and `>32 KB` `.jsonl` / `.log` / lockfile reads) without an explicit line window to 200 lines using each harness's native argument rewrite (`updatedInput` in Claude Code, `overwrite` in Antigravity, in-place `event.input` mutation in Pi).
- **Pre-prefix output projection:** Strips ANSI CSI/OSC sequences, collapses `\r` progress-bar and spinner redraws to their final line, folds consecutive identical log lines into run-length counts, and spills `>12 KB` command, `codemode`, and minified-read outputs to `~/.cache/kv-cache-guard/spill/` while keeping the first 6 KB and last 5 KB (matching `rlouf/ansi`'s 12 KB per-stream spill cap).
- **Online ski-rental compaction and working-set metadata restoration:** Separates current context $C_t$ into live working-set tokens $B_t$ and superseded/ephemeral dead weight $D_t$, tracking cumulative dead-weight tax $W_{\text{cum}}$ against clean epoch reset cost $C_{\text{reset}}(B_t)$. Uses configured context bounds and Pi `ctx.compact` with `cacheWarming: "streaming"` cutoff while persisting working-set metadata (user requests, modified files, studied files, and recent tool errors) for Claude Code `SessionStart(compact)` and Pi `session_before_compact`.

## Install

Clone the repository and run the installer (Node.js 22+):

```bash
git clone https://github.com/andregfsilva/kv-cache-guard.git
cd kv-cache-guard
node install.mjs
```

`install.mjs` detects and configures whichever of Claude Code (`~/.claude`), Antigravity (`~/.gemini/config`), and Pi (`~/.pi/agent`) are present on Windows, Linux, or macOS.

In Pi, you can also add `"https://github.com/andregfsilva/kv-cache-guard"` directly to `"packages"` in `~/.pi/agent/settings.json` (and run `/kv` in-session to view live epoch metrics).

## Verify Installation & Live Savings

`install.mjs` places `kv-cache-guard` on your `PATH` (`%APPDATA%\npm` on Windows, `~/.local/bin` on Linux/macOS):

```bash
kv-cache-guard doctor   # Check hook/extension registration across Claude Code, Antigravity, and Pi
kv-cache-guard          # Show live token/byte savings, active session epochs, and recent interceptions
```

## License

MIT
