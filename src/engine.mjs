// What Pi and Antigravity use while a chat runs: skip a read whose lines are still in the chat, start huge logs with
// their first lines, and trim long command output.
//
// A wrong "already in your context" makes the model work with text it never saw. So a read counts as seen only for
// the lines that were compared with the file and found in the result, and a refused read always runs when repeated.
// Memory is per session and never written to disk, except the full text of output that was trimmed.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { CACHE_DIR, HOME, keepNewest } from "./config-file.mjs";

const SPILL_DIR = path.join(CACHE_DIR, "spill");
const AGY_DIR = path.join(CACHE_DIR, "antigravity");
const MAX_PROOF_BYTES = 4 * 1024 * 1024;
const HEAVY_BYTES = 64 * 1024;
const HEAVY_EXTS = new Set([".jsonl", ".log", ".ndjson", ".csv", ".tsv", ".sql", ".dump"]);
const HEAVY_NAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock"]);
export const FIRST_LINES = 200;
const TRIM_OVER = 12 * 1024;
const TRIM_HEAD = 6 * 1024;
const TRIM_TAIL = 5 * 1024;
const BRIEF_MAX = 9_000;
const END = Number.MAX_SAFE_INTEGER;

/** An absolute path, and a key that is equal for two spellings of the same file. */
export function locate(rawPath, cwd) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") return null;
  let file = rawPath;
  if (file === "~" || file.startsWith("~/") || file.startsWith("~\\")) file = path.join(HOME, file.slice(1));
  file = path.resolve(cwd || process.cwd(), file);
  let real = file;
  try {
    real = fs.realpathSync.native(file);
  } catch {} // a file that does not exist yet
  return { file, key: process.platform === "win32" ? real.toLowerCase() : real };
}

/** How many lines to start with when a large log or lock file is read without a range; 0 to leave the call alone. */
export function firstLinesOf(file) {
  const name = path.basename(file).toLowerCase();
  if (!HEAVY_EXTS.has(path.extname(name)) && !HEAVY_NAMES.has(name)) return 0;
  let handle;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= HEAVY_BYTES) return 0;
    handle = fs.openSync(file, "r");
    const chunk = Buffer.alloc(Math.min(stat.size, MAX_PROOF_BYTES));
    const length = fs.readSync(handle, chunk, 0, chunk.length, 0);
    let lines = 0;
    for (let at = chunk.indexOf(10); at >= 0 && at < length && lines <= FIRST_LINES; at = chunk.indexOf(10, at + 1)) lines += 1;
    return lines > FIRST_LINES ? FIRST_LINES : 0;
  } catch {
    return 0;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

export function firstLinesNote(file, how) {
  return `kv-cache-guard: this is a large file, so only its first ${FIRST_LINES} lines were read. ${how} Searching ${JSON.stringify(path.basename(file))} is cheaper than reading all of it.`;
}

/** True the first time a conversation asks for this file. Only a hash is stored. */
export function firstRequest(conversation, key) {
  fs.mkdirSync(AGY_DIR, { recursive: true, mode: 0o700 });
  const mark = path.join(AGY_DIR, crypto.createHash("sha256").update(`${conversation}\n${key}`).digest("hex").slice(0, 32));
  try {
    fs.writeFileSync(mark, "", { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
  keepNewest(AGY_DIR, 512);
  return true;
}

function readText(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_PROOF_BYTES) return null;
  const bytes = fs.readFileSync(file);
  return bytes.includes(0) ? null : bytes.toString("utf8");
}

const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex");
const withoutCr = (line) => (line.endsWith("\r") ? line.slice(0, -1) : line);

function linesOf(text) {
  const lines = text.split("\n").map(withoutCr);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Files read and edited in one session. */
export class Ledger {
  constructor() {
    this.files = new Map(); // key -> { hash, seen: [{ from, to, callId }], refused }
    this.edits = new Map(); // key -> path, oldest first
    this.narrowed = new Set();
    this.skipped = 0;
  }

  /** The chat was compacted or rewound: what was read before may be gone. */
  forgetReads() {
    this.files.clear();
    this.narrowed.clear();
  }

  /**
   * True when every requested line is still in the chat and the file is unchanged. `inContext(callId)` tells whether
   * the result of an earlier call is still there. A file is refused once; it must be read again before it can be
   * refused again, so a model that repeats a request, in any order, always gets the file.
   */
  isRepeat({ file, key }, offset, limit, inContext) {
    const known = this.files.get(key);
    if (!known || known.refused) return false;
    const text = readText(file);
    if (text === null || hashOf(text) !== known.hash) return false;
    const from = Math.max(1, offset || 1);
    const last = linesOf(text).length;
    const to = limit > 0 ? Math.min(from + limit - 1, last) : last;
    let next = from;
    for (const part of known.seen.filter((s) => inContext(s.callId)).sort((a, b) => a.from - b.from)) {
      if (part.from > next) break;
      next = Math.max(next, part.to + 1);
    }
    if (from > last || next <= to) return false;
    known.refused = true;
    this.skipped += 1;
    return true;
  }

  /** Notes the lines of `delivered` that are really the file's lines, starting at `offset`. */
  delivered({ file, key }, offset, delivered, callId) {
    const text = readText(file);
    if (text === null) return;
    const lines = linesOf(text);
    const got = String(delivered).split("\n").map(withoutCr);
    const from = Math.max(1, offset || 1);
    let count = 0;
    while (count < got.length && from + count <= lines.length && got[count] === lines[from - 1 + count]) count += 1;
    if (count === 0) return;
    const hash = hashOf(text);
    let known = this.files.get(key);
    if (!known || known.hash !== hash) this.files.set(key, (known = { hash, seen: [], refused: false }));
    known.seen.push({ from, to: from + count - 1 >= lines.length ? END : from + count - 1, callId });
    known.refused = false;
  }

  edited({ file, key }) {
    this.edits.delete(key);
    this.edits.set(key, file);
  }

  /** Instructions for a compaction: which files were changed, newest first. */
  brief() {
    if (this.edits.size === 0) return "";
    const head = "Keep the exact paths of the files changed in this session (newest first):";
    let text = head;
    for (const file of [...this.edits.values()].reverse()) {
      const line = `\n- ${JSON.stringify(file)}`; // escaped, so that a file name cannot add lines of its own
      if (text.length + line.length > BRIEF_MAX - 20) return `${text}\n- and more`;
      text += line;
    }
    return text;
  }
}

/** Removes colour codes and the overwritten states of progress bars, as a terminal would show the text. */
export function plainText(input) {
  const s = String(input ?? "");
  let out = "";
  let line = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\n") {
      out += `${line}\n`;
      line = "";
      i += 1;
    } else if (c === "\r") {
      let end = i;
      while (s[end] === "\r") end += 1;
      // Before a line end, or at the very end, nothing is written over the line, so it stays.
      if (end < s.length && s[end] !== "\n") line = "";
      i = end;
    } else if (c === "\u001b") i = afterEscape(s, i);
    else {
      line += c;
      i += 1;
    }
  }
  return out + line;
}

/** Index after the escape sequence at `i`. A sequence that never ends properly loses only its first characters. */
function afterEscape(s, i) {
  const kind = s[i + 1];
  const between = (at, low, high) => s.charCodeAt(at) >= low && s.charCodeAt(at) <= high; // false past the end
  if (kind === "[") {
    let at = i + 2;
    while (between(at, 0x20, 0x3f)) at += 1;
    return between(at, 0x40, 0x7e) ? at + 1 : at;
  }
  if (kind === "]" || kind === "P" || kind === "X" || kind === "^" || kind === "_") {
    for (let at = i + 2; at < s.length && s[at] !== "\n"; at++) {
      if (s[at] === "\u0007") return at + 1;
      if (s[at] === "\u001b" && s[at + 1] === "\\") return at + 2;
    }
    return i + 2;
  }
  let at = i + 1;
  while (between(at, 0x20, 0x2f)) at += 1;
  return between(at, 0x30, 0x7e) ? at + 1 : at;
}

export function foldRepeats(text) {
  const out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; ) {
    let same = 1;
    while (i + same < lines.length && lines[i + same] === lines[i]) same += 1;
    const blank = lines[i].trim() === "";
    if (same <= 2) out.push(...lines.slice(i, i + same));
    else if (blank) out.push(lines[i], lines[i]);
    else out.push(lines[i], `  ... [the line above ${same - 1} more times]`);
    i += same;
  }
  return out.join("\n");
}

/** Shortens long command output. The untouched original is saved, and its path is in the shortened text. */
export function trimOutput(original) {
  const text = String(original ?? "");
  if (text.length < 256) return text;
  let short = foldRepeats(plainText(text));
  if (short.length > TRIM_OVER) {
    let saved;
    try {
      fs.mkdirSync(SPILL_DIR, { recursive: true, mode: 0o700 });
      saved = path.join(SPILL_DIR, `out-${Date.now()}-${hashOf(text).slice(0, 12)}.txt`);
      fs.writeFileSync(saved, text, { encoding: "utf8", mode: 0o600 });
      keepNewest(SPILL_DIR, 48);
    } catch {
      return short; // without a copy, nothing may be left out
    }
    const omitted = short.length - TRIM_HEAD - TRIM_TAIL;
    short = `${wholeStart(short.slice(0, TRIM_HEAD))}\n\n... [${omitted} characters left out by kv-cache-guard; full output: ${saved}] ...\n\n${wholeEnd(short.slice(-TRIM_TAIL))}`;
  }
  return short.length < text.length ? short : text;
}

const isHighHalf = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowHalf = (c) => c >= 0xdc00 && c <= 0xdfff;
const wholeStart = (text) => (isHighHalf(text.charCodeAt(text.length - 1)) ? text.slice(0, -1) : text);
const wholeEnd = (text) => (isLowHalf(text.charCodeAt(0)) ? text.slice(1) : text);
