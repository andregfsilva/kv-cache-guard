// When is it worth compacting a chat? One model for both uses: replaying the logs to choose settings, and the
// PreCompact hook that decides in a running chat.
//
// A chat that is not compacted pays "rent": every request reads the whole context again. Compacting is "buying": it
// costs a summary and a rewrite of the smaller context, and ends the rent. Nobody knows how long a chat will go on,
// so this uses the ski-rental rule: buy once the rent paid equals the price of buying. That never costs more than
// about twice the best choice made with hindsight, and needs no tuning.

import fs from "node:fs";
import path from "node:path";
import { LARGE_WINDOW, price, ratesOf, readThread } from "./usage.mjs";

const SUMMARY_TOKENS = 6_000;
// Claude Code compacts about 33,000 tokens before the window is full: a 400K window compacts near 367K.
export const HEADROOM = 33_000;
const AUTO_TRIGGER = 367_000; // the default on models with a 1M window
export const DEFAULT_POLICY = { trigger: AUTO_TRIGGER };
const WINDOWS = [200_000, 225_000, 250_000, 275_000, 300_000, 325_000, 350_000];

// First request after a summary, rounded up. One that was written in advance keeps some 88,000 characters of the chat
// word for word: medians on one user's logs were 106,000 in 25 chats and 82,000 in 17 subagents. One written at the
// moment keeps far less. Of those the logs hold three large chats, and none went on; by the size of what was kept they
// would have restarted at 70,000 to 78,000. Mixed in as if it had been seen DEFAULT_WEIGHT times, so a few odd chats do
// not decide.
const DEFAULT_RESTART = { ahead: { main: 110_000, sub: 90_000 }, moment: { main: 75_000, sub: 65_000 } };
const DEFAULT_WEIGHT = 5;
const CAUTION = 10_000; // assume that Claude reads this much more again than it did so far
const LARGE_CHAT = 100_000; // a summary of less says nothing about large chats

export const WORTH_IT = 0.02; // settings are changed only for more than this share of all cost
const SAMPLES = 1_000;
const OLDER = 0.6; // what is chosen on this part of the chats must also save on the rest, which is newer

export const sum = (list) => list.reduce((a, b) => a + b, 0);
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

/**
 * Context size right after a compaction, for main chats and subagents, from the user's own compactions: `now`, with the
 * kind of summary this user gets, and `held`, with the hook, which lets none be written in advance. `ahead` tells whether
 * they are now; with the hook the logs stop showing that, so it is passed in from then on. Without any compaction in the
 * logs nobody can tell the kind, so both are the larger size and the difference is not counted as a gain.
 */
export function restartSizes(threads, ahead = false) {
  const defaults = ({ main, sub }) => ({ main: Array(DEFAULT_WEIGHT).fill(main), sub: Array(DEFAULT_WEIGHT).fill(sub) });
  const seen = { ahead: defaults(DEFAULT_RESTART.ahead), moment: defaults(DEFAULT_RESTART.moment) };
  let known = ahead;
  for (const { sub, calls, inAdvance } of threads) {
    calls.forEach((call, i) => {
      if (i === 0 || !call.own || call.epoch === calls[i - 1].epoch || calls[i - 1].size < LARGE_CHAT || call.size === 0) return;
      const kind = inAdvance.has(call.epoch) ? "ahead" : "moment";
      seen[kind][sub ? "sub" : "main"].push(call.size);
      known = true;
      ahead ||= kind === "ahead";
    });
  }
  const size = ({ main, sub }) => ({ main: median(main) + CAUTION, sub: median(sub) + CAUTION });
  return { ahead, now: size(ahead || !known ? seen.ahead : seen.moment), held: size(known ? seen.moment : seen.ahead) };
}

/** Tools and system prompt at the start of a chat; about half of them stay in the cache when it is compacted. */
const startOf = (firstSize) => Math.min(firstSize, 60_000);

/** Price of compacting a chat of `size` tokens now, in dollars. */
export function buyCost({ start, restart }, size, rates, writeRate) {
  return (size * rates[3] + SUMMARY_TOKENS * rates[4] + (restart - start / 2) * writeRate + (start / 2) * rates[3]) / 1e6;
}

/** Rent paid by one request that reads `size` tokens again: only what a compaction would have removed. */
export const rentOf = ({ restart }, size, rates) => (Math.max(0, size - restart) * rates[3]) / 1e6;

/** The rule itself, given the rent paid since the last compaction. */
export function shouldCompact(chat, rent, size, rates, writeRate) {
  return size >= AUTO_TRIGGER || rent >= buyCost(chat, size, rates, writeRate);
}

const grow = (size, growth) => Math.max(1000, size + growth);

/** Price of one more step in a chat: it reads the context again and writes a short answer. */
export const extraStep = (call) => (call.size * call.rates[3] + 250 * call.rates[4]) / 1e6;

/**
 * The chats of a log, ready to replay with other compaction policies. `change(thread)` can apply other settings to
 * them. By request: `less` is start-up text (in tokens) that would not have entered there, `once` the same for text
 * that does not come back after a compaction, and `steps` the number of extra steps. `model` replaces the model, and
 * `requests` the requests themselves, for another cache lifetime.
 */
export function chatsOf(log, restarts, change = () => ({})) {
  const chats = [];
  for (const thread of log.threads) {
    const { less = new Map(), once = new Map(), steps = new Map(), model, requests = thread.calls } = change(thread);
    const kept = requests.map((call, i) => ({ call: model ? { ...call, ...price(call, model, thread.sub) } : call, i })).filter(({ call }) => call.own && call.rates && call.size > 0);
    if (kept.length === 0) continue;
    const calls = kept.map(({ call }) => call);
    const gone = thread.calls.map((_, i) => (less.get(i) || 0) + (once.get(i) || 0));
    for (let i = 1; i < gone.length; i++) gone[i] += gone[i - 1]; // up to and including request i
    const first = grow(calls[0].size, -gone[kept[0].i]);
    const growth = calls.map((call, n) => {
      if (n === 0) return 0;
      const grown = call.size - calls[n - 1].size;
      if (call.epoch !== calls[n - 1].epoch || grown < -5000) return 3000; // it was compacted or rewound here
      return grown - (gone[kept[n].i] - gone[kept[n - 1].i]);
    });
    // The start-up text is sent again after a compaction.
    const again = sum([...less].filter(([at]) => thread.calls[at]?.epoch === thread.calls[0].epoch).map(([, tokens]) => tokens));
    chats.push({
      t: calls[0].t, calls, growth, first,
      start: startOf(first),
      restart: Math.max(20_000, (thread.sub ? restarts.sub : restarts.main) - again),
      fixed: ((calls[0].cost - calls[0].costs.out) * first) / calls[0].size + sum(calls.map((call) => call.costs.out)) + sum(kept.map(({ call, i }) => (steps.get(i) || 0) * extraStep(call))),
    });
  }
  return chats.sort((a, b) => a.t - b.t);
}

/** Cost of a request when the chat holds `size` tokens and is not compacted. */
function stepCost(call, size, growth) {
  const lost = Math.min(call.lost, size); // the cache had expired or changed
  return (lost * call.writeRate + (size - lost) * ratesOf(call.model, size, call.fast)[3] + Math.max(0, growth) * call.writeRate) / 1e6;
}

const compactedStepCost = (chat, call, size, growth) => buyCost(chat, size, ratesOf(call.model, size, call.fast), call.writeRate) + (Math.max(0, growth) * call.writeRate) / 1e6;

/** Cost of one chat when Claude Code compacts at `trigger`, or from there on as soon as the rule says so. */
export function replay(chat, { trigger, adaptive = false }, onCompact = () => {}) {
  let cost = chat.fixed;
  let size = chat.first;
  let rent = 0;
  for (let i = 1; i < chat.calls.length; i++) {
    const call = chat.calls[i];
    const rates = ratesOf(call.model, size, call.fast);
    if (adaptive ? size >= trigger && shouldCompact(chat, rent, size, rates, call.writeRate) : size + chat.growth[i] > trigger) {
      onCompact(i, size);
      cost += compactedStepCost(chat, call, size, chat.growth[i]);
      size = chat.restart;
      rent = 0;
    } else {
      cost += stepCost(call, size, chat.growth[i]);
      rent += rentOf(chat, size, rates);
    }
    size = grow(size, chat.growth[i]);
  }
  return cost;
}

/**
 * The lowest cost anybody could reach by choosing the moments to compact with full knowledge of the chat. Dynamic
 * programme: best[i] is the lowest cost up to and including a compaction at request i.
 */
export function bestPossible(chat) {
  const { calls, growth } = chat;
  const best = Array(calls.length).fill(Infinity);
  let end = Infinity;
  const extend = (from, cost, size) => {
    for (let i = from + 1; i < calls.length; i++) {
      best[i] = Math.min(best[i], cost + compactedStepCost(chat, calls[i], size, growth[i]));
      if (size >= AUTO_TRIGGER) return; // the same limit as in shouldCompact
      cost += stepCost(calls[i], size, growth[i]);
      size = grow(size, growth[i]);
    }
    end = Math.min(end, cost);
  };
  extend(0, chat.fixed, chat.first);
  for (let i = 1; i < calls.length; i++) if (best[i] < Infinity) extend(i, best[i], grow(chat.restart, growth[i]));
  return end;
}

/**
 * Does a result hold for other chats than these? Repeats `total` on random draws of `count` cases, with a fixed seed,
 * and returns the given percentile. `pick(list)` is the draw applied to a list of that length.
 */
export function draws(count, total, percentile) {
  let seed = 7;
  const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
  const totals = Array.from({ length: SAMPLES }, () => {
    const chosen = Array.from({ length: count }, () => Math.floor(random() * count));
    return total((list) => chosen.map((i) => list[i]));
  });
  return totals.sort((a, b) => a - b)[Math.floor(SAMPLES * percentile)];
}

/** 5th percentile of the total gain. */
export const lowEnd = (gains) => draws(gains.length, (pick) => sum(pick(gains)), 0.05);

/** Do gains, one for each chat, hold on the older 60% of the chats, on the newest 40%, and in 95% of random draws? */
export function holds(gains) {
  const older = Math.floor(gains.length * OLDER);
  return sum(gains.slice(0, older)) > 0 && sum(gains.slice(older)) > 0 && lowEnd(gains) > 0;
}

/**
 * The compaction window that suits these chats, and whether the adaptive rule improves on it. The size is chosen on the
 * older 60% of the chats and must also save on the newest 40%, and in 95% of random draws. The window must save by
 * itself, because it is all that is left when the hook does not run.
 */
export function chooseCompaction(log, total, restarts = restartSizes(log.threads)) {
  const [chats, held] = [chatsOf(log, restarts.now), chatsOf(log, restarts.held)];
  const now = chats.map((chat) => replay(chat, DEFAULT_POLICY));
  const early = (gains) => sum(gains.slice(0, Math.floor(chats.length * OLDER)));

  const options = WINDOWS.map((window) => {
    const trigger = window - HEADROOM;
    const fixed = chats.map((chat, i) => now[i] - replay(chat, { trigger }));
    const adaptive = held.map((chat, i) => now[i] - replay(chat, { trigger, adaptive: true }));
    return { window, fixed, adaptive };
  });
  const all = Object.fromEntries(options.map(({ window, fixed, adaptive }) => [window, { fixed: sum(fixed) / total, adaptive: sum(adaptive) / total }]));
  const none = { value: null, adaptive: false, restarts, gain: 0, fixedGain: 0, all };

  const safe = options.filter(({ fixed }) => holds(fixed));
  if (safe.length === 0) return none;
  const best = (rule) => safe.reduce((a, b) => (early(b[rule]) > early(a[rule]) ? b : a));
  const [plain, timed] = [best("fixed"), best("adaptive")];
  const adaptive = holds(timed.adaptive.map((gain, i) => gain - plain.fixed[i])); // against the best size without it
  const { window } = adaptive ? timed : plain;
  const gain = all[window][adaptive ? "adaptive" : "fixed"];
  return gain > WORTH_IT ? { value: window, adaptive, restarts, gain, fixedGain: all[window].fixed, all } : none;
}

/** Gain of perfect foresight, as a share of all cost: the most that any choice of moments could save. */
export function perfectGain(log, total, { now, held }) {
  const cost = (restarts, of) => sum(chatsOf(log, restarts).map(of));
  return (cost(now, (chat) => replay(chat, DEFAULT_POLICY)) - cost(held, bestPossible)) / total;
}

// Claude Code compacts an idle chat 54 minutes after its last request, just before the cache expires. This counts from
// the end of the answer, which can take minutes.
const IDLE_MS = 45 * 60_000;
// Claude Code first asks some 20,000 to 45,000 tokens before the limit, when it wants to write the summary in the
// background. When it asks much earlier than that, another limit is at work, such as `--autocompact`.
const EARLIEST = 50_000;

/**
 * Should Claude Code hold back the automatic compaction it is about to make? Below the limit always: a summary written in
 * advance leaves a much larger chat (`inAdvance`: unless the user asked for those). From there on, only when the rent is
 * clearly not paid yet. Everything unexpected means no: another limit, a model whose window may be small, a chat left
 * idle, an error. `answer` is the last answer this was based on.
 */
export function holdBack(input, { window, restarts, inAdvance = false }, { now = Date.now(), env = process.env } = {}) {
  const no = { hold: false, answer: null };
  if (input.trigger !== "auto" || !(window > 0) || !(restarts?.main > 0) || !(restarts?.sub > 0)) return no;
  if (env.CLAUDE_CODE_DISABLE_1M_CONTEXT || env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || env.ANTHROPIC_BASE_URL) return no;
  const file = input.agent_id ? agentLog(input.transcript_path, input.agent_id) : input.transcript_path;
  const thread = file && readThread({ file, sub: Boolean(input.agent_id) });
  const last = thread?.calls.at(-1);
  if (!last?.rates || !LARGE_WINDOW.has(last.model) || thread.modelCommand || thread.endedInError || Math.abs(now - last.tEnd) > IDLE_MS) return no;
  if (last.size < window - HEADROOM - EARLIEST || last.epoch !== thread.epoch) return no; // or compacted a moment ago
  const early = last.size < window - HEADROOM;
  if (early && inAdvance) return no;
  return { hold: early || !isPaid(thread.calls, input.agent_id ? restarts.sub : restarts.main), answer: last.id };
}

/** The rule for a running chat, from its answers so far. */
export function isPaid(calls, restart) {
  const last = calls.at(-1);
  const chat = { start: startOf(calls[0].size), restart };
  let rent = 0;
  for (let i = calls.length - 1; i > 0 && calls[i - 1].epoch === last.epoch; i--) {
    const { size } = calls[i - 1];
    rent += rentOf(chat, size, ratesOf(calls[i].model, size, calls[i].fast) ?? last.rates);
  }
  return shouldCompact(chat, rent, last.size, last.rates, last.writeRate);
}

/** A subagent's log lies in a folder named after the main chat's log. */
function agentLog(mainLog, agentId) {
  if (!mainLog?.endsWith(".jsonl")) return null;
  const root = path.join(mainLog.slice(0, -6), "subagents");
  const name = `agent-${agentId}.jsonl`;
  const direct = path.join(root, name);
  if (fs.existsSync(direct)) return direct;
  const found = fs.readdirSync(root, { recursive: true }).find((file) => path.basename(file) === name);
  return found ? path.join(root, found) : null;
}
