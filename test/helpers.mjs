// Runs the real command, hooks and installer in new processes with a throwaway home folder.
// Set KVG_ROOT to run the same tests against another copy of the plugin.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(process.env.KVG_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
export const WINDOWS = process.platform === "win32";
const CLI = path.join(ROOT, "adapters", "cli.mjs");
const DAY = 86_400_000;

export class World {
  constructor(t) {
    // A space in the path, because many home folders have one. realpath: macOS temp folders are symlinks.
    this.home = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kvg-test-"))), "a home");
    this.work = path.join(this.home, "work");
    fs.mkdirSync(this.work, { recursive: true });
    this.claude = path.join(this.home, ".claude");
    this.settings = path.join(this.claude, "settings.json");
    this.state = path.join(this.claude, "kv-cache-guard", "state.json");
    this.cache = path.join(this.home, ".cache", "kv-cache-guard");
    this.managed = path.join(this.home, "managed");
    this.bin = path.join(this.home, "bin");
    this.env = {};
    // Settings of the Claude Code session that may be running these tests must not leak in.
    for (const [key, value] of Object.entries(process.env)) if (!["CLAUDE", "ANTHROPIC", "DISABLE_", "ENABLE_", "FORCE_"].some((start) => key.startsWith(start))) this.env[key] = value;
    const system = WINDOWS ? path.join(process.env.SystemRoot, "System32") : "/usr/bin:/bin";
    Object.assign(this.env, {
      HOME: this.home, USERPROFILE: this.home, APPDATA: path.join(this.home, "AppData"), SHELL: "/bin/sh",
      KV_CACHE_GUARD_MANAGED_DIR: this.managed, PATH: [this.bin, path.dirname(process.execPath), system].join(path.delimiter),
    });
    if (WINDOWS) for (const key of Object.keys(this.env)) if (key !== "PATH" && key.toUpperCase() === "PATH") delete this.env[key];
    t.after(() => fs.rmSync(path.dirname(this.home), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  }

  write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
    return file;
  }

  file(name, content) {
    return this.write(path.join(this.work, name), content);
  }

  json(file) {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  get(file = this.settings) {
    return fs.existsSync(file) ? this.json(file) : undefined;
  }

  /** `preload` is code that runs first in the new process, to make something happen in the middle of its work. */
  args(args, preload) {
    return [...(preload ? ["--require", this.write(path.join(this.home, "preload.cjs"), preload)] : []), CLI, ...args];
  }

  run(args, { input = "", env = {}, preload } = {}) {
    return spawnSync(process.execPath, this.args(args, preload), { input, env: { ...this.env, ...env }, encoding: "utf8" });
  }

  cli(args, options) {
    const res = this.run(args, options);
    if (res.status !== 0) throw new Error(`${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout;
  }

  start(args, { preload } = {}) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, this.args(args, preload), { env: this.env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      child.on("close", (status) => resolve({ status, out }));
    });
  }

  install(...args) {
    return spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), ...args], { env: this.env, encoding: "utf8" });
  }

  /** A stand-in for the `claude` command: logs its arguments and keeps the marketplace list as Claude Code does. */
  stubClaude() {
    const log = path.join(this.home, "claude-calls.txt");
    const script = this.write(path.join(this.bin, "stub.mjs"), `
      import fs from "node:fs"; import path from "node:path";
      const args = process.argv.slice(2), dir = ${JSON.stringify(path.join(this.claude, "plugins"))}, file = path.join(dir, "known_marketplaces.json");
      fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
      const known = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
      if (args[1] === "marketplace" && args[2] === "add") known[JSON.parse(fs.readFileSync(path.join(args[3], ".claude-plugin", "marketplace.json"), "utf8")).name] = { source: { source: "directory", path: args[3] }, installLocation: args[3] };
      if (args[1] === "marketplace" && args[2] === "remove") delete known[args[3]];
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(known));`);
    this.write(path.join(this.bin, "claude.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
    fs.chmodSync(this.write(path.join(this.bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`), 0o755);
    return () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  }

  /** Every path under the home folder with its content, to prove what did and did not change. */
  tree(dir = this.home, out = {}) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const key = path.relative(this.home, full);
      if (entry.isSymbolicLink()) out[key] = `-> ${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) {
        out[key] = "dir";
        this.tree(full, out);
      } else out[key] = fs.readFileSync(full, "utf8");
    }
    return out;
  }

  log(name, rows) {
    return this.write(path.join(this.claude, "projects", "-work", name), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  }

  /**
   * Chats that grow slowly up to `peak`: for these, compacting at a good size pays. Every fourth one is `hasty`: it
   * grows fast and ends soon after, so compacting it is a waste. In each the user goes away `pauses` times, for 20
   * minutes, so a cache that lives an hour (`hour`) pays.
   */
  history({ chats = 28, peak = 366_000, hasty = true, prefix = "h", ago = 3 * DAY, pauses = 2, hour = true } = {}) {
    for (let c = 0; c < chats; c++) {
      const chat = new Chat({ id: `${prefix}${c}`, at: Date.now() - ago + c * 60_000 });
      const [step, end] = hasty && c % 4 === 3 ? [10_000, Math.min(peak, 300_000)] : [1_500, peak];
      const breaks = Array.from({ length: pauses }, (_, i) => ((i + 1) * end) / (pauses + 1));
      for (let size = 40_000; size <= end; size += step) {
        const back = breaks.some((at) => size >= at && size - step < at);
        if (back) chat.user("go on", 20 * 60_000);
        chat.answer({ size, hour, ...(back && !hour ? { cached: 0 } : {}) });
      }
      this.log(`${prefix}${c}.jsonl`, chat.rows);
    }
  }

  /** A subagent's log and what Claude Code notes next to it. */
  agent(name, rows, meta = { agentType: "general-purpose" }, session = "m") {
    this.write(path.join(this.claude, "projects", "-work", session, "subagents", `agent-${name}.meta.json`), meta);
    return this.log(path.join(session, "subagents", `agent-${name}.jsonl`), rows);
  }
}

/** Writes log rows in the shape Claude Code uses. Prices of the default model per million: 4, 5, 8, 0.2, 20. */
export class Chat {
  constructor({ id = "c", at = Date.now() - 2 * DAY, model = "claude-opus-5-6", sub = false } = {}) {
    Object.assign(this, { id, at, model, sub, size: 0, rows: [], n: 0 });
  }

  row(type, extra) {
    const row = { type, uuid: `${this.id}-u${this.rows.length}`, timestamp: new Date(this.at).toISOString(), isSidechain: this.sub, ...extra };
    this.rows.push(row);
    return row;
  }

  user(text = "go on", after = 1000) {
    this.at += after;
    return this.row("user", { message: { role: "user", content: text } });
  }

  toolResult(after = 1000) {
    this.at += after;
    return this.row("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } });
  }

  attach(attachment) {
    return this.row("attachment", { attachment });
  }

  /** `ahead`: the summary was written in advance, in the background. */
  compact({ ahead = false } = {}) {
    this.row("system", { subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: this.size, ...(ahead ? { precomputed: true } : {}) } });
    this.size = 0;
  }

  /** `cached`: tokens read from the cache; the rest of `size` is written, for an hour in main chats. */
  answer({ size, cached = this.size, out = 200, after = 2000, tools = [], hour = !this.sub, model = this.model, effort = "high" }) {
    this.at += after;
    const write = size - cached;
    const usage = {
      input_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: cached, output_tokens: out,
      cache_creation: { ephemeral_1h_input_tokens: hour ? write : 0, ephemeral_5m_input_tokens: hour ? 0 : write },
    };
    const content = tools.map((tool, i) => ({ type: "tool_use", id: `${this.id}-t${this.n}-${i}`, ...tool }));
    this.size = size;
    return this.row("assistant", { effort, message: { id: `${this.id}-m${this.n++}`, model, role: "assistant", content, usage } });
  }
}
