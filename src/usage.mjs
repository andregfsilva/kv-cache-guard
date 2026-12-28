// Reads Claude Code's own session logs on this computer and works out where the tokens went.
//
// Nothing leaves the computer. Reports hold totals only: never text, file paths or project names. The names of
// your own skills and connectors appear on your screen, and are not written to any file by this module.

import fs from "node:fs";
import path from "node:path";
import { CLAUDE_DIR } from "./config-file.mjs";

/** $ per million tokens: input, 5-minute cache write, 1-hour cache write, cache read, output. */
export const PRICES = {
  checked: "2026-12-28",
  source: "https://platform.claude.com/docs/en/about-claude/pricing",
  "fable-5-2": [8, 10, 16, 0.2, 40],
  "fable-5-1": [10, 12.5, 20, 0.25, 50],
  "fable-5": [10, 12.5, 20, 1, 50],
  "opus-5-6": [4, 5, 8, 0.2, 20],
  "opus-5-5": [4, 5, 8, 0.2, 20],
  "opus-5": [5, 6.25, 10, 0.5, 25],
  "opus-4-8": [5, 6.25, 10, 0.5, 25],
  "opus-4-7": [5, 6.25, 10, 0.5, 25],
  "opus-4-6": [5, 6.25, 10, 0.5, 25],
  "opus-4-5": [5, 6.25, 10, 0.5, 25],
  "sonnet-5-6": [2, 2.5, 4, 0.1, 10],
  "sonnet-5-5": [2, 2.5, 4, 0.1, 10],
  "sonnet-5": [2, 2.5, 4, 0.2, 10],
  "sonnet-4-6": [3, 3.75, 6, 0.3, 15],
  "sonnet-4-5": [3, 3.75, 6, 0.3, 15],
  "haiku-5-5": [0.1, 0.125, 0.2, 0.01, 0.5],
  "haiku-4-5": [1, 1.25, 2, 0.1, 5],
};
const HAIKU_STEP = 100_000; // Haiku 5.5 costs five times as much once a prompt is larger than this
const FAST_MODE = 2;

export const MIN_RESPONSES = 2000; // below this, sizes are not simulated and before/after is "too early"

export const CHARS_PER_TOKEN = 2.3;
const RECENT_MS = 7 * 86_400_000;
const HISTORY_MS = 30 * 86_400_000; // as long as Claude Code keeps logs by default
const HOUR = 3600;
const FIVE_MINUTES = 300;

/** Models with a 1M window of their own. On others, holding back a compaction could run into the limit. */
export const LARGE_WINDOW = new Set(["fable-5-2", "fable-5-1", "fable-5", "opus-5-6", "opus-5-5", "opus-5", "opus-4-8", "opus-4-7", "sonnet-5-6", "sonnet-5-5", "sonnet-5", "haiku-5-5"]);

/** `us.anthropic.claude-opus-5-6-20260901-v1:0[1m]` -> `opus-5-6` */
export function modelName(id) {
  const text = String(id || "").toLowerCase();
  const at = text.indexOf("claude-");
  if (at < 0) return text;
  const parts = [];
  for (const part of text.slice(at + 7).split("[")[0].split("@")[0].split("-")) {
    const isNumber = part !== "" && [...part].every((c) => c >= "0" && c <= "9");
    if (parts.length > 0 && !(isNumber && part.length < 3)) break;
    parts.push(part);
  }
  return parts.join("-");
}

export function ratesOf(model, contextTokens, fast) {
  const rates = Array.isArray(PRICES[model]) ? PRICES[model] : null;
  const times = (model === "haiku-5-5" && contextTokens > HAIKU_STEP ? 5 : 1) * (fast ? FAST_MODE : 1);
  return rates && times !== 1 ? rates.map((r) => r * times) : rates;
}

/** What a call costs on `model`. `writeRate` is the average price of the tokens it wrote to the cache. */
export function price(call, model, sub) {
  const size = call.input + call.w5 + call.w1 + call.read;
  const rates = ratesOf(model, size, call.fast);
  const [input, w5, w1, read, out] = rates || [0, 0, 0, 0, 0];
  const costs = { input: (call.input * input) / 1e6, write: (call.w5 * w5 + call.w1 * w1) / 1e6, read: (call.read * read) / 1e6, out: (call.out * out) / 1e6 };
  const written = call.w5 + call.w1;
  return {
    model, size, rates, costs,
    cost: costs.input + costs.write + costs.read + costs.out,
    writeRate: written ? (call.w5 * w5 + call.w1 * w1) / written : sub ? w5 : w1,
  };
}

/** The files of each session together, newest session first, and in each the main chat before its subagents. */
function sessions(root, since) {
  const found = new Map(); // main log without its extension -> { at, main, subs }
  const add = (file, at, session) => {
    const key = session ?? file.slice(0, -6);
    if (!found.has(key)) found.set(key, { at: 0, main: [], subs: [] });
    const group = found.get(key);
    group.at = Math.max(group.at, at);
    (session ? group.subs : group.main).push({ file, sub: Boolean(session) });
  };
  const walk = (dir, session) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, session ?? (entry.name === "subagents" ? dir : null));
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const at = fs.statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? 0;
        if (at >= since) add(full, at, session);
      }
    }
  };
  walk(root, null);
  return [...found.values()].sort((a, b) => b.at - a.at).map((group) => [...group.main, ...group.subs]);
}

const num = (value) => Number(value) || 0;
const INTERESTING = ['"type":"assistant"', '"type":"user"', '"type":"attachment"', '"compact_boundary"'];

const LONG_OUTPUT = 8_000;
const SAVED = "Full output saved to: ";
const SHELLS = ["Bash", "PowerShell"];

/** Follows the long command output of one chat, and what Claude did after one was cut and saved to a file. */
class Outputs {
  constructor() {
    this.list = []; // { at: the first request that holds it, size, file, steps and back: what going back to it took }
    this.asked = new Map(); // tool call -> its command, and the outputs that Claude went back to with it
  }

  call({ id, name, input }, at, epoch) {
    const cut = this.list.filter((o) => o.file);
    const shell = SHELLS.includes(name);
    if (!shell && cut.length === 0) return;
    const text = shell ? String(input?.command ?? "") : JSON.stringify(input ?? {});
    // It opened the file, or ran much the same command within three requests.
    const back = cut.filter((o) => text.includes(o.file) || (shell && epoch === o.epoch && at < o.at + 3 && alike(text, o.command)));
    for (const o of back) o.steps.add(at);
    this.asked.set(id, { command: shell ? text : null, back });
  }

  result(block, savedSize, at, epoch, time) {
    const asked = this.asked.get(block.tool_use_id);
    if (!asked) return;
    this.asked.delete(block.tool_use_id);
    const text = textOf(block.content);
    for (const o of asked.back) o.back += text.length;
    if (asked.command === null || block.is_error) return;
    const saved = text.startsWith("<persisted-output>") ? text.indexOf(SAVED) : -1;
    const file = saved >= 0 ? text.slice(saved + SAVED.length).split("\n", 1)[0].trim().split("\\").join("/").split("/").at(-1) : null;
    const size = file ? savedSize || sizeIn(text) : text.length;
    if (size > LONG_OUTPUT) this.list.push({ at, epoch, time, size, file, command: file ? asked.command : "", steps: new Set(), back: 0 });
  }
}

const textOf = (content) => (typeof content === "string" ? content : (Array.isArray(content) ? content : []).filter((b) => b?.type === "text").map((b) => String(b.text || "")).join("\n"));

/** "Output too large (45.2KB). ..." -> 46285 */
function sizeIn(text) {
  const size = text.slice(text.indexOf("(") + 1, text.indexOf(")"));
  return Math.round(Number.parseFloat(size) * (size.endsWith("MB") ? 1024 ** 2 : size.endsWith("KB") ? 1024 : 1)) || 0;
}

/** Do two commands share at least half of their words? */
function alike(a, b) {
  const [x, y] = [a, b].map((command) => new Set(command.match(/[\w./-]{2,}/g)));
  const shared = [...x].filter((word) => y.has(word)).length;
  return shared > 0 && shared >= (x.size + y.size - shared) / 2;
}

class Thread {
  constructor(sub) {
    this.sub = sub;
    this.agentType = null;
    this.takesDefaultModel = false;
    this.calls = [];
    this.byId = new Map();
    this.loads = []; // lists loaded at the start or later: { at, kind, ... }
    this.offers = new Map(); // agent types that Claude can start from here, and since when
    this.used = new Set(); // names of the tools it called
    this.outputs = new Outputs();
    this.ownText = 0; // characters of its task and of CLAUDE.md files, before the first answer
    this.epoch = 0;
    this.inAdvance = new Set(); // epochs that begin with a summary written in advance, in the background
    this.lastOther = 0;
    this.gotMessage = false;
    this.endedInError = false;
    this.modelCommand = false; // /model was used after the last answer
    this.fromSkill = false; // an agent that a skill started, so Claude did not choose its type
  }

  assistant(row, time, log) {
    const message = row.message || {};
    this.endedInError = row.isApiErrorMessage === true || message.model === "<synthetic>";
    const usage = message.usage;
    if (!usage || !message.id || message.model === "<synthetic>") return;
    let call = this.byId.get(message.id);
    if (!call) {
      const prev = this.calls.at(-1);
      call = {
        t: time, tEnd: time, model: modelName(message.model), effort: String(row.effort || ""), fast: usage.speed === "fast",
        input: 0, w5: 0, w1: 0, read: 0, out: 0, epoch: this.epoch,
        id: message.id, own: true,
        gap: prev ? ((this.lastOther || prev.tEnd) - prev.t) / 1000 : 0,
        afterMessage: this.gotMessage,
      };
      this.byId.set(message.id, call);
      this.calls.push(call);
      this.lastOther = 0;
      this.gotMessage = false;
      this.modelCommand = false;
    }
    // One response is logged as several lines, each repeating or completing the same usage.
    const written = num(usage.cache_creation_input_tokens);
    const hour = num(usage.cache_creation?.ephemeral_1h_input_tokens);
    call.tEnd = time || call.tEnd;
    call.input = Math.max(call.input, num(usage.input_tokens));
    call.w1 = Math.max(call.w1, hour);
    call.w5 = Math.max(call.w5, written - hour);
    call.read = Math.max(call.read, num(usage.cache_read_input_tokens));
    call.out = Math.max(call.out, num(usage.output_tokens));
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== "tool_use") continue;
      const name = String(block.name || "");
      this.used.add(name);
      if (log.wantsOutputs) this.outputs.call(block, this.calls.length - 1, this.epoch);
      if (name === "Skill") log.usedSkills.add(String(block.input?.skill || ""));
      else if (name.startsWith("mcp__")) log.usedTools.add(squash(name));
    }
  }

  user(row, time, log) {
    this.lastOther = time || this.lastOther;
    const content = row.message?.content;
    if (log.wantsOutputs && Array.isArray(content)) {
      for (const block of content) if (block?.type === "tool_result") this.outputs.result(block, row.toolUseResult?.persistedOutputSize, this.calls.length, this.epoch, time);
    }
    const texts = typeof content === "string" ? [content] : (Array.isArray(content) ? content : []).filter((b) => b?.type === "text").map((b) => String(b.text || ""));
    if (texts.length > 0) this.gotMessage = true;
    for (const text of texts) {
      if (this.calls.length === 0) {
        this.ownText += text.length;
        this.fromSkill ||= text.startsWith("Base directory for this skill:");
      }
      const from = text.indexOf("<command-name>");
      const to = text.indexOf("</command-name>", from);
      if (from < 0 || to < from) continue;
      const command = text.slice(from + 14, to).trim();
      if (command === "/model") this.modelCommand = true;
      log.usedSkills.add(command.split("/").join(""));
    }
  }

  attachment(item, time, log) {
    this.lastOther = time || this.lastOther;
    const at = this.calls.length;
    if (item.type === "skill_listing" && typeof item.content === "string") {
      const names = Array.isArray(item.names) ? item.names : [];
      // An entry is "- name: description".
      const descriptions = `\n${item.content}`.split("\n- ").slice(1).map((entry) => Math.max(0, entry.length - Math.max(0, entry.indexOf(": ")) - 2));
      this.loads.push({ at, kind: "skills", descriptions });
      for (const name of names) log.listedSkills.set(name, Math.max(time, log.listedSkills.get(name) || 0));
    } else if (item.type === "mcp_instructions_delta") {
      (item.addedNames || []).forEach((name, i) => {
        const key = serverKey(name);
        log.serverNames.set(key, name);
        this.loads.push({ at, kind: "server", server: key, time, chars: String(item.addedBlocks?.[i] ?? "").length });
      });
    } else if (item.type === "deferred_tools_delta") {
      for (const name of [item.pendingMcpServers, item.failedMcpServers, item.needsAuthMcpServers].flat()) if (typeof name === "string") log.serverNames.set(serverKey(name), name);
      const perServer = new Map();
      (item.addedNames || []).forEach((name, i) => {
        if (!String(name).startsWith("mcp__")) return;
        const key = squash(String(name).slice(5, String(name).lastIndexOf("__")));
        perServer.set(key, (perServer.get(key) || 0) + String(item.addedLines?.[i] ?? name).length);
      });
      for (const [server, chars] of perServer) this.loads.push({ at, kind: "server", server, time, chars });
    } else if (item.type === "agent_listing_delta") {
      for (const name of item.addedTypes || []) this.offers.set(name, time);
      for (const name of item.removedTypes || []) this.offers.delete(name);
    } else if (item.type === "instructions" && Array.isArray(item.files)) {
      for (const f of item.files) {
        const { length } = String(f?.content ?? "");
        if (at === 0) this.ownText += length;
        if (f?.path) log.instructionFiles.set(f.path, length);
      }
    }
  }

  /** Prices every call and finds the ones that had to write again what the cache no longer held. */
  finish() {
    let prev = null;
    let hourCache = !this.sub;
    for (const call of this.calls) {
      Object.assign(call, price(call, call.model, this.sub));
      const read = call.rates?.[3] ?? 0;
      call.carryRate = read; // what one token already in the context costs on this call
      call.lost = 0;
      call.cause = "";
      call.hourCache = hourCache;
      if (prev && prev.epoch === call.epoch) {
        const shared = Math.min(prev.size, call.size);
        const lost = Math.max(0, shared - call.read);
        if (lost > 2000 && lost > 0.05 * prev.size) {
          call.lost = lost;
          call.carryRate = (lost * call.writeRate + (shared - lost) * read) / Math.max(1, shared);
          call.cause =
            prev.model !== call.model || prev.fast !== call.fast ? "model"
            : call.gap > (hourCache ? HOUR : FIVE_MINUTES) ? (call.afterMessage ? "idle" : "slowTool")
            : "unknown";
        }
      }
      if (call.w5 + call.w1 > 0) hourCache = call.w1 >= call.w5;
      prev = call;
    }
    // What one token loaded just before call i costs until the chat ends or is compacted.
    this.lifetime = new Array(this.calls.length + 1).fill(0);
    let later = 0;
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const call = this.calls[i];
      if (this.calls[i + 1] && this.calls[i + 1].epoch !== call.epoch) later = 0;
      this.lifetime[i] = ((call.own ? call.writeRate : 0) + later) / 1e6;
      later += call.own ? call.carryRate : 0;
    }
    return this;
  }
}

export function serverKey(name) {
  return squash([...String(name)].map((c) => ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "-" ? c : "_")).join(""));
}

/** Without repeated underscores: "Sales & Marketing" gives three in a row, which looks like the end of a server's name. */
const squash = (name) => name.split("_").filter((part) => part !== "").join("_");

/**
 * Reads one log and prices its calls. With `log`, also collects what the audit needs from it; without, it serves the
 * hook, which looks at one running chat only.
 */
export function readThread({ file, sub }, log = emptyLog()) {
  const main = new Thread(sub);
  let side = null; // older versions wrote subagent rows into the main file
  if (sub) {
    try {
      const meta = JSON.parse(fs.readFileSync(`${file.slice(0, -6)}.meta.json`, "utf8"));
      main.agentType = String(meta.agentType || "");
      main.takesDefaultModel = meta.modelNotNamed === true;
    } catch {}
  }
  const text = fs.readFileSync(file, "utf8");
  for (let start = 0; start < text.length; ) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    if (!INTERESTING.some((mark) => line.includes(mark))) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // a line still being written, or cut off by a crash
    }
    const time = Date.parse(row?.timestamp) || 0;
    if (time) {
      log.from = Math.min(log.from, time);
      log.to = Math.max(log.to, time);
    }
    const thread = row.isSidechain === true && !sub ? (side ||= new Thread(true)) : main;
    if (row.type === "assistant") thread.assistant(row, time, log);
    else if (row.type === "user") thread.user(row, time, log);
    else if (row.type === "attachment") thread.attachment(row.attachment || {}, time, log);
    else if (row.type === "system" && row.subtype === "compact_boundary") {
      thread.epoch += 1;
      if (row.compactMetadata?.precomputed) thread.inAdvance.add(thread.epoch);
      log.boundaries.add(row.uuid);
    }
  }
  for (const thread of [main, side]) {
    if (thread?.calls.length > 0) log.threads.push(thread);
  }
  return main.finish();
}

const emptyLog = () => ({
  threads: [], boundaries: new Set(), complete: true, from: Infinity, to: 0,
  usedSkills: new Set(), listedSkills: new Map(), usedTools: new Set(), serverNames: new Map(), instructionFiles: new Map(),
});

/**
 * Reads the last 30 days, newest sessions first. Past `deadline` (a time in ms) it stops, and `complete` is false: with
 * very large logs the most recent work is measured instead of nothing.
 */
export function readLogs({ root = path.join(CLAUDE_DIR, "projects"), deadline = Infinity } = {}) {
  const log = { ...emptyLog(), wantsOutputs: true };
  for (const files of sessions(root, Date.now() - HISTORY_MS)) {
    if (Date.now() > deadline) {
      log.complete = false;
      break;
    }
    let chat = null;
    for (const entry of files) {
      try {
        const thread = readThread(entry, log);
        if (!entry.sub) chat = thread;
        else if (chat) thread.offers = chat.offers; // what the agent's own chat could choose from
      } catch {} // one unreadable file does not spoil the rest
    }
  }
  // Forks and subagents copy earlier answers into their own log. Each answer counts once, and for a main chat if one
  // has it. That is settled here, after reading, so it does not depend on the order of reading; and because a session
  // is read as a whole, a deadline cannot leave a subagent with the answers of its own main chat.
  const seen = new Set();
  log.threads.sort((a, b) => Number(a.sub) - Number(b.sub));
  for (const thread of log.threads) {
    for (const call of thread.calls) {
      call.own = !seen.has(call.id);
      seen.add(call.id);
    }
    thread.finish();
  }
  return log;
}

export function ownCalls(log) {
  return log.threads.flatMap((thread) => thread.calls.filter((call) => call.own && call.rates).map((call) => ({ call, thread })));
}

/** Totals for a list of `{ call, thread }`. */
export function totalsOf(list) {
  const t = { n: 0, cost: 0, sub: 0, big: 0, context: 0, tokens: { input: 0, write: 0, read: 0, out: 0 }, costs: { input: 0, write: 0, read: 0, out: 0 }, rebuild: 0, subSonnet: 0, topEffort: 0, bigHaiku: 0, models: {}, sizes: [0, 0, 0, 0] };
  for (const { call, thread } of list) {
    t.n += 1;
    t.cost += call.cost;
    t.context += call.size;
    if (thread.sub) t.sub += call.cost;
    if (thread.sub && call.model.startsWith("sonnet")) t.subSonnet += call.cost;
    if (call.effort === "xhigh" || call.effort === "max") t.topEffort += call.cost;
    if (call.size > 200_000) t.big += call.cost;
    if (call.model === "haiku-5-5" && call.size > HAIKU_STEP) t.bigHaiku += call.cost;
    t.sizes[call.size <= 100_000 ? 0 : call.size <= 200_000 ? 1 : call.size <= 300_000 ? 2 : 3] += call.cost;
    t.models[call.model] = (t.models[call.model] || 0) + call.cost;
    t.tokens.input += call.input;
    t.tokens.write += call.w5 + call.w1;
    t.tokens.read += call.read;
    t.tokens.out += call.out;
    for (const key of Object.keys(t.costs)) t.costs[key] += call.costs[key];
    t.rebuild += (call.lost * (call.writeRate - call.rates[3])) / 1e6;
  }
  return t;
}

/** Cost of caches that had to be written again, by cause. */
export function rebuilds(log) {
  const causes = {};
  for (const { call, thread } of ownCalls(log)) {
    if (!call.lost) continue;
    const key = `${thread.sub ? "sub" : "main"}:${call.cause}`;
    const c = (causes[key] ||= { n: 0, tokens: 0, cost: 0 });
    c.n += 1;
    c.tokens += call.lost;
    c.cost += (call.lost * (call.writeRate - call.rates[3])) / 1e6;
  }
  return causes;
}

/** The first prompt of every chat and agent: written once, then re-read on each step. */
export function startupCost(log) {
  let cost = 0;
  const sizes = { main: [], sub: [] };
  for (const thread of log.threads) {
    const first = thread.calls[0];
    if (!first.own || !first.rates) continue;
    sizes[thread.sub ? "sub" : "main"].push(first.size);
    cost += first.cost - first.costs.out;
    for (const call of thread.calls.slice(1)) if (call.own) cost += (Math.min(first.size, call.size) * call.carryRate) / 1e6;
  }
  const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)] || 0;
  return { cost, mainMedian: median(sizes.main), subMedian: median(sizes.sub) };
}

/** Connectors whose text loaded in the last week of the logs and whose tools were never called. */
export function connectors(log, total) {
  const seen = new Map();
  for (const thread of log.threads) {
    for (const load of thread.loads) {
      if (load.kind !== "server") continue;
      const s = seen.get(load.server) || { chars: 0, chats: new Set(), cost: 0, last: 0 };
      s.chars += load.chars;
      s.chats.add(thread);
      s.cost += (load.chars / CHARS_PER_TOKEN) * thread.lifetime[load.at];
      s.last = Math.max(s.last, load.time);
      seen.set(load.server, s);
    }
  }
  return [...seen]
    .filter(([key, s]) => ![...log.usedTools].some((tool) => tool.startsWith(`mcp_${key}_`)) && s.last > log.to - RECENT_MS)
    .map(([key, s]) => ({
      key,
      // The readable name is not always in the logs; then only the prefix of its tools is known.
      name: log.serverNames.get(key) ?? key,
      // Blocking needs the exact name, and must not reach servers that are part of an app.
      blockable: Boolean(log.serverNames.get(key)?.startsWith("claude.ai ")),
      tokens: Math.round(s.chars / s.chats.size / CHARS_PER_TOKEN),
      share: total > 0 ? s.cost / total : 0,
    }))
    .sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}

export function unusedSkills(log) {
  return [...log.listedSkills].filter(([name, last]) => last > log.to - RECENT_MS && !log.usedSkills.has(name)).map(([name]) => name).sort();
}

/** Numbers only, small enough to keep: the "before" half of a later comparison. */
export function snapshot(list) {
  const t = totalsOf(list);
  const { n, cost, sub, big, context, rebuild, subSonnet, tokens, costs } = t;
  return { n, cost, sub, big, context, rebuild, subSonnet, tokens, costs };
}
