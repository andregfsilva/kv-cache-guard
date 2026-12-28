// Shared Mechanical KV-Cache & Context Engine (v1.3.0) for Claude Code, Antigravity (AGY), and Pi.
//
// Correct-by-Design Properties:
// 1. Purely Mechanical Harness Control: Zero prose rules, zero subagent lectures, zero user
//    slash-command reminders. Every optimization executes automatically at the harness protocol
//    boundary (argument rewriting, unchanged-file/image/grep/url CAS short-circuit, pre-prefix
//    output projection, browser/image resolution bounding, cache-warmer gating, and automatic
//    working-set restoration across compaction).
// 2. Prefix-Immutable CAS Residency: Tracks (canonicalPath, mtimeMs, size, coveredLineIntervals)
//    per session epoch across relative, absolute, ~, MSYS /c/..., and compound `cd <dir> && ...`
//    shell reads (`cat`, `Get-Content`, `head -n`, `sed -n 'a,bp'`), plus workspace-mutation-keyed
//    `Grep` queries and `WebFetch` URLs.
// 3. Vision & Browser Payload Bounding: Automatically bounds omitted
//    AGY image reads to `MediaResolution: "medium"`, bounds unscaled `claude-in-chrome` screenshots
//    (`computer` and `browser_batch`) to `scale: 0.5`, and counts ephemeral browser poll frames as
//    dead weight D_t in the ski-rental ledger.
// 4. Deadlock-Free Liveness: Any file edit/write, shell mutation, or tool error immediately evicts
//    affected CAS entries and increments `mutationGen`. An explicit consecutive retry within 2 tool
//    calls overrides any CAS short-circuit once automatically.
// 5. Online Ski-Rental + 5m-TTL Economics: Separates context C_t into live working-set B_t and
//    dead prefix weight D_t, driving programmatic compaction (Pi ctx.compact + CacheWarmer stop)
//    and post-compaction Working-Set metadata restoration (Claude SessionStart[compact] + Pi).
// 6. Single Owner, Crash-Safe, Bounded, Zero Regex: Append-only event log compacted atomically via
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
const INTERCEPTIONS_FILE = path.join(CACHE_ROOT, "interceptions.jsonl");
const MAX_INTERCEPTIONS_KEPT = 200;

export const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".ico", ".tiff", ".heic", ".heif"]);
const DOC_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt", ".odt", ".odp"]);
const HEAVY_LOG_EXTS = new Set([".jsonl", ".log", ".ndjson", ".csv", ".tsv", ".sql", ".dump"]);
const HEAVY_LOCK_NAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock"]);

// Ported from rlouf/ansi executor.rs (MAX_OUTPUT_CHARS = 12_000) & runner.rs (~60k-80k compaction envelope)
const HEAVY_RAW_READ_BYTES = 64 * 1024;
const AUTO_BOUND_LINES = 200;
const PROJECT_MAX_CHARS = 12 * 1024;
const PROJECT_HEAD_CHARS = 6 * 1024;
const PROJECT_TAIL_CHARS = 5 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const WEBFETCH_TTL_MS = 15 * 60 * 1000;
const BASE_SYS_TOKENS = 18_000;
const HARD_EPOCH_CEILING = 80_000;
const MAX_SESSIONS_KEPT = 64;
// Property: resident and edited ledgers cannot exceed fixed bounds; oldest turn entries are evicted.
const MAX_RESIDENT_FILES = 128;
const MAX_EDITED_FILES = 128;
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

function recordInterception(harness, action, target, savedTokens) {
  try {
    ensureDirs();
    const row = JSON.stringify({
      at: new Date().toISOString(),
      harness,
      action,
      target: String(target || "").slice(0, 120),
      savedTokens: Math.round(Number(savedTokens) || 0),
    });
    fs.appendFileSync(INTERCEPTIONS_FILE, `${row}\n`, "utf8");
    const st = fs.statSync(INTERCEPTIONS_FILE, { throwIfNoEntry: false });
    if (st && st.size > 48 * 1024) {
      const lines = fs.readFileSync(INTERCEPTIONS_FILE, "utf8").split("\n").filter(Boolean);
      const kept = lines.slice(-MAX_INTERCEPTIONS_KEPT);
      const tmp = `${INTERCEPTIONS_FILE}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, `${kept.join("\n")}\n`, "utf8");
      fs.renameSync(tmp, INTERCEPTIONS_FILE);
    }
  } catch {}
}

function bumpGlobalMetrics(delta) {
  const current = readJsonSafe(GLOBAL_METRICS_FILE, {
    updatedAt: "",
    duplicateReadsShortCircuited: 0,
    duplicateSearchesShortCircuited: 0,
    unboundedInputsAutoRewritten: 0,
    visionPayloadsDownscaled: 0,
    outputsProjected: 0,
    projectedCharsSaved: 0,
    estimatedTokensSaved: 0,
    ttlExpiriesObserved: 0,
    autoCompactionsTriggered: 0,
    workingSetsRestored: 0,
    observedCost: 0,
    observedCostTurns: 0,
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
    mutationGen: 0,
    createdAtMs: Date.now(),
    lastTurnAtMs: 0,
    lastModel: "",
    contextTokens: 0,
    liveWorkingSetTokens: BASE_SYS_TOKENS,
    deadPrefixTokens: 0,
    ephemeralVisionTokens: 0,
    cumulativeDeadTax: 0,
    ttlExpiries: 0,
    lastCompactedEpoch: 0,
    residentFiles: {},
    residentQueries: {},
    residentUrls: {},
    recentRefusals: {},
    editedFiles: {},
    userPrompts: [],
    recentErrors: [],
    stats: {
      duplicateReadsShortCircuited: 0,
      duplicateSearchesShortCircuited: 0,
      inputsRewritten: 0,
      visionDownscaled: 0,
      tokensSavedEst: 0,
      projectedOutputs: 0,
      projectedCharsSaved: 0,
      observedCost: null,
      observedCostTurns: 0,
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

function removeResidentFile(state, key) {
  const resident = state.residentFiles?.[key];
  if (!resident) return;
  const tokens = resident.estTokens || 0;
  state.deadPrefixTokens += tokens;
  // Old snapshots have no accounting field; treating them as live text never understates live text.
  const accounting = resident.accounting || "liveWorkingSetTokens";
  if (accounting === "ephemeralVisionTokens") {
    state.ephemeralVisionTokens = Math.max(0, (state.ephemeralVisionTokens || 0) - tokens);
  } else {
    state.liveWorkingSetTokens = Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens - tokens);
  }
  delete state.residentFiles[key];
}

function evictOldestEntry(table, maxEntries, onEvict) {
  const keys = Object.keys(table || {});
  if (keys.length <= maxEntries) return;
  keys.sort((a, b) => {
    const byTurn = (Number(table[a].turnSeq) || 0) - (Number(table[b].turnSeq) || 0);
    return byTurn || a.localeCompare(b);
  });
  for (const key of keys.slice(0, keys.length - maxEntries)) {
    if (onEvict) onEvict(key);
    else delete table[key];
  }
}

function pruneSessionGroups() {
  try {
    const groups = new Map();
    for (const entry of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.includes(".tmp.")) continue;
      let stem = null;
      for (const suffix of [".snap.json", ".events.jsonl", ".workingset.md"]) {
        if (entry.name.endsWith(suffix)) {
          stem = entry.name.slice(0, -suffix.length);
          break;
        }
      }
      if (!stem) continue;
      const full = path.join(SESSIONS_DIR, entry.name);
      const stat = fs.statSync(full, { throwIfNoEntry: false });
      const group = groups.get(stem) || { newest: 0, files: [] };
      group.newest = Math.max(group.newest, stat?.mtimeMs || 0);
      group.files.push(full);
      groups.set(stem, group);
    }
    const stale = [...groups.entries()]
      .sort((a, b) => b[1].newest - a[1].newest || a[0].localeCompare(b[0]))
      .slice(MAX_SESSIONS_KEPT);
    for (const [, group] of stale) {
      for (const full of group.files) {
        try { fs.rmSync(full, { force: true }); } catch {}
      }
    }
  } catch {}
}

function isSnapshotMap(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeSnapshot(raw, harness, sessionId, cwd) {
  if (!isSnapshotMap(raw)) throw new TypeError("session snapshot must be an object");
  const defaults = emptySnapshot(harness, sessionId, cwd);
  const snapshot = { ...defaults, ...raw };
  for (const key of ["residentFiles", "residentQueries", "residentUrls", "recentRefusals", "editedFiles"]) {
    snapshot[key] = isSnapshotMap(raw[key]) ? { ...defaults[key], ...raw[key] } : { ...defaults[key] };
  }
  snapshot.userPrompts = Array.isArray(raw.userPrompts) ? [...raw.userPrompts] : [...defaults.userPrompts];
  snapshot.recentErrors = Array.isArray(raw.recentErrors) ? [...raw.recentErrors] : [...defaults.recentErrors];
  snapshot.stats = isSnapshotMap(raw.stats) ? { ...defaults.stats, ...raw.stats } : { ...defaults.stats };
  for (const [key, resident] of Object.entries(snapshot.residentFiles)) {
    if (!isSnapshotMap(resident)) {
      delete snapshot.residentFiles[key];
      continue;
    }
    snapshot.residentFiles[key] = { ...resident, accounting: resident.accounting === "ephemeralVisionTokens" ? resident.accounting : "liveWorkingSetTokens" };
  }
  // Restored ledgers use the same deterministic oldest-first bounds as live insertion.
  evictOldestEntry(snapshot.editedFiles, MAX_EDITED_FILES);
  evictOldestEntry(snapshot.residentFiles, MAX_RESIDENT_FILES, (key) => removeResidentFile(snapshot, key));
  return snapshot;
}

function applyEvent(state, ev) {
  if (!ev || typeof ev !== "object") return;
  switch (ev.type) {
    case "reset_epoch": {
      state.epochId = (state.epochId || 1) + 1;
      state.residentFiles = {};
      state.residentQueries = {};
      state.residentUrls = {};
      state.recentRefusals = {};
      state.deadPrefixTokens = 0;
      state.ephemeralVisionTokens = 0;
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
        removeResidentFile(state, ev.key);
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
        accounting: sameVersion ? (prev.accounting || "liveWorkingSetTokens") : (ev.isImage ? "ephemeralVisionTokens" : "liveWorkingSetTokens"),
        turnSeq: state.toolSeq,
      };
      evictOldestEntry(state.residentFiles, MAX_RESIDENT_FILES, (key) => removeResidentFile(state, key));
      // Images read for inspection decay into ephemeral dead weight after turn admission
      if (state.residentFiles[ev.key].accounting === "ephemeralVisionTokens") {
        state.ephemeralVisionTokens = (state.ephemeralVisionTokens || 0) + addedTokens;
      } else {
        state.liveWorkingSetTokens += addedTokens;
      }
      delete state.recentRefusals[ev.key];
      if (ev.rewritten) {
        state.stats.inputsRewritten = (state.stats.inputsRewritten || 0) + 1;
        state.stats.tokensSavedEst += ev.savedTokens || 0;
      }
      if (ev.visionDownscaled) {
        state.stats.visionDownscaled = (state.stats.visionDownscaled || 0) + 1;
        state.stats.tokensSavedEst += ev.visionSavedTokens || 0;
      }
      break;
    }
    case "query_admit": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      state.residentQueries = state.residentQueries || {};
      state.residentQueries[ev.qKey] = { gen: state.mutationGen || 0, turnSeq: state.toolSeq };
      // Bound query table size
      const keys = Object.keys(state.residentQueries);
      if (keys.length > 80) delete state.residentQueries[keys[0]];
      delete state.recentRefusals[ev.qKey];
      break;
    }
    case "url_admit": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      state.residentUrls = state.residentUrls || {};
      state.residentUrls[ev.uKey] = { atMs: ev.atMs || Date.now(), turnSeq: state.toolSeq };
      const keys = Object.keys(state.residentUrls);
      if (keys.length > 50) delete state.residentUrls[keys[0]];
      delete state.recentRefusals[ev.uKey];
      break;
    }
    case "ephemeral_vision": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      state.ephemeralVisionTokens = (state.ephemeralVisionTokens || 0) + (ev.deadTokens || 1600);
      if (ev.downscaledCount > 0) {
        state.stats.visionDownscaled = (state.stats.visionDownscaled || 0) + ev.downscaledCount;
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
      if (ev.isSearch) {
        state.stats.duplicateSearchesShortCircuited = (state.stats.duplicateSearchesShortCircuited || 0) + 1;
      } else {
        state.stats.duplicateReadsShortCircuited = (state.stats.duplicateReadsShortCircuited || 0) + 1;
      }
      state.stats.tokensSavedEst += ev.savedTokens || 0;
      break;
    }
    case "file_mutated": {
      state.toolSeq = (state.toolSeq || 0) + 1;
      state.mutationGen = (state.mutationGen || 0) + 1;
      state.residentQueries = {};
      const prev = state.residentFiles[ev.key];
      if (prev) removeResidentFile(state, ev.key);
      delete state.recentRefusals[ev.key];
      state.editedFiles[ev.key] = {
        display: ev.display,
        op: ev.op || "edit",
        at: ev.at || new Date().toISOString(),
        turnSeq: state.toolSeq,
      };
      evictOldestEntry(state.editedFiles, MAX_EDITED_FILES);
      break;
    }
    case "workspace_mutated": {
      state.mutationGen = (state.mutationGen || 0) + 1;
      state.residentQueries = {};
      break;
    }
    case "file_evict": {
      state.mutationGen = (state.mutationGen || 0) + 1;
      state.residentQueries = {};
      removeResidentFile(state, ev.key);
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
        if (state.contextTokens > 65_000 && totalCtx < state.contextTokens * 0.55) {
          state.epochId += 1;
          state.residentFiles = {};
          state.residentQueries = {};
          state.residentUrls = {};
          state.recentRefusals = {};
          state.ephemeralVisionTokens = 0;
          state.cumulativeDeadTax = 0;
          state.liveWorkingSetTokens = Math.min(totalCtx, Math.max(BASE_SYS_TOKENS, 22_000));
        }
        const ttlMiss =
          state.contextTokens > 35_000 &&
          (ev.cacheWriteTokens || 0) > state.contextTokens * 0.55 &&
          (ev.cacheReadTokens || 0) < state.contextTokens * 0.35;
        state.contextTokens = totalCtx;
        const boundedLive = Math.min(totalCtx, Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens));
        const dead = Math.max(0, totalCtx - boundedLive, Math.min(totalCtx, state.ephemeralVisionTokens || 0));
        state.deadPrefixTokens = dead;
        state.cumulativeDeadTax += ttlMiss ? dead * 1.25 : dead * 0.10;
        if (ttlMiss) state.ttlExpiries += 1;
        state.lastTurnAtMs = nowMs;
      }
      if (typeof ev.observedCost === "number" && Number.isFinite(ev.observedCost)) {
        state.stats.observedCost = (Number(state.stats.observedCost) || 0) + ev.observedCost;
        state.stats.observedCostTurns = (state.stats.observedCostTurns || 0) + 1;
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
  const parsed = readJsonSafe(paths.snap, emptySnapshot(harness, sessionId, cwd));
  const state = normalizeSnapshot(parsed, harness, sessionId, cwd);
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
      pruneSessionGroups();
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
  pruneSessionGroups();
}

function estimateSliceTokens(statSize, range, isImage) {
  if (isImage) return Math.min(2600, Math.max(900, Math.round(statSize / 220)));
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

function parsePowerShellGetContent(words) {
  let rawPath = null;
  let endLine = 1_000_000_000;
  const args = words.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const low = a.toLowerCase();
    if ((low === "-path" || low === "-literalpath") && i + 1 < args.length) {
      if (rawPath !== null) return null;
      rawPath = args[++i];
    } else if ((low === "-totalcount" || low === "-head" || low === "-first") && i + 1 < args.length) {
      const n = parsePositiveInt(args[++i]);
      if (n <= 0) return null;
      endLine = n;
    } else if (low === "-raw" || low === "-encoding" || low === "-erroraction") {
      if (low === "-encoding" || low === "-erroraction") i += 1;
    } else if (a.startsWith("-")) {
      return null;
    } else {
      if (rawPath !== null) return null;
      rawPath = a;
    }
  }
  return rawPath ? { rawPath, startLine: 1, endLine } : null;
}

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

function isUnboundedGitLogWords(w) {
  const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
  if (bin !== "git" && bin !== "git.exe") return false;
  const logIdx = w.indexOf("log");
  if (logIdx <= 0) return false;
  const after = w.slice(logIdx + 1);
  return !after.some((arg) => {
    if (arg === "-n" || arg.startsWith("-n") || arg.startsWith("--max-count") || arg.startsWith("--since")) return true;
    if (arg.includes("..")) return true;
    if (arg.length >= 2 && arg[0] === "-" && arg[1] >= "1" && arg[1] <= "9") return true;
    return false;
  });
}

function isUnboundedRecursiveGrepWords(w) {
  const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
  if (bin !== "grep" && bin !== "grep.exe") return false;
  let isRecursive = false;
  for (const arg of w.slice(1)) {
    if (arg.startsWith("--exclude")) return false;
    if (arg === "--recursive" || arg === "-r" || arg === "-R") isRecursive = true;
    else if (arg.startsWith("-") && !arg.startsWith("--") && (arg.includes("r") || arg.includes("R"))) {
      isRecursive = true;
    }
  }
  return isRecursive;
}

function insertAfterSubcommand(commandLine, needle, insertion) {
  const trimmed = String(commandLine);
  let searchFrom = 0;
  while (searchFrom < trimmed.length) {
    const idx = trimmed.indexOf(needle, searchFrom);
    if (idx < 0) return null;
    const beforeOk = idx === 0 || " \t;&\n".includes(trimmed[idx - 1]);
    const endIdx = idx + needle.length;
    const afterOk = endIdx === trimmed.length || trimmed[endIdx] === " ";
    if (beforeOk && afterOk) {
      return `${trimmed.slice(0, endIdx)} ${insertion}${trimmed.slice(endIdx)}`;
    }
    searchFrom = idx + 1;
  }
  return null;
}

/**
 * Inspect shell command, resolving leading `cd <dir> &&` / `Set-Location <dir>;` prefixes
 * so compound reads & git/grep commands get full CAS + bounding.
 */
function inspectShellCommand(commandLine, cwd) {
  const cmds = splitShellCommands(commandLine);
  if (cmds.length === 0) return { kind: "ok", effectiveCwd: cwd, mutatedPaths: [] };

  let effectiveCwd = cwd || process.cwd();
  let idx = 0;
  const cdBins = new Set(["cd", "set-location", "sl", "push-location", "pushd"]);
  while (idx < cmds.length - 1 && !cmds[idx].hasPipeOrRedirect) {
    const w = cmds[idx].words;
    const bin = (w[0] || "").toLowerCase();
    if (!cdBins.has(bin)) break;
    const target = w.slice(1).find((arg) => !arg.startsWith("-"));
    if (target) {
      const can = canonicalizePath(target, effectiveCwd);
      if (can) effectiveCwd = can.resolved;
    }
    idx += 1;
  }

  const remaining = cmds.slice(idx);

  // 1. Single effective read (`cat`, `Get-Content`, `sed -n 'a,bp'`, `head -n N`) after any leading `cd`
  if (remaining.length === 1 && !remaining[0].hasPipeOrRedirect) {
    const w = remaining[0].words;
    const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
    if (bin === "cat" || bin === "type") {
      const nonFlags = w.slice(1).filter((arg) => !arg.startsWith("-"));
      if (nonFlags.length === 1) {
        return { kind: "single_file_read", effectiveCwd, rawPath: nonFlags[0], startLine: 1, endLine: 1_000_000_000 };
      }
    }
    if (bin === "get-content" || bin === "gc") {
      const parsed = parsePowerShellGetContent(w);
      if (parsed) return { kind: "single_file_read", effectiveCwd, ...parsed };
    }
    if (bin === "sed" || bin === "sed.exe") {
      const parsed = parseSedRead(w);
      if (parsed) return { kind: "single_file_read", effectiveCwd, ...parsed };
    }
    if (bin === "head" || bin === "head.exe") {
      const parsed = parseHeadRead(w);
      if (parsed) return { kind: "single_file_read", effectiveCwd, ...parsed };
    }
    if (isUnboundedGitLogWords(w)) {
      const rewritten = insertAfterSubcommand(commandLine, "git log", "-n 25");
      if (rewritten) return { kind: "rewrite_command", command: rewritten, savedTokens: 10_000 };
    }
    if (isUnboundedRecursiveGrepWords(w)) {
      const excludes = "--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude=package-lock.json";
      const rewritten = insertAfterSubcommand(commandLine, "grep", excludes);
      if (rewritten) return { kind: "rewrite_command", command: rewritten, savedTokens: 15_000 };
    }
  }

  // 2. Track shell mutations to evict stale CAS entries and bump workspace mutationGen
  let curCwd = cwd || process.cwd();
  const mutatedPaths = [];
  let workspaceMutated = false;
  for (const c of cmds) {
    const w = c.words;
    const bin = (w[0] || "").split("\\").join("/").split("/").at(-1).toLowerCase();
    if (cdBins.has(bin)) {
      const target = w.slice(1).find((arg) => !arg.startsWith("-"));
      if (target) {
        const can = canonicalizePath(target, curCwd);
        if (can) curCwd = can.resolved;
      }
      continue;
    }
    if (c.hasPipeOrRedirect && String(commandLine).includes(">")) workspaceMutated = true;
    if (["sed", "tee", "mv", "cp", "rm", "del", "move-item", "copy-item", "set-content", "add-content", "npm", "pnpm", "yarn"].includes(bin)) {
      workspaceMutated = true;
      for (const arg of w.slice(1)) {
        if (!arg.startsWith("-")) {
          const can = canonicalizePath(arg, curCwd);
          if (can) mutatedPaths.push(can.key);
        }
      }
    }
    if ((bin === "git" || bin === "git.exe") && ["checkout", "restore", "pull", "merge", "rebase", "cherry-pick", "apply"].includes(w[1] || "")) {
      workspaceMutated = true;
    }
  }
  return { kind: "ok", effectiveCwd, mutatedPaths, workspaceMutated };
}

/** Downscale unscaled `mcp__claude-in-chrome__computer` & `browser_batch` full screenshots. */
function optimizeChromeInput(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== "object") return null;
  if (toolName === "mcp__claude-in-chrome__computer") {
    if (toolInput.action === "screenshot" && !toolInput.region && (!toolInput.scale || Number(toolInput.scale) > 0.6)) {
      return {
        updatedInput: { ...toolInput, scale: 0.5 },
        downscaledCount: 1,
        deadTokens: 1200,
        savedTokens: 1400,
      };
    }
    if (toolInput.action === "screenshot") {
      return { updatedInput: null, downscaledCount: 0, deadTokens: 1200, savedTokens: 0 };
    }
    return null;
  }
  if (toolName === "mcp__claude-in-chrome__browser_batch") {
    const rawActions = toolInput.actions;
    const wasString = typeof rawActions === "string";
    let list = Array.isArray(rawActions) ? rawActions : null;
    if (wasString) {
      try {
        const parsed = JSON.parse(rawActions);
        if (Array.isArray(parsed)) list = parsed;
      } catch {}
    }
    if (!list) return null;
    let downscaledCount = 0;
    let screenshotCount = 0;
    const nextList = list.map((step) => {
      if (step?.name === "computer" && step?.input?.action === "screenshot") {
        screenshotCount += 1;
        if (!step.input.region && (!step.input.scale || Number(step.input.scale) > 0.6)) {
          downscaledCount += 1;
          return { ...step, input: { ...step.input, scale: 0.5 } };
        }
      }
      return step;
    });
    if (downscaledCount > 0) {
      return {
        updatedInput: {
          ...toolInput,
          actions: wasString ? JSON.stringify(nextList) : nextList,
        },
        downscaledCount,
        deadTokens: Math.max(800, screenshotCount * 1100),
        savedTokens: downscaledCount * 1400,
      };
    }
    if (screenshotCount > 0) {
      return { updatedInput: null, downscaledCount: 0, deadTokens: screenshotCount * 1100, savedTokens: 0 };
    }
  }
  return null;
}

export function evaluatePreTool(req) {
  const state = loadSessionState(req.harness, req.sessionId, req.cwd);
  const toolName = String(req.toolName || "");
  const toolLower = toolName.toLowerCase();

  // 1. Chrome MCP vision payload optimizer & ephemeral dead-weight accounting
  if (toolName.startsWith("mcp__claude-in-chrome__")) {
    const chromeOpt = optimizeChromeInput(toolName, req.rawInput);
    if (chromeOpt) {
      appendSessionEvent(req.harness, req.sessionId, req.cwd, {
        type: "ephemeral_vision",
        deadTokens: chromeOpt.deadTokens,
        downscaledCount: chromeOpt.downscaledCount,
        savedTokens: chromeOpt.savedTokens,
      });
      if (chromeOpt.downscaledCount > 0) {
        bumpGlobalMetrics({
          visionPayloadsDownscaled: chromeOpt.downscaledCount,
          estimatedTokensSaved: chromeOpt.savedTokens,
        });
        recordInterception(req.harness, "chrome_scale_0.5", toolName, chromeOpt.savedTokens);
      }
      if (chromeOpt.updatedInput) {
        return { allow: true, rewrite: { fullInput: chromeOpt.updatedInput } };
      }
    }
    return { allow: true };
  }

  // 2. Write/edit tools pass straight through and invalidate CAS on PostTool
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

  // 3. Workspace-generation-keyed Search & Directory Listing CAS (Grep, Glob, find, ls, list_dir)
  const searchTools = new Set(["grep", "grep_search", "glob", "find_by_name", "find", "ls", "list_dir"]);
  if (searchTools.has(toolLower)) {
    const raw = req.rawInput || {};
    const sigObj = [
      toolLower,
      raw.pattern || raw.Query || raw.query || raw.Pattern || "",
      raw.path || raw.SearchPath || raw.SearchDirectory || raw.DirectoryPath || "",
      raw.glob || raw.Includes || raw.Extensions || "",
      raw.output_mode || raw.MaxDepth || "",
    ];
    if (sigObj.some((v, idx) => idx > 0 && String(v) !== "") || toolLower === "ls") {
      const qKey = `q:${crypto.createHash("sha1").update(JSON.stringify(sigObj)).digest("hex").slice(0, 16)}`;
      const prevQ = state.residentQueries?.[qKey];
      if (prevQ && prevQ.gen === (state.mutationGen || 0)) {
        const lastRef = state.recentRefusals[qKey];
        if (!(lastRef && state.toolSeq - lastRef.seq <= 2)) {
          appendSessionEvent(req.harness, req.sessionId, req.cwd, {
            type: "read_short_circuited",
            key: qKey,
            rangeKey: "q",
            isSearch: true,
            savedTokens: 600,
          });
          bumpGlobalMetrics({ duplicateSearchesShortCircuited: 1, estimatedTokensSaved: 600 });
          recordInterception(req.harness, "search_cas_hit", `${toolLower}(${sigObj[1] || sigObj[2] || "."})`, 600);
          return {
            allow: false,
            reason: `[KV-CAS] identical ${toolLower} query already ran at turn #${prevQ.turnSeq} with no file changes since; reuse results in context.`,
          };
        }
      }
      appendSessionEvent(req.harness, req.sessionId, req.cwd, { type: "query_admit", qKey });
    }
    return { allow: true };
  }

  // 4. WebFetch URL+prompt CAS deduplication (15m window within current epoch)
  if (toolLower === "webfetch" || toolLower === "read_url_content") {
    const raw = req.rawInput || {};
    const url = raw.url || raw.Url || "";
    if (url) {
      const uKey = `u:${crypto.createHash("sha1").update(JSON.stringify([url, raw.prompt || ""])).digest("hex").slice(0, 16)}`;
      const prevU = state.residentUrls?.[uKey];
      const nowMs = Date.now();
      if (prevU && nowMs - prevU.atMs < WEBFETCH_TTL_MS) {
        const lastRef = state.recentRefusals[uKey];
        if (!(lastRef && state.toolSeq - lastRef.seq <= 2)) {
          appendSessionEvent(req.harness, req.sessionId, req.cwd, {
            type: "read_short_circuited",
            key: uKey,
            rangeKey: "u",
            savedTokens: 2200,
          });
          bumpGlobalMetrics({ duplicateReadsShortCircuited: 1, estimatedTokensSaved: 2200 });
          recordInterception(req.harness, "url_cas_hit", url, 2200);
          return {
            allow: false,
            reason: `[KV-CAS] ${url} already fetched at turn #${prevU.turnSeq}; reuse content in context.`,
          };
        }
      }
      appendSessionEvent(req.harness, req.sessionId, req.cwd, { type: "url_admit", uKey, atMs: nowMs });
    }
    return { allow: true };
  }

  // 5. Shell commands (including compound `cd <dir> && cat|sed|head|git log|grep -r`)
  let effectiveCwd = req.cwd;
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
      recordInterception(req.harness, "cmd_auto_bound", shellCheck.command, shellCheck.savedTokens);
      return { allow: true, rewrite: { command: shellCheck.command } };
    }
    if (shellCheck.kind === "single_file_read") {
      effectiveCwd = shellCheck.effectiveCwd;
      effectivePath = shellCheck.rawPath;
      startLine = shellCheck.startLine;
      endLine = shellCheck.endLine;
    } else {
      if (shellCheck.mutatedPaths?.length) {
        for (const key of shellCheck.mutatedPaths) {
          appendSessionEvent(req.harness, req.sessionId, req.cwd, { type: "file_evict", key });
        }
      } else if (shellCheck.workspaceMutated) {
        appendSessionEvent(req.harness, req.sessionId, req.cwd, { type: "workspace_mutated" });
      }
      return { allow: true };
    }
  }

  // 6. File Read / read_file / view_file / read (text & images)
  const isReadTool =
    Boolean(effectivePath) &&
    (toolLower === "read" ||
      toolLower === "read_file" ||
      toolLower === "view_file" ||
      Boolean(req.command));
  if (!isReadTool || !effectivePath) return { allow: true };

  const can = canonicalizePath(effectivePath, effectiveCwd);
  if (!can) return { allow: true };
  const stat = fs.statSync(can.resolved, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return { allow: true };

  const ext = path.extname(can.resolved).toLowerCase();
  const baseName = path.basename(can.resolved).toLowerCase();
  const isImage = IMAGE_EXTS.has(ext);
  let reqStart = Math.max(1, Number(startLine) || 1);
  let reqEnd = Number(endLine) > 0 ? Math.max(reqStart, Number(endLine)) : 1_000_000_000;

  let rewrite = undefined;
  let savedByRewrite = 0;
  // Bound any non-image file >64 KB read without an explicit <=800-line window (eliminates 1.64 MB full-file dumps in Pi/Claude/AGY)
  if (
    !req.command &&
    !isImage &&
    reqEnd - reqStart > 800 &&
    (stat.size > HEAVY_RAW_READ_BYTES ||
      (stat.size > 32 * 1024 && (HEAVY_LOG_EXTS.has(ext) || HEAVY_LOCK_NAMES.has(baseName))))
  ) {
    reqEnd = reqStart + AUTO_BOUND_LINES - 1;
    rewrite = { startLine: reqStart, endLine: reqEnd };
    savedByRewrite = Math.max(0, Math.round(stat.size / 4) - AUTO_BOUND_LINES * 11);
    bumpGlobalMetrics({
      unboundedInputsAutoRewritten: 1,
      estimatedTokensSaved: savedByRewrite,
    });
    recordInterception(req.harness, "read_auto_200L", can.display, savedByRewrite);
  }

  // Antigravity automatic MediaResolution bounding when ImageOptions/DocumentOptions were omitted
  let visionDownscaled = false;
  let visionSavedTokens = 0;
  if (isImage && req.harness === "agy" && !req.rawInput?.ImageOptions) {
    rewrite = { ...(rewrite || {}), agyImageMedium: true };
    visionDownscaled = true;
    visionSavedTokens = 950;
    bumpGlobalMetrics({
      visionPayloadsDownscaled: 1,
      estimatedTokensSaved: visionSavedTokens,
    });
    recordInterception(req.harness, "image_res_medium", can.display, visionSavedTokens);
  } else if (DOC_EXTS.has(ext) && req.harness === "agy" && !req.rawInput?.DocumentOptions) {
    rewrite = { ...(rewrite || {}), agyDocLow: true };
    visionDownscaled = true;
    visionSavedTokens = 2400;
    bumpGlobalMetrics({
      visionPayloadsDownscaled: 1,
      estimatedTokensSaved: visionSavedTokens,
    });
    recordInterception(req.harness, "doc_res_low", can.display, visionSavedTokens);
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
      recordInterception(req.harness, "file_cas_hit", can.display, estTokens);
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
    isImage,
    rewritten: Boolean(rewrite && rewrite.startLine),
    savedTokens: savedByRewrite,
    visionDownscaled,
    visionSavedTokens,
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

export function markCompactionComplete(harness, sessionId, cwd, epochId) {
  appendSessionEvent(harness, sessionId, cwd, { type: "compacted_epoch", epochId });
}

export function resetEpoch(harness, sessionId, cwd) {
  appendSessionEvent(harness, sessionId, cwd, { type: "reset_epoch" });
  bumpGlobalMetrics({ workingSetsRestored: 1 });
}

export function recordTurnUsage(req) {
  const prevState = loadSessionState(req.harness, req.sessionId, req.cwd);
  const nowMs = Date.now();
  const prevIdleMs = prevState.lastTurnAtMs > 0 ? nowMs - prevState.lastTurnAtMs : 0;

  if (typeof req.observedCost === "number" && Number.isFinite(req.observedCost)) {
    bumpGlobalMetrics({ observedCost: req.observedCost, observedCostTurns: 1 });
  }

  appendSessionEvent(req.harness, req.sessionId, req.cwd, {
    type: "usage",
    inputTokens: Number(req.inputTokens) || 0,
    cacheWriteTokens: Number(req.cacheWriteTokens) || 0,
    cacheReadTokens: Number(req.cacheReadTokens) || 0,
    outputTokens: Number(req.outputTokens) || 0,
    observedCost: typeof req.observedCost === "number" && Number.isFinite(req.observedCost) ? req.observedCost : null,
    model: req.model || "",
    atMs: nowMs,
  });

  const state = loadSessionState(req.harness, req.sessionId, req.cwd);
  if (state.ttlExpiries > prevState.ttlExpiries) {
    bumpGlobalMetrics({ ttlExpiriesObserved: state.ttlExpiries - prevState.ttlExpiries });
  }

  const B = Math.min(state.contextTokens, Math.max(BASE_SYS_TOKENS, state.liveWorkingSetTokens));
  const D = Math.max(state.deadPrefixTokens, state.ephemeralVisionTokens || 0);
  const resetCost = 1.25 * Math.min(B, 32_000) + 3_500;

  const skiRentalOptimal =
    state.contextTokens >= 68_000 &&
    D >= 24_000 &&
    state.cumulativeDeadTax >= resetCost;

  const coldTtlOptimal =
    prevIdleMs > CACHE_TTL_MS &&
    state.contextTokens >= 58_000 &&
    D >= 20_000;

  const hardCeiling = state.contextTokens >= HARD_EPOCH_CEILING;

  let shouldAutoCompact = false;
  if ((skiRentalOptimal || coldTtlOptimal || hardCeiling) && state.lastCompactedEpoch !== state.epochId) {
    shouldAutoCompact = true;
    saveWorkingSetMarkdown(req.harness, req.sessionId, req.cwd);
    if (req.autoCompactCapable) bumpGlobalMetrics({ autoCompactionsTriggered: 1 });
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
  const dead = Math.max(state.deadPrefixTokens, state.ephemeralVisionTokens || 0);
  if (dead > 40_000) return "stop";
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
    recordInterception(meta.harness, "output_projected", meta.toolName || "tool_output", Math.round(charsSaved / 4));
  }
  return { text: cleaned, changed: charsSaved > 0, charsSaved, spillPath };
}

export function printDoctor(pluginRoot) {
  const checks = [];
  const claudeSettings = path.join(HOME, ".claude", "settings.json");
  if (fs.existsSync(claudeSettings)) {
    const cs = readJsonSafe(claudeSettings, {});
    const on = cs.enabledPlugins?.["kv-cache-guard@local"] === true;
    checks.push(`[Claude Code]  ${on ? "OK (enabled)" : "MISSING"} | autoCompactWindow=${cs.autoCompactWindow ?? "default"} | statusLine=${cs.statusLine ? "wired" : "none"}`);
  } else {
    checks.push("[Claude Code]  not installed on this machine");
  }

  const agyConfig = path.join(HOME, ".gemini", "config", "config.json");
  const agyHooks = path.join(HOME, ".gemini", "config", "plugins", "kv-cache-guard", "hooks.json");
  if (fs.existsSync(path.join(HOME, ".gemini", "config"))) {
    const ac = readJsonSafe(agyConfig, {});
    const on = ac.plugins?.["kv-cache-guard"]?.enabled === true && fs.existsSync(agyHooks);
    checks.push(`[Antigravity]  ${on ? "OK (enabled)" : "MISSING"} | hooks=${fs.existsSync(agyHooks) ? "present" : "missing"}`);
  } else {
    checks.push("[Antigravity]  not installed on this machine");
  }

  const piSettings = path.join(HOME, ".pi", "agent", "settings.json");
  if (fs.existsSync(path.join(HOME, ".pi", "agent"))) {
    const ps = readJsonSafe(piSettings, {});
    const pkgs = Array.isArray(ps.packages) ? ps.packages : [];
    const on = pkgs.some((p) => String(p).includes("kv-cache-guard"));
    checks.push(`[Pi CLI]       ${on ? "OK (enabled)" : "MISSING"} | defaultModel=${ps.defaultModel || "default"} | cacheWarming=${ps.cacheWarming || "default"} | imageAutoResize=${Boolean(ps.images?.autoResize)}`);
  } else {
    checks.push("[Pi CLI]       not installed on this machine");
  }

  console.log(`=== kv-cache-guard v1.3.0 — Installation Health (${pluginRoot || CACHE_ROOT}) ===`);
  for (const line of checks) console.log(" ", line);
}

export function printReport() {
  ensureDirs();
  const g = readJsonSafe(GLOBAL_METRICS_FILE, {});
  const directSaved = Number(g.estimatedTokensSaved) || 0;
  const casReads = Number(g.duplicateReadsShortCircuited) || 0;
  const casSearches = Number(g.duplicateSearchesShortCircuited) || 0;
  const rewrites = Number(g.unboundedInputsAutoRewritten) || 0;
  const visionScaled = Number(g.visionPayloadsDownscaled) || 0;
  const projected = Number(g.outputsProjected) || 0;
  const projectedMB = ((Number(g.projectedCharsSaved) || 0) / 1048576).toFixed(2);
  const compactions = Number(g.autoCompactionsTriggered) || 0;
  const restored = Number(g.workingSetsRestored) || 0;
  const obsTurns = Number(g.observedCostTurns) || 0;
  const obsCost = typeof g.observedCost === "number" ? g.observedCost : null;

  console.log("=== kv-cache-guard v1.3.0 — Live Savings Summary ===");
  console.log(`  Direct prefix tokens prevented : ${directSaved.toLocaleString()} tok (~${Math.round((directSaved * 15) / 1000).toLocaleString()}k cumulative cache-read tokens avoided across turns)`);
  console.log(`  Duplicate reads blocked (CAS)  : ${casReads} files/URLs + ${casSearches} searches`);
  console.log(`  Outputs trimmed & spilled      : ${projected} outputs (${projectedMB} MB kept out of KV prefix)`);
  console.log(`  Inputs/images auto-bounded     : ${rewrites} commands/reads + ${visionScaled} vision payloads downscaled`);
  console.log(`  Auto-compactions / restores    : ${compactions} compactions / ${restored} working-set restores`);
  if (obsCost !== null && obsTurns > 0) {
    console.log(`  Observed Pi provider spend     : ${obsCost.toFixed(4)} across ${obsTurns} turns (${(obsCost / obsTurns).toFixed(4)}/turn)`);
  }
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
        `  [${harness}] ${sid.slice(0, 24)} | epoch=${st.epochId}, ctx=${Math.round(st.contextTokens / 1000)}k (live=${Math.round(st.liveWorkingSetTokens / 1000)}k, dead=${Math.round(st.deadPrefixTokens / 1000)}k) | casHits=${(st.stats.duplicateReadsShortCircuited || 0) + (st.stats.duplicateSearchesShortCircuited || 0)}, rewritten=${st.stats.inputsRewritten || 0}, visionScaled=${st.stats.visionDownscaled || 0}, estimated tokens saved=${Math.round((st.stats.tokensSavedEst || 0) / 1000)}k, observed cost=${typeof st.stats.observedCost === "number" ? st.stats.observedCost.toFixed(4) : "unavailable"}`
      );
    }
  }
  if (fs.existsSync(INTERCEPTIONS_FILE)) {
    try {
      const recent = fs.readFileSync(INTERCEPTIONS_FILE, "utf8").split("\n").filter(Boolean).slice(-12);
      if (recent.length > 0) {
        console.log("\n=== Last Real Interceptions ===");
        for (const line of recent) {
          const r = JSON.parse(line);
          console.log(`  ${r.at.slice(11, 19)} [${r.harness}] ${r.action.padEnd(17)} -${String(r.savedTokens).padStart(5)} tok | ${r.target}`);
        }
      }
    } catch {}
  }
}
