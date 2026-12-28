// Careful edits of other programs' JSON config files, and the paths and locks both the installer and the
// automatic tuning use.
//
// Rules: a file that cannot be read exactly, or that is read-only, is never written. Every write is preceded by a backup
// next to the file, is atomic, keeps the file's indentation, line ends and symlink, and gives up if the file changed
// meanwhile.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const HOME = os.homedir();
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.join(HOME, ".claude");
/** Next to the settings that it describes: people and clean-up tools empty ~/.cache, and containers do not keep it. */
export const DATA_DIR = path.join(CLAUDE_DIR, "kv-cache-guard");
export const CACHE_DIR = path.join(HOME, ".cache", "kv-cache-guard"); // for Pi, Antigravity and the installer

const WINDOWS = process.platform === "win32";
const LOCK_STALE_MS = 10 * 60 * 1000;
const CLOCK_SLACK_MS = 60_000; // a file can seem a moment newer than now

export class ConfigError extends Error {}

export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const label = (keys) => keys.map((k, i) => (i === 0 ? k : `[${JSON.stringify(k)}]`)).join("");
export const tilde = (file) => (file.startsWith(HOME + path.sep) ? `~${file.slice(HOME.length)}` : file);

export function lstatOrNull(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) ?? null;
}

const reasonOf = (err) => ({ EACCES: "permission denied", EPERM: "permission denied", ENOSPC: "the disk is full" })[err.code] ?? err.code;

/** An error as text: one plain sentence for what the system refuses, the whole trace for a mistake of our own. */
export function explain(err) {
  if (err instanceof ConfigError) return err.message;
  return err?.syscall && err.path ? `${tilde(err.dest ?? err.path)} cannot be changed (${reasonOf(err)}).` : err?.stack ?? String(err);
}

export function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const BACKUP = ".kv-cache-guard-backup-";
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{6}-\d{3}Z$/;

function stamp() {
  return new Date().toISOString().split(":").join("").split(".").join("-");
}

/**
 * Of our own backups of `file`, keeps the oldest, which is from before this plugin, and the two newest: settings can
 * hold secrets. One with a date in the future was made while the clock was wrong. Its age is unknown, so it stays.
 */
function dropOldBackups(file) {
  const dir = path.dirname(file);
  const start = `${path.basename(file)}${BACKUP}`;
  const now = stamp();
  const ours = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(start) && STAMP.test(entry.name.slice(start.length)) && entry.name.slice(start.length) <= now)
    .map((entry) => entry.name).sort();
  for (const name of ours.slice(1, -2)) fs.rmSync(path.join(dir, name), { force: true });
}

/**
 * Writes a temporary file next to `file` and moves it over `file` in one step. `check` runs just before that step, and
 * throws when `file` must stay as it is. In a folder of another program, `base` puts our name in the temporary one.
 */
export function writeFileAtomic(file, text, mode = 0o600, { base = file, check = () => {} } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${base}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode });
    if (!WINDOWS) fs.chmodSync(tmp, mode);
    // Windows refuses to replace a file while another program (or a virus scanner) has it open.
    for (let attempt = 0; ; attempt++) {
      check();
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (err) {
        if (attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
        sleep(50);
      }
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

const isRunning = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return err.code === "EPERM";
  }
};

/** Temporary files that killed processes left for `base` (see writeFileAtomic). One that is being written is not listed. */
export function leftovers(base) {
  const [dir, start] = [path.dirname(base), `${path.basename(base)}.tmp.`];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  return names.filter((name) => name.startsWith(start) && /^[1-9]\d*$/.test(name.slice(start.length))).filter((name) => {
    const entry = lstatOrNull(path.join(dir, name));
    return entry?.isFile() && (!isRunning(Number(name.slice(start.length))) || isStale(entry));
  }).map((name) => path.join(dir, name));
}

export function dropLeftovers(...bases) {
  for (const file of bases.flatMap(leftovers)) {
    try {
      fs.rmSync(file, { force: true });
    } catch {} // a folder that became read-only
  }
}

/** Deletes the oldest files of one of our own folders. */
export function keepNewest(dir, max) {
  const files = fs.readdirSync(dir).map((name) => path.join(dir, name));
  if (files.length <= max) return;
  const soon = Date.now() + CLOCK_SLACK_MS; // a later date comes from a wrong clock, and counts as old
  const time = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const aged = files.map((file) => ({ file, at: time(file) })).sort((a, b) => (a.at > soon ? 0 : a.at) - (b.at > soon ? 0 : b.at));
  for (const { file } of aged.slice(0, files.length - max)) fs.rmSync(file, { force: true });
}

const lockPath = (name) => path.join(DATA_DIR, `${name}.lock`);
const isStale = (entry) => Math.abs(Date.now() - entry.mtimeMs) > LOCK_STALE_MS; // also when a wrong clock dated it in the future

/** Does a run hold this lock? An old one, which a killed run left, is removed. */
export function isLocked(name) {
  const held = fs.statSync(lockPath(name), { throwIfNoEntry: false });
  if (!held || !isStale(held)) return Boolean(held);
  fs.rmSync(lockPath(name), { recursive: true, force: true });
  return false;
}

/** Runs `fn` while holding a lock directory. Returns undefined, without running it, when the lock is not free in time. */
export function withLock(name, waitMs, fn) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const lock = lockPath(name);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      // On Windows, a directory that is just being removed reports EPERM.
      if (err.code !== "EEXIST" && err.code !== "EPERM") throw err;
      const held = fs.statSync(lock, { throwIfNoEntry: false });
      if (held && isStale(held)) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) return undefined;
      sleep(20);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** For a path in a command that a shell runs: `$` and backticks in it are ordinary characters. */
export const shellQuote = (file) => (WINDOWS ? `"${file}"` : `'${file.replaceAll("'", "'\\''")}'`);

/** A JSON config file opened for planned edits. */
export class JsonFile {
  constructor(file) {
    this.file = file;
    this.real = file;
    this.raw = null;
    this.mode = 0o600;
    this.data = {};
    this.changes = [];
    this.dropIfEmpty = false; // set when undoing changes in a file that this plugin created
    let bytes;
    try {
      const entry = lstatOrNull(file);
      if (!entry) return;
      try {
        this.real = fs.realpathSync(file);
      } catch (err) {
        if (err.code !== "ENOENT" || !entry.isSymbolicLink()) throw err;
        throw new ConfigError(`${tilde(file)} is a symlink to a missing file. Fix or remove the link first.`);
      }
      const stat = fs.statSync(this.real);
      if (!stat.isFile()) throw new ConfigError(`${tilde(file)} is not a regular file.`);
      this.mode = stat.mode & 0o777;
      bytes = fs.readFileSync(this.real);
      this.raw = bytes.toString("utf8");
    } catch (err) {
      throw err instanceof ConfigError ? err : new ConfigError(`${tilde(file)} cannot be read (${reasonOf(err)}), so it was left alone.`);
    }
    if (!Buffer.from(this.raw).equals(bytes)) throw new ConfigError(`${tilde(file)} is not UTF-8 text, so it was left alone.`);
    const text = this.raw.startsWith("\uFEFF") ? this.raw.slice(1) : this.raw;
    if (text.trim() === "") return;
    let rounded = null;
    try {
      this.data = JSON.parse(text, (_key, value, context) => {
        if (typeof value === "number" && !Number.isSafeInteger(value) && (Number.isInteger(value) || !Number.isFinite(value)) && String(value) !== context?.source) rounded = context?.source;
        return value;
      });
    } catch (err) {
      throw new ConfigError(`${tilde(file)} is not valid JSON (${err.message}). Comments and trailing commas are not allowed. Fix it and run this again.`);
    }
    if (rounded !== null) throw new ConfigError(`${tilde(file)} holds a number that is too large to copy exactly (${rounded}), so it was left alone.`);
    if (!isObject(this.data)) throw new ConfigError(`${tilde(file)} does not contain a JSON object.`);
  }

  /** Somebody who makes a file read-only does not want it changed, even where the system would let us replace it. */
  get readOnly() {
    if (this.raw === null) return false;
    try {
      fs.accessSync(this.real, fs.constants.W_OK);
    } catch {
      return true;
    }
    return (this.mode & 0o222) === 0; // an administrator may write everything
  }

  get(keys) {
    let node = this.data;
    for (const key of keys) {
      if (!isObject(node) || !Object.hasOwn(node, key)) return undefined;
      node = node[key];
    }
    return node;
  }

  /**
   * Sets a value and returns the parents it had to create, so that they can be removed again. A key that comes back
   * goes `at` the place it had among the others.
   */
  set(keys, value, at = Infinity) {
    let node = this.data;
    const createdParents = [];
    keys.slice(0, -1).forEach((key, i) => {
      if (node[key] === undefined) {
        node[key] = {};
        createdParents.push(keys.slice(0, i + 1));
      } else if (!isObject(node[key])) {
        throw new ConfigError(`${tilde(this.file)}: "${label(keys.slice(0, i + 1))}" is not an object, so nothing can be added to it.`);
      }
      node = node[key];
    });
    const after = Object.hasOwn(node, keys.at(-1)) ? [] : Object.entries(node).slice(at);
    for (const [key] of after) delete node[key];
    node[keys.at(-1)] = value;
    Object.assign(node, Object.fromEntries(after));
    this.changes.push(`set ${label(keys)} = ${JSON.stringify(value)}`);
    return createdParents;
  }

  /** Returns the place the key had among the others, for when it comes back. */
  remove(keys) {
    const parent = keys.length > 1 ? this.get(keys.slice(0, -1)) : this.data;
    if (!isObject(parent) || !Object.hasOwn(parent, keys.at(-1))) return undefined;
    const at = Object.keys(parent).indexOf(keys.at(-1));
    delete parent[keys.at(-1)];
    this.changes.push(`remove ${label(keys)}`);
    return at;
  }

  removeEmptyParents(createdParents) {
    for (const keys of [...(createdParents || [])].reverse()) {
      const parent = this.get(keys);
      if (parent && Object.keys(parent).length === 0) this.remove(keys);
    }
  }

  /** The new text, in the style of the old one. */
  render() {
    const old = this.raw ?? "";
    const eol = old.includes("\r\n") ? "\r\n" : "\n";
    const second = old.split("\n")[1] ?? "";
    const indent = second.slice(0, second.length - second.trimStart().length) || 2;
    const text = JSON.stringify(this.data, null, indent).split("\n").join(eol);
    const ending = old === "" || old.endsWith("\n") ? eol : "";
    return `${old.startsWith("\uFEFF") ? "\uFEFF" : ""}${text}${ending}`;
  }

  /** Our name for the temporary file, so that one left by a killed run can be told from those of other programs. */
  get base() {
    return `${this.real}.kv-cache-guard`;
  }

  checkWritable() {
    if (this.readOnly) throw new ConfigError(`${tilde(this.file)} is read-only, so it was left alone. Make it writable and run this again.`);
  }

  /** Writes the planned changes; returns the backup's path, or null when there was nothing to back up. */
  commit() {
    if (this.changes.length === 0) return null;
    this.checkWritable();
    const check = () => {
      const now = lstatOrNull(this.file) ? fs.readFileSync(this.real, "utf8") : null;
      if (now !== this.raw) throw Object.assign(new ConfigError(`${tilde(this.file)} changed while this was running. Run it again.`), { changedMeanwhile: true });
    };
    let backup = null;
    try {
      if (this.raw !== null) {
        const copy = `${this.real}${BACKUP}${stamp()}`;
        fs.copyFileSync(this.real, copy, fs.constants.COPYFILE_EXCL);
        backup = copy;
        if (!WINDOWS) fs.chmodSync(backup, this.mode);
      }
      if (this.dropIfEmpty && Object.keys(this.data).length === 0) {
        check();
        fs.rmSync(this.real);
      } else writeFileAtomic(this.real, this.render(), this.mode, { base: this.base, check });
    } catch (err) {
      if (backup) fs.rmSync(backup, { force: true });
      throw err instanceof ConfigError || !err.syscall ? err : new ConfigError(`${tilde(this.file)} cannot be written (${reasonOf(err)}), so it was left alone.`);
    }
    try {
      dropOldBackups(this.real);
    } catch {} // the settings are saved, which is what counts
    return backup;
  }
}

/** What this plugin changed, and whether it is switched off. */
export const STATE_FILE = path.join(DATA_DIR, "state.json");
