// Shared Mechanical KV-Cache & Context Engine for Claude Code, Antigravity (AGY), and Pi.
//
// Correct-by-Design Properties:
// 1. Purely Mechanical Harness Control: Zero prose rules, zero subagent lectures, zero user
//    slash-command reminders. Every optimization happens automatically at the harness protocol
//    boundary (argument rewriting, unchanged-file CAS short-circuit, pre-prefix output projection,
//    automatic cache-warmer gating, and automatic working-set restoration across compaction).
// 2. Prefix-Immutable CAS Residency: Tracks (canonicalPath, mtimeMs, size, coveredLineIntervals)
//    per session epoch across relative, absolute, ~, and /c/... paths (text and images alike).
//    Unchanged slices already in the active KV prefix short-circuit with a 1-line machine receipt.
// 3. Deadlock-Free Liveness: Any file edit/write, shell mutation, or tool error immediately evicts
//    that path from CAS (moving its old token weight from live working-set B to dead weight D).
//    An explicit consecutive retry within 2 tool calls overrides once automatically.
// 4. Online Ski-Rental + 5m-TTL Economics: Measures live working-set B vs dead prefix D = max(0, C-B)
//    and cumulative dead tax W_cum += 0.10*D (1.25*D on >5m TTL cold miss) against C_reset(B).
//    Drives programmatic harness compaction (Pi ctx.compact + CacheWarmer stop) and automatic
//    post-compaction Working-Set Ledger restoration (Claude SessionStart[compact] + Pi before_compact).
// 5. Single Owner, Crash-Safe, Bounded, Zero Regex: Append-only event log compacted atomically via
//    temp+rename under ~/.cache/kv-cache-guard, capped to 64 sessions and 48 spill files.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const HOME = os.homedir();
export const CACHE_ROOT = path.join(HOME, ".cache", "kv-cache-guard");
const SESSIONS_DIR = path.join(CACHE_ROOT, "sessions");
const SPILL_DIR = path.join(CACHE_ROOT, "spill");
const GLOBAL_METRICS_FILE = path.join(CACHE_ROOT, "metrics.json");

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".ico", ".tiff"]);
const HEAVY_LOG_EXTS = new Set([".jsonl", ".log", ".ndjson", ".csv", ".tsv", ".sql", ".dump"]);
const HEAVY_LOCK_NAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock"]);

const HEAVY_RAW_READ_BYTES = 120 * 1024;
const AUTO_BOUND_LINES = 200;
const PROJECT_MAX_CHARS = 24 * 1024;
const PROJECT_HEAD_CHARS = 13 * 1024;
const PROJECT_TAIL_CHARS = 8 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const BASE_SYS_TOKENS = 18_000;
const HARD_EPOCH_CEILING = 155_000;
const MAX_SESSIONS_KEPT = 64;
const MAX_SPILL_FILES = 48;
const COMPACT_EVENT_THRESHOLD = 240;

function ensureDirs() {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  fs.mkdirSync(SPILL_DIR, { recursive: true });
}

function safeId(raw) {
  const text = String(raw || "default");
  let out = "";
  for (let i = 0; i < text.length && out.length < 96; i++) {
    const c = text[i];
    const ok =
      (c >= "a" && c <= "z") ||
      (c >= "A" && c <= "Z") ||
      (c >= "0" && c <= "9") ||
      c === "-" ||
      c === "_";
    out += ok ? c : "_";
  }
  return out || "default";
}

function atomicWriteJson(targetPath, data) {
  ensureDirs();
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, targetPath);
}

export function readJsonSafe(targetPath, fallback) {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    return JSON.parse(fs.readFileSync(targetPath, "utf8"));
  } catch {
    return fallback;
  }
}

function bumpGlobalMetrics(delta) {
  const current = readJsonSafe(GLOBAL_METRICS_FILE, {
    updatedAt: "",
    duplicateReadsShortCircuited: 0,
    unboundedInputsAutoRewritten: 0,
    outputsProjected: 0,
    projectedCharsSaved: 0,
    estimatedTokensSaved: 0,
    ttlExpiriesObserved: 0,
    autoCompactionsTriggered: 0,
    workingSetsRestored: 0,
  });
  for (const [k, v] of Object.entries(delta)) {
    if (typeof v === "number") current[k] = (Number(current[k]) || 0) + v;
  }
  current.updatedAt = new Date().toISOString();
  try {
    atomicWriteJson(GLOBAL_METRICS_FILE, current);
  } catch {}
}

function pruneDirectoryBounded(dir, maxFiles) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.includes(".tmp."))
      .map((e) => {
        const full = path.join(dir, e.name);
        const st = fs.statSync(full, { throwIfNoEntry: false });
        return st ? { full, mtimeMs: st.mtimeMs } : null;
      })
      .filter((x) => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxFiles)) {
      try { fs.rmSync(stale.full, { force: true }); } catch {}
    }
  } catch {}
}

export function canonicalizePath(rawPath, cwd) {
  if (!rawPath || typeof rawPath !== "string") return null;
  let p = rawPath.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1).trim();
  }
  if (!p) return null;
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    p = path.join(HOME, p.slice(1));
  } else if (
    process.platform === "win32" &&
    p.length >= 3 &&
    p[0] === "/" &&
    p[2] === "/" &&
    ((p[1] >= "a" && p[1] <= "z") || (p[1] >= "A" && p[1] <= "Z"))
  ) {
    p = `${p[1].toUpperCase()}:${p.slice(2)}`;
  }
  const base = cwd && typeof cwd === "string" ? cwd : process.cwd();
  const resolved = path.resolve(base, p);
  const slash = resolved.split("\\").join("/");
  const key = process.platform === "win32" ? slash.toLowerCase() : slash;
  return { key, resolved, display: displayPath(resolved, base) };
}

function displayPath(resolved, cwd) {
  try {
    const rel = path.relative(cwd || HOME, resolved).split("\\").join("/");
    if (rel && !rel.startsWith("../..") && !path.isAbsolute(rel)) return rel;
  } catch {}
  return resolved.split("\\").join("/");
}

function emptySnapshot(harness, sessionId, cwd) {
  return {
    harness,
    sessionId,
    cwd: cwd || "",
    epochId: 1,
    toolSeq: 0,
    createdAtMs: Date.now(),
    lastTurnAtMs: 0,
    lastModel: "",
    contextTokens: 0,
    liveWorkingSetTokens: BASE_SYS_TOKENS,
    deadPrefixTokens: 0,
    cumulativeDeadTax: 0,
    ttlExpiries: 0,
    lastCompactedEpoch: 0,
    residentFiles: {},
    recentRefusals: {},
    editedFiles: {},
    userPrompts: [],
    recentErrors: [],
    stats: {
      duplicateReadsShortCircuited: 0,
      inputsRewritten: 0,
      tokensSavedEst: 0,
      projectedOutputs: 0,
      projectedCharsSaved: 0,
    },
  };
}

export function sessionPaths(harness, sessionId) {
  const stem = `${safeId(harness)}-${safeId(sessionId)}`;
  return {
    snap: path.join(SESSIONS_DIR, `${stem}.snap.json`),
    events: path.join(SESSIONS_DIR, `${stem}.events.jsonl`),
    brief: path.join(SESSIONS_DIR, `${stem}.workingset.md`),
  };
}

function mergeRanges(existing, added) {
  const list = [...(existing || []), added]
    .map(([s, e]) => [Number(s) || 1, Number(e) || 1_000_000_000])
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of list) {
    const last = out.at(-1);
    if (!last || r[0] > last[1] + 1) out.push([r[0], r[1]]);
    else if (r[1] > last[1]) last[1] = r[1];
  }
  return out;
}

function rangesCover(ranges, target) {
  const [start, end] = target;
  for (const [s, e] of ranges || []) {
    if (s <= start && e >= end) return true;
  }
  return false;
}

function applyEvent(state, ev) {
  if (!ev || typeof ev !== "object") return;
  switch (ev.type) {
    case "reset_epoch": {
      state.epochId = (state.epochId || 1) + 1;
      state.residentFiles = {};
      state.recentRefusals = {};
      state.deadPrefixTokens = 0;
      state.cumulativeDeadTax = 0;
      state.liveWorkingSetTokens = BASE_SYS_TOKENS;
      break;
    }
    case "prompt": {
      const text = String(ev.text || "").trim();
      if (text && !text.startsWith("<") && !text.startsWith("[SYSTEM")) {
        const clipped = text.length > 1800 ? `${text.slice(0, 1800)}...` : text;
        if (state.userPrompts.at(-1)?.text !== clipped) {
          state.userPrompts.push({ at: ev.at || new Date().toISOString(), text: clipped });
          if (state.userPrompts.length > 14) state.userPrompts = state.userPrompts.slice(-14);
        }
      }
      break;
    }
    case "read_admit": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      const prev = state.residentFiles[ev.key];
      if (prev && (prev.mtimeMs !== ev.mtimeMs || prev.size !== ev.size)) {
        state.deadPrefixTokens += prev.estTokens || 0;
        state.liveWorkingSetTokens = Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens - (prev.estTokens || 0));
      }
      const sameVersion = Boolean(prev && prev.mtimeMs === ev.mtimeMs && prev.size === ev.size);
      const mergedRanges = mergeRanges(sameVersion ? prev.ranges : [], ev.range);
      const addedTokens = sameVersion
        ? Math.max(0, (ev.estTokens || 0) - (prev.estTokens || 0))
        : (ev.estTokens || 0);
      state.residentFiles[ev.key] = {
        display: ev.display,
        mtimeMs: ev.mtimeMs,
        size: ev.size,
        ranges: mergedRanges,
        estTokens: (sameVersion ? prev.estTokens : 0) + addedTokens,
        turnSeq: state.toolSeq,
      };
      state.liveWorkingSetTokens += addedTokens;
      delete state.recentRefusals[ev.key];
      if (ev.rewritten) {
        state.stats.inputsRewritten = (state.stats.inputsRewritten || 0) + 1;
        state.stats.tokensSavedEst += ev.savedTokens || 0;
      }
      break;
    }
    case "input_rewritten": {
      state.stats.inputsRewritten = (state.stats.inputsRewritten || 0) + 1;
      state.stats.tokensSavedEst += ev.savedTokens || 0;
      break;
    }
    case "read_short_circuited": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      state.recentRefusals[ev.key] = { seq: state.toolSeq, rangeKey: ev.rangeKey };
      state.stats.duplicateReadsShortCircuited = (state.stats.duplicateReadsShortCircuited || 0) + 1;
      state.stats.tokensSavedEst += ev.savedTokens || 0;
      break;
    }
    case "file_mutated": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      const prev = state.residentFiles[ev.key];
      if (prev) {
        state.deadPrefixTokens += prev.estTokens || 0;
        state.liveWorkingSetTokens = Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens - (prev.estTokens || 0));
        delete state.residentFiles[ev.key];
      }
      delete state.recentRefusals[ev.key];
      state.editedFiles[ev.key] = {
        display: ev.display,
        op: ev.op || "edit",
        at: ev.at || new Date().toISOString(),
      };
      break;
    }
    case "file_evict": {
      delete state.residentFiles[ev.key];
      delete state.recentRefusals[ev.key];
      break;
    }
    case "tool_error": {
      const msg = String(ev.message || "").trim().slice(0, 320);
      if (msg) {
        state.recentErrors.push({ tool: ev.tool || "tool", message: msg, at: ev.at || new Date().toISOString() });
        if (state.recentErrors.length > 10) state.recentErrors = state.recentErrors.slice(-10);
      }
      break;
    }
    case "projected": {
      state.stats.projectedOutputs += 1;
      state.stats.projectedCharsSaved += ev.charsSaved || 0;
      state.stats.tokensSavedEst += Math.round((ev.charsSaved || 0) / 4);
      break;
    }
    case "usage": {
      const nowMs = ev.atMs || Date.now();
      const totalCtx = (ev.inputTokens || 0) + (ev.cacheWriteTokens || 0) + (ev.cacheReadTokens || 0);
      if (totalCtx > 0) {
        if (state.contextTokens > 80_000 && totalCtx < state.contextTokens * 0.55) {
          state.epochId += 1;
          state.residentFiles = {};
          state.recentRefusals = {};
          state.cumulativeDeadTax = 0;
          state.liveWorkingSetTokens = Math.min(totalCtx, Math.max(BASE_SYS_TOKENS, 24_000));
        }
        const ttlMiss =
          state.contextTokens > 35_000 &&
          (ev.cacheWriteTokens || 0) > state.contextTokens * 0.55 &&
          (ev.cacheReadTokens || 0) < state.contextTokens * 0.35;
        state.contextTokens = totalCtx;
        const boundedLive = Math.min(totalCtx, Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens));
        const dead = Math.max(0, totalCtx - boundedLive);
        state.deadPrefixTokens = dead;
        state.cumulativeDeadTax += ttlMiss ? dead * 1.25 : dead * 0.10;
        if (ttlMiss) state.ttlExpiries += 1;
        state.lastTurnAtMs = nowMs;
      }
      if (ev.model && typeof ev.model === "string" && ev.model !== "<synthetic>") {
        state.lastModel = ev.model;
      }
      break;
    }
    case "compacted_epoch": {
      if (ev.epochId) state.lastCompactedEpoch = ev.epochId;
      break;
    }
  }
}

export function loadSessionState(harness, sessionId, cwd) {
  ensureDirs();
  const paths = sessionPaths(harness, sessionId);
  const state = readJsonSafe(paths.snap, emptySnapshot(harness, sessionId, cwd));
  if (cwd && !state.cwd) state.cwd = cwd;
  let eventCount = 0;
  if (fs.existsSync(paths.events)) {
    try {
      const lines = fs.readFileSync(paths.events, "utf8").split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        eventCount += 1;
        try { applyEvent(state, JSON.parse(line)); } catch {}
      }
    } catch {}
  }
  if (eventCount >= COMPACT_EVENT_THRESHOLD) {
    try {
      atomicWriteJson(paths.snap, state);
      fs.writeFileSync(paths.events, "", "utf8");
      pruneDirectoryBounded(SESSIONS_DIR, MAX_SESSIONS_KEPT * 3);
    } catch {}
  }
  return state;
}

function appendSessionEvent(harness, sessionId, cwd, event) {
  ensureDirs();
  const paths = sessionPaths(harness, sessionId);
  if (!fs.existsSync(paths.snap)) {
    try { atomicWriteJson(paths.snap, emptySnapshot(harness, sessionId, cwd)); } catch {}
  }
  fs.appendFileSync(paths.events, `${JSON.stringify(event)}\n`, "utf8");
}

function estimateSliceTokens(statSize, range, isImage) {
  if (isImage) return Math.min(4200, Math.max(1200, Math.round(statSize / 180)));
  const fullTokens = Math.max(30, Math.round(statSize / 4));
  const [s, e] = range;
  if (s <= 1 && e >= 1_000_000) return fullTokens;
  const spanLines = Math.max(1, e - s + 1);
  return Math.min(fullTokens, Math.max(25, spanLines * 11));
}

export function splitShellCommands(commandLine) {
  const text = String(commandLine || "");
  const commands = [];
  let words = [];
  let cur = null;
  let quote = "";
  let sawPipeOrRedir = false;

  const pushWord = () => {
    if (cur !== null) {
      words.push(cur);
      cur = null;
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) cur += text[++i];
      else if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (cur === null) cur = "";
    } else if (ch === "|" || ch === ">" || ch === "<") {
      sawPipeOrRedir = true;
      pushWord();
    } else if (ch === ";" || ch === "\n" || ch === "&") {
      pushWord();
      if (words.length > 0) commands.push({ words, hasPipeOrRedirect: sawPipeOrRedir });
      words = [];
      sawPipeOrRedir = false;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      pushWord();
    } else {
      cur = (cur ?? "") + ch;
    }
  }
  pushWord();
  if (words.length > 0) commands.push({ words, hasPipeOrRedirect: sawPipeOrRedir });
  return commands;
}

/** Rewrite bare `git log` commands in-place to `git log -n 25` instead of failing with an error turn. */
function rewriteUnboundedGitLog(commandLine) {
  const cmds = splitShellCommands(commandLine);
  if (cmds.length !== 1 || cmds[0].hasPipeOrRedirect) return null;
  const w = cmds[0].words;
  const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
  if (bin !== "git" && bin !== "git.exe") return null;
  const logIdx = w.indexOf("log");
  if (logIdx <= 0) return null;
  const after = w.slice(logIdx + 1);
  const bounded = after.some((arg) => {
    if (arg === "-n" || arg.startsWith("-n") || arg.startsWith("--max-count") || arg.startsWith("--since")) return true;
    if (arg.includes("..")) return true;
    if (arg.length >= 2 && arg[0] === "-" && arg[1] >= "1" && arg[1] <= "9") return true;
    return false;
  });
  if (bounded) return null;
  // Insert `-n 25` right after `log`
  const tokenTarget = " git log";
  const trimmed = String(commandLine).trim();
  if (trimmed === "git log") return "git log -n 25";
  if (trimmed.startsWith("git log ")) return `git log -n 25 ${trimmed.slice("git log ".length)}`;
  const pos = trimmed.indexOf(tokenTarget);
  if (pos >= 0) {
    const endPos = pos + tokenTarget.length;
    if (endPos === trimmed.length || trimmed[endPos] === " ") {
      return `${trimmed.slice(0, endPos)} -n 25${trimmed.slice(endPos)}`;
    }
  }
  return null;
}

function parsePositiveInt(str) {
  if (!str) return 0;
  let val = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c < "0" || c > "9") return 0;
    val = val * 10 + (c.charCodeAt(0) - 48);
  }
  return val;
}

/** Parse `sed -n '10,80p' file` or `sed -n '45p' file` without regular expressions. */
function parseSedRead(words) {
  if (words.length < 3) return null;
  let quiet = false;
  const rest = [];
  for (const arg of words.slice(1)) {
    if (arg === "-n" || arg === "--quiet" || arg === "--silent") quiet = true;
    else if (arg.startsWith("-")) return null;
    else rest.push(arg);
  }
  if (!quiet || rest.length !== 2) return null;
  const expr = rest[0];
  if (!expr.endsWith("p")) return null;
  const body = expr.slice(0, -1);
  const comma = body.indexOf(",");
  if (comma < 0) {
    const line = parsePositiveInt(body);
    return line > 0 ? { rawPath: rest[1], startLine: line, endLine: line } : null;
  }
  const startLine = parsePositiveInt(body.slice(0, comma));
  const endPart = body.slice(comma + 1);
  const endLine = endPart === "$" ? 1_000_000_000 : parsePositiveInt(endPart);
  if (startLine <= 0 || endLine < startLine) return null;
  return { rawPath: rest[1], startLine, endLine };
}

/** Parse `head -n 50 file` or `head -50 file` without regular expressions. */
function parseHeadRead(words) {
  let count = 10;
  const files = [];
  const args = words.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-n" && i + 1 < args.length) {
      count = parsePositiveInt(args[++i]);
      if (count <= 0) return null;
    } else if (a.startsWith("-n") && a.length > 2) {
      count = parsePositiveInt(a.slice(2));
      if (count <= 0) return null;
    } else if (a.startsWith("-") && a.length > 1 && a[1] >= "1" && a[1] <= "9") {
      count = parsePositiveInt(a.slice(1));
      if (count <= 0) return null;
    } else if (a.startsWith("-")) {
      return null;
    } else {
      files.push(a);
    }
  }
  return files.length === 1 ? { rawPath: files[0], startLine: 1, endLine: count } : null;
}

/** Auto-exclude .git, node_modules, dist, and lockfiles from bare recursive `grep -r`. */
function rewriteUnboundedGrep(commandLine) {
  const cmds = splitShellCommands(commandLine);
  if (cmds.length !== 1) return null;
  const w = cmds[0].words;
  const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
  if (bin !== "grep" && bin !== "grep.exe") return null;
  let isRecursive = false;
  for (const arg of w.slice(1)) {
    if (arg.startsWith("--exclude")) return null;
    if (arg === "--recursive" || arg === "-r" || arg === "-R") isRecursive = true;
    else if (arg.startsWith("-") && !arg.startsWith("--") && (arg.includes("r") || arg.includes("R"))) {
      isRecursive = true;
    }
  }
  if (!isRecursive) return null;
  const trimmed = String(commandLine).trim();
  if (!trimmed.startsWith("grep ")) return null;
  const excludes = "--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude=package-lock.json";
  return `grep ${excludes} ${trimmed.slice("grep ".length)}`;
}

function inspectShellCommand(commandLine, cwd) {
  const cmds = splitShellCommands(commandLine);
  if (cmds.length === 1 && !cmds[0].hasPipeOrRedirect) {
    const w = cmds[0].words;
    const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
    if (["cat", "type", "get-content", "gc"].includes(bin)) {
      const nonFlags = w.slice(1).filter((arg) => !arg.startsWith("-"));
      if (nonFlags.length === 1) {
        return { kind: "single_file_read", rawPath: nonFlags[0], startLine: 1, endLine: 1_000_000_000 };
      }
    }
    if (bin === "sed" || bin === "sed.exe") {
      const parsed = parseSedRead(w);
      if (parsed) return { kind: "single_file_read", ...parsed };
    }
    if (bin === "head" || bin === "head.exe") {
      const parsed = parseHeadRead(w);
      if (parsed) return { kind: "single_file_read", ...parsed };
    }
  }
  const rewrittenGitLog = rewriteUnboundedGitLog(commandLine);
  if (rewrittenGitLog) {
    return { kind: "rewrite_command", command: rewrittenGitLog, savedTokens: 10_000 };
  }
  const rewrittenGrep = rewriteUnboundedGrep(commandLine);
  if (rewrittenGrep) {
    return { kind: "rewrite_command", command: rewrittenGrep, savedTokens: 15_000 };
  }
  const mutatedPaths = [];
  for (const c of cmds) {
    const w = c.words;
    const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
    if (["sed", "tee", "mv", "cp", "rm", "del", "move-item", "copy-item", "set-content", "add-content"].includes(bin)) {
      for (const arg of w.slice(1)) {
        if (!arg.startsWith("-")) {
          const can = canonicalizePath(arg, cwd);
          if (can) mutatedPaths.push(can.key);
        }
      }
    }
  }
  return { kind: "ok", mutatedPaths };
}

/**
 * Purely mechanical PreTool evaluation:
 * - Returns `{ allow: true }` or `{ allow: true, rewrite: { startLine?, endLine?, command? } }`
 * - Or `{ allow: false, reason: "[KV-CAS] ..." }` when exact unchanged bytes are already in context.
 */
export function evaluatePreTool(req) {
  const state = loadSessionState(req.harness, req.sessionId, req.cwd);
  const toolLower = String(req.toolName || "").toLowerCase();

  if (
    toolLower === "edit" ||
    toolLower === "multiedit" ||
    toolLower === "write" ||
    toolLower === "edit_file" ||
    toolLower === "write_file" ||
    toolLower === "notebookedit"
  ) {
    return { allow: true };
  }

  let effectivePath = req.filePath;
  let startLine = req.startLine;
  let endLine = req.endLine;

  if (req.command && typeof req.command === "string") {
    const shellCheck = inspectShellCommand(req.command, req.cwd);
    if (shellCheck.kind === "rewrite_command") {
      appendSessionEvent(req.harness, req.sessionId, req.cwd, {
        type: "input_rewritten",
        savedTokens: shellCheck.savedTokens,
      });
      bumpGlobalMetrics({
        unboundedInputsAutoRewritten: 1,
        estimatedTokensSaved: shellCheck.savedTokens,
      });
      return { allow: true, rewrite: { command: shellCheck.command } };
    }
    if (shellCheck.kind === "single_file_read") {
      effectivePath = shellCheck.rawPath;
      startLine = shellCheck.startLine;
      endLine = shellCheck.endLine;
    } else {
      if (shellCheck.mutatedPaths?.length) {
        for (const key of shellCheck.mutatedPaths) {
          appendSessionEvent(req.harness, req.sessionId, req.cwd, { type: "file_evict", key });
        }
      }
      return { allow: true };
    }
  }

  const isReadTool =
    Boolean(effectivePath) &&
    (toolLower === "read" ||
      toolLower === "read_file" ||
      toolLower === "view_file" ||
      Boolean(req.command));
  if (!isReadTool || !effectivePath) return { allow: true };

  const can = canonicalizePath(effectivePath, req.cwd);
  if (!can) return { allow: true };
  const stat = fs.statSync(can.resolved, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return { allow: true };

  const ext = path.extname(can.resolved).toLowerCase();
  const baseName = path.basename(can.resolved).toLowerCase();
  const isImage = IMAGE_EXTS.has(ext);
  let reqStart = Math.max(1, Number(startLine) || 1);
  let reqEnd = Number(endLine) > 0 ? Math.max(reqStart, Number(endLine)) : 1_000_000_000;

  // Automatic line-window bounding on huge raw logs / JSONL / lockfiles (no error turn, no lecture!)
  let rewrite = undefined;
  let savedByRewrite = 0;
  if (
    !req.command &&
    !isImage &&
    reqEnd - reqStart > 1200 &&
    stat.size > HEAVY_RAW_READ_BYTES &&
    (HEAVY_LOG_EXTS.has(ext) || HEAVY_LOCK_NAMES.has(baseName))
  ) {
    reqEnd = reqStart + AUTO_BOUND_LINES - 1;
    rewrite = { startLine: reqStart, endLine: reqEnd };
    savedByRewrite = Math.max(0, Math.round(stat.size / 4) - AUTO_BOUND_LINES * 11);
    bumpGlobalMetrics({
      unboundedInputsAutoRewritten: 1,
      estimatedTokensSaved: savedByRewrite,
    });
  }

  const reqRange = [reqStart, reqEnd];
  const rangeKey = `${reqStart}:${reqEnd >= 1_000_000 ? "all" : reqEnd}`;
  const estTokens = estimateSliceTokens(stat.size, reqRange, isImage);

  // Prefix-CAS Duplicate Read Short-Circuit
  const resident = state.residentFiles[can.key];
  if (
    resident &&
    resident.mtimeMs === stat.mtimeMs &&
    resident.size === stat.size &&
    rangesCover(resident.ranges, reqRange)
  ) {
    const lastRefusal = state.recentRefusals[can.key];
    const isImmediateRetry =
      lastRefusal &&
      lastRefusal.rangeKey === rangeKey &&
      state.toolSeq - lastRefusal.seq <= 2;

    if (!isImmediateRetry) {
      appendSessionEvent(req.harness, req.sessionId, req.cwd, {
        type: "read_short_circuited",
        key: can.key,
        rangeKey,
        savedTokens: estTokens,
      });
      bumpGlobalMetrics({
        duplicateReadsShortCircuited: 1,
        estimatedTokensSaved: estTokens,
      });
      const rangeLabel = reqEnd >= 1_000_000 ? "full" : `L${reqStart}-${reqEnd}`;
      return {
        allow: false,
        reason: `[KV-CAS] ${can.display} (${rangeLabel}) unchanged on disk since turn #${resident.turnSeq}; reuse copy already in context.`,
      };
    }
  }

  appendSessionEvent(req.harness, req.sessionId, req.cwd, {
    type: "read_admit",
    key: can.key,
    display: can.display,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    range: reqRange,
    estTokens,
    rewritten: Boolean(rewrite),
    savedTokens: savedByRewrite,
  });

  return rewrite ? { allow: true, rewrite } : { allow: true };
}

export function recordPostTool(req) {
  const toolLower = String(req.toolName || "").toLowerCase();
  if (req.isError) {
    if (req.filePath) {
      const can = canonicalizePath(req.filePath, req.cwd);
      if (can) {
        appendSessionEvent(req.harness, req.sessionId, req.cwd, { type: "file_evict", key: can.key });
      }
    }
    appendSessionEvent(req.harness, req.sessionId, req.cwd, {
      type: "tool_error",
      tool: req.toolName,
      message: req.errorMessage || "tool error",
      at: new Date().toISOString(),
    });
    return;
  }

  if (
    req.filePath &&
    (toolLower === "edit" ||
      toolLower === "multiedit" ||
      toolLower === "write" ||
      toolLower === "edit_file" ||
      toolLower === "write_file" ||
      toolLower === "notebookedit")
  ) {
    const can = canonicalizePath(req.filePath, req.cwd);
    if (can) {
      appendSessionEvent(req.harness, req.sessionId, req.cwd, {
        type: "file_mutated",
        key: can.key,
        display: can.display,
        op: toolLower.includes("write") ? "write" : "edit",
        at: new Date().toISOString(),
      });
    }
  }
  saveWorkingSetMarkdown(req.harness, req.sessionId, req.cwd);
}

export function recordUserPrompt(harness, sessionId, cwd, promptText) {
  if (!promptText) return;
  appendSessionEvent(harness, sessionId, cwd, {
    type: "prompt",
    text: String(promptText),
    at: new Date().toISOString(),
  });
}

export function resetEpoch(harness, sessionId, cwd) {
  appendSessionEvent(harness, sessionId, cwd, { type: "reset_epoch" });
  bumpGlobalMetrics({ workingSetsRestored: 1 });
}

/**
 * Online Ski-Rental + 5m-TTL Epoch Evaluation.
 * Used programmatically by harnesses that support automatic compaction (Pi `ctx.compact`),
 * and silently updates ledger metrics for Claude/AGY without ever nagging the prompt.
 */
export function recordTurnUsage(req) {
  const prevState = loadSessionState(req.harness, req.sessionId, req.cwd);
  const nowMs = Date.now();
  const prevIdleMs = prevState.lastTurnAtMs > 0 ? nowMs - prevState.lastTurnAtMs : 0;

  appendSessionEvent(req.harness, req.sessionId, req.cwd, {
    type: "usage",
    inputTokens: Number(req.inputTokens) || 0,
    cacheWriteTokens: Number(req.cacheWriteTokens) || 0,
    cacheReadTokens: Number(req.cacheReadTokens) || 0,
    outputTokens: Number(req.outputTokens) || 0,
    model: req.model || "",
    atMs: nowMs,
  });

  const state = loadSessionState(req.harness, req.sessionId, req.cwd);
  if (state.ttlExpiries > prevState.ttlExpiries) {
    bumpGlobalMetrics({ ttlExpiriesObserved: state.ttlExpiries - prevState.ttlExpiries });
  }

  const B = Math.min(state.contextTokens, Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens));
  const D = state.deadPrefixTokens;
  const resetCost = 1.25 * Math.min(B, 35_000) + 4_000;

  const skiRentalOptimal =
    state.contextTokens >= 110_000 &&
    D >= 45_000 &&
    state.cumulativeDeadTax >= resetCost;

  const coldTtlOptimal =
    prevIdleMs > CACHE_TTL_MS &&
    state.contextTokens >= 95_000 &&
    D >= 42_000;

  const hardCeiling = state.contextTokens >= HARD_EPOCH_CEILING;

  let shouldAutoCompact = false;
  if ((skiRentalOptimal || coldTtlOptimal || hardCeiling) && state.lastCompactedEpoch !== state.epochId) {
    shouldAutoCompact = true;
    saveWorkingSetMarkdown(req.harness, req.sessionId, req.cwd);
    if (req.autoCompactCapable) {
      appendSessionEvent(req.harness, req.sessionId, req.cwd, {
        type: "compacted_epoch",
        epochId: state.epochId,
      });
      bumpGlobalMetrics({ autoCompactionsTriggered: 1 });
    }
  }

  return {
    state,
    liveTokens: B,
    deadTokens: D,
    resetCost: Math.round(resetCost),
    shouldAutoCompact,
    briefPath: sessionPaths(req.harness, req.sessionId).brief,
  };
}

export function evaluateCacheWarm(harness, sessionId, cwd) {
  const state = loadSessionState(harness, sessionId, cwd);
  if (state.deadPrefixTokens > 55_000) return "stop";
  return undefined;
}

export function buildCompactionBrief(harness, sessionId, cwd) {
  const state = loadSessionState(harness, sessionId, cwd);
  const lines = [
    "# Session Working-Set State (Auto-Restored After Compaction)",
    `Workspace: ${state.cwd || cwd || process.cwd()} | Epoch: ${state.epochId}`,
    "",
  ];

  if (state.userPrompts.length > 0) {
    lines.push("## User Requests & Constraints in This Session");
    for (const p of state.userPrompts.slice(-8)) {
      lines.push(`- [${p.at.slice(11, 16)}] ${p.text.split("\n").join(" ")}`);
    }
    lines.push("");
  }

  const edits = Object.values(state.editedFiles);
  if (edits.length > 0) {
    lines.push("## Files Modified or Created");
    for (const e of edits.slice(-25)) {
      lines.push(`- \`${e.display}\` (${e.op} at ${e.at.slice(11, 16)})`);
    }
    lines.push("");
  }

  const residents = Object.values(state.residentFiles);
  if (residents.length > 0) {
    lines.push("## Active Working-Set Files Studied");
    for (const r of residents.slice(-25)) {
      const rng = r.ranges?.map(([s, e]) => (e >= 1_000_000 ? "full" : `${s}-${e}`)).join(",") || "full";
      lines.push(`- \`${r.display}\` (${rng})`);
    }
    lines.push("");
  }

  if (state.recentErrors.length > 0) {
    lines.push("## Recent Tool Errors / Ruled-Out Traps");
    for (const err of state.recentErrors.slice(-6)) {
      lines.push(`- [${err.tool}] ${err.message.split("\n").join(" ")}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function saveWorkingSetMarkdown(harness, sessionId, cwd) {
  try {
    const paths = sessionPaths(harness, sessionId);
    const md = buildCompactionBrief(harness, sessionId, cwd);
    const tmp = `${paths.brief}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, md, "utf8");
    fs.renameSync(tmp, paths.brief);
  } catch {}
}

export function stripAnsiAndSpinners(input) {
  const s = String(input || "");
  if (!s) return "";
  const lines = [];
  let lineChars = [];
  let i = 0;
  while (i < s.length) {
    const code = s.charCodeAt(i);
    if (code === 27) {
      const next = s[i + 1];
      if (next === "[") {
        i += 2;
        while (i < s.length) {
          const c = s.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === "]") {
        i += 2;
        while (i < s.length) {
          if (s.charCodeAt(i) === 7) { i += 1; break; }
          if (s.charCodeAt(i) === 27 && s[i + 1] === "\\") { i += 2; break; }
          i += 1;
        }
        continue;
      }
      i += 2;
      continue;
    }
    if (code === 13) {
      if (s.charCodeAt(i + 1) === 10) {
        lines.push(lineChars.join(""));
        lineChars = [];
        i += 2;
      } else {
        lineChars = [];
        i += 1;
      }
      continue;
    }
    if (code === 10) {
      lines.push(lineChars.join(""));
      lineChars = [];
      i += 1;
      continue;
    }
    lineChars.push(s[i]);
    i += 1;
  }
  if (lineChars.length > 0) lines.push(lineChars.join(""));
  return lines.join("\n");
}

export function foldRepeatedLines(text) {
  const rawLines = String(text || "").split("\n");
  if (rawLines.length < 6) return text;
  const out = [];
  let prev = null;
  let repeatCount = 0;
  let blankRun = 0;

  const flushRepeats = () => {
    if (repeatCount > 1) out.push(`  ... [identical line repeated ${repeatCount} more times]`);
    else if (repeatCount === 1) out.push(prev);
    repeatCount = 0;
  };

  for (const line of rawLines) {
    if (line.trim() === "") {
      flushRepeats();
      prev = null;
      blankRun += 1;
      if (blankRun <= 2) out.push("");
      continue;
    }
    blankRun = 0;
    if (prev !== null && line === prev) repeatCount += 1;
    else {
      flushRepeats();
      out.push(line);
      prev = line;
    }
  }
  flushRepeats();
  return out.join("\n");
}

export function projectOutputText(rawText, meta = {}) {
  const original = String(rawText || "");
  if (original.length < 256) return { text: original, changed: false, charsSaved: 0 };

  let cleaned = foldRepeatedLines(stripAnsiAndSpinners(original));
  let spillPath = null;

  if (cleaned.length > PROJECT_MAX_CHARS) {
    ensureDirs();
    const hash = crypto.createHash("sha1").update(original).digest("hex").slice(0, 12);
    spillPath = path.join(SPILL_DIR, `out-${Date.now()}-${hash}.txt`);
    try {
      fs.writeFileSync(spillPath, cleaned, "utf8");
      pruneDirectoryBounded(SPILL_DIR, MAX_SPILL_FILES);
    } catch {
      spillPath = null;
    }
    const omitted = cleaned.length - PROJECT_HEAD_CHARS - PROJECT_TAIL_CHARS;
    const notice = spillPath
      ? `\n\n... [KV-PROJECTOR: omitted ${omitted} middle chars; full output at ${spillPath.split("\\").join("/")}] ...\n\n`
      : `\n\n... [KV-PROJECTOR: omitted ${omitted} middle chars] ...\n\n`;
    cleaned = `${cleaned.slice(0, PROJECT_HEAD_CHARS)}${notice}${cleaned.slice(-PROJECT_TAIL_CHARS)}`;
  }

  const charsSaved = Math.max(0, original.length - cleaned.length);
  if (charsSaved > 200 && meta.harness && meta.sessionId) {
    appendSessionEvent(meta.harness, meta.sessionId, meta.cwd || "", {
      type: "projected",
      charsSaved,
    });
    bumpGlobalMetrics({
      outputsProjected: 1,
      projectedCharsSaved: charsSaved,
      estimatedTokensSaved: Math.round(charsSaved / 4),
    });
  }
  return { text: cleaned, changed: charsSaved > 0, charsSaved, spillPath };
}

export function printReport() {
  ensureDirs();
  const globalStats = readJsonSafe(GLOBAL_METRICS_FILE, {});
  console.log("=== kv-cache-guard — Global Plugin Metrics ===");
  console.log(JSON.stringify(globalStats, null, 2));
  const snaps = fs.readdirSync(SESSIONS_DIR)
    .filter((n) => n.endsWith(".snap.json"))
    .map((n) => {
      const full = path.join(SESSIONS_DIR, n);
      return { name: n, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 12);
  if (snaps.length > 0) {
    console.log("\n=== Active Harness Sessions ===");
    for (const s of snaps) {
      const stem = s.name.slice(0, -".snap.json".length);
      const idx = stem.indexOf("-");
      const harness = idx > 0 ? stem.slice(0, idx) : "claude";
      const sid = idx > 0 ? stem.slice(idx + 1) : stem;
      const st = loadSessionState(harness, sid, "");
      console.log(
        `  [${harness}] ${sid.slice(0, 24)} | epoch=${st.epochId}, ctx=${Math.round(st.contextTokens / 1000)}k (live=${Math.round(st.liveWorkingSetTokens / 1000)}k, dead=${Math.round(st.deadPrefixTokens / 1000)}k) | resident=${Object.keys(st.residentFiles).length}, edits=${Object.keys(st.editedFiles).length}, casHits=${st.stats.duplicateReadsShortCircuited}, rewritten=${st.stats.inputsRewritten}, saved=~${Math.round(st.stats.tokensSavedEst / 1000)}k`
      );
    }
  }
}
