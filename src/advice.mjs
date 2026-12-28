// What each setting would do for this user, from their own logs. Gains are shares of all cost.

import { DEFAULT_POLICY, HEADROOM, chatsOf, chooseCompaction, lowEnd, replay, restartSizes, sum } from "./compaction.mjs";
import { chooseLifetime, withLifetime } from "./lifetime.mjs";
import { chooseLimit, limitEffect, longOutputs } from "./outputs.mjs";
import { CHARS_PER_TOKEN, MIN_RESPONSES, connectors, ownCalls, price, totalsOf } from "./usage.mjs";

export const SKILL_CHARS = 150;
// Measured: cutting skill descriptions by 21,440 characters made the first request 7,248 tokens smaller.
const SKILL_CHARS_PER_TOKEN = 3;
// With a larger share of answers from models without a known price, compaction sizes are not judged.
const MAX_UNPRICED = 0.1;

export const LIGHT_AGENT = "kv-cache-guard:light";
/** The tools of claude/agents/light.md. */
export const LIGHT_TOOLS = ["Bash", "PowerShell", "Read", "Edit", "Write", "Grep", "Glob", "NotebookEdit", "WebFetch", "WebSearch"];
// An agent that used one of these as well could have done the same work without it.
const DISPENSABLE = ["ToolSearch", "TodoWrite", "SubagentHandback"];
// First request of the light agent without its task and CLAUDE.md, measured in Claude Code 2.1.358 and rounded up.
const LIGHT_START = 6_500;
// How often Claude picks the light agent is unknown until it had this many chances. Until then: every time it fits.
const MIN_CHANCES = 20;

/**
 * `output` tells what limit for command output this plugin set earlier: see chooseLimit. `ahead`: before the hook, this
 * user got summaries that were written in advance.
 */
export function recommend(log, { output: earlier, ahead } = {}) {
  const calls = ownCalls(log);
  const total = totalsOf(calls).cost;
  const share = (cost) => (total > 0 ? cost / total : 0);
  const unpriced = sum(log.threads.map((thread) => thread.calls.filter((call) => call.own && !call.rates).length));
  const tooManyUnpriced = unpriced > MAX_UNPRICED * (calls.length + unpriced);
  const enough = calls.length >= MIN_RESPONSES && total > 0 && !tooManyUnpriced;
  const restarts = restartSizes(log.threads, ahead);
  const window = enough ? chooseCompaction(log, total, restarts) : { value: null, adaptive: false, gain: 0, fixedGain: 0, all: {} };
  const [main, sub] = [false, true].map((isSub) => ({ ...chooseLifetime(log, total, isSub), ...(enough ? {} : { value: null }) }));
  const lifetimes = { main, sub };
  // Part of the logs cannot prove that something was never used.
  const unused = log.complete ? connectors(log, total) : [];

  const outputs = longOutputs(log);
  const cut = outputs.filter((o) => o.cut);
  const output = { ...(enough ? chooseLimit(outputs, earlier) : { value: earlier?.limit ?? null }), cut: cut.length, wentBack: cut.filter((o) => o.steps > 0).length };

  const agents = log.threads.filter((thread) => thread.sub && thread.calls[0].own);
  const light = { ...chances(agents.filter(hadPlugin)), agents: agents.filter(isGeneral).length, fitting: agents.filter(couldBeLight).length };
  return {
    unpriced,
    tooManyUnpriced,
    enough,
    window,
    lifetimes,
    output,
    light,
    sonnetAgents: { value: SONNET.split("-")[0], gain: share(sonnetSaving(log)) },
    connectors: unused,
    skills: { value: SKILL_CHARS },
    gains: gainsOf(log, { window, restarts, lifetimes, limit: output.value, outputs, lightShare: light.share, blocked: new Set(unused.filter((c) => c.blockable).map((c) => c.key)) }),
  };
}

/**
 * What the choices save, alone and together. Judged on chats that did not have the plugin yet, because later ones
 * already contain the saving; null when too few of those are left.
 */
function gainsOf(log, { window, restarts, lifetimes, limit, outputs, lightShare, blocked }) {
  const before = { threads: log.threads.filter((thread) => !hadPlugin(thread)) };
  const calls = ownCalls(before);
  if (before.threads.length < log.threads.length && calls.length < MIN_RESPONSES) return null;
  const total = totalsOf(calls).cost;
  const share = (cost) => (total > 0 ? cost / total : 0);
  const light = (thread) => (couldBeLight(thread) ? lightShare : 0);
  const files = limitEffect(outputs.filter((o) => !hadPlugin(o.thread)), limit, outputs.filter((o) => o.cut));

  const lifetime = (thread) => (thread.sub ? forSubagents(lifetimes.sub.value) : lifetimes.main.value);

  // The parts overlap, so what they save together comes from one replay with all of them, not from a sum.
  const policy = window.value ? { trigger: window.value - HEADROOM, adaptive: window.adaptive } : DEFAULT_POLICY;
  const costs = (rule, change) => chatsOf(before, rule.adaptive ? restarts.held : restarts.now, change).map((chat) => replay(chat, rule));
  const now = costs(DEFAULT_POLICY);
  const saved = (choose, model = () => undefined) =>
    costs(policy, (thread) => ({ less: lessText(thread, choose(thread)), ...files.chats.get(thread), model: model(thread), requests: lifetime(thread) ? withLifetime(thread, lifetime(thread) === "1h") : undefined })).map((cost, i) => now[i] - cost);
  const together = saved((thread) => ({ skills: true, light: light(thread) }));
  return {
    skills: share(startupSaving(before, () => ({ skills: true }))),
    light: share(startupSaving(before, (thread) => ({ light: light(thread) }))),
    output: share(files.gain),
    together: share(sum(together)),
    low: share(lowEnd(together)),
    withoutLight: share(sum(saved(() => ({ skills: true })))),
    withOptional: share(sum(saved((thread) => ({ skills: true, light: light(thread), blocked }), (thread) => (runsOnDefaultModel(thread) ? SONNET : undefined)))),
  };
}

/** Subagents have five minutes unless somebody chose otherwise, so an hour is the only lifetime to set for them. */
export const forSubagents = (value) => (value === "1h" ? value : undefined);

/** General-purpose agents that Claude itself chose. */
const isGeneral = (thread) => thread.agentType === "general-purpose" && !thread.fromSkill;

function couldBeLight(thread) {
  return isGeneral(thread) && [...thread.used].every((tool) => LIGHT_TOOLS.includes(tool) || DISPENSABLE.includes(tool));
}

/** Did this chat, or the chat that started this agent, already offer the light agent? */
const hadPlugin = (thread) => thread.offers.get(LIGHT_AGENT) <= thread.calls[0].t;

/** Of the agents whose work the light agent could do, how many were one? */
function chances(agents) {
  const picked = agents.filter((thread) => thread.agentType === LIGHT_AGENT && !thread.fromSkill).length;
  const possible = picked + agents.filter(couldBeLight).length;
  const known = possible >= MIN_CHANCES;
  return { picked, possible, known, share: known ? picked / possible : 1 };
}

/**
 * Start-up tokens that the given choices keep out of a chat, by the request at which they entered. `light` is the
 * chance, from 0 to 1, that this agent would have been a light one.
 */
function lessText(thread, { skills = false, light = 0, blocked = new Set() }) {
  const less = new Map();
  const drop = (at, tokens) => less.set(at, (less.get(at) || 0) + tokens);
  // The light agent has no list of skills, connector tools or other tools at all. Its task and CLAUDE.md stay.
  if (light > 0) drop(0, light * Math.max(0, thread.calls[0].size - LIGHT_START - thread.ownText / CHARS_PER_TOKEN));
  for (const load of thread.loads) {
    const rest = load.at === 0 ? 1 - light : 1;
    if (skills && load.kind === "skills") drop(load.at, (rest * sum(load.descriptions.map((length) => Math.max(0, length - SKILL_CHARS)))) / SKILL_CHARS_PER_TOKEN);
    if (load.kind === "server" && blocked.has(load.server)) drop(load.at, (rest * load.chars) / CHARS_PER_TOKEN);
  }
  return less;
}

/** Cost of that text from the moment it loads until the chat ends or is compacted. */
function startupSaving(log, choose) {
  let cost = 0;
  for (const thread of log.threads) for (const [at, tokens] of lessText(thread, choose(thread))) cost += tokens * thread.lifetime[at];
  return cost;
}

const SONNET = "sonnet-5-6";

/** Subagents that CLAUDE_CODE_SUBAGENT_MODEL reaches, on a dearer model than Sonnet. */
function runsOnDefaultModel(thread) {
  return thread.sub && thread.takesDefaultModel && thread.agentType !== "Explore" && thread.agentType !== "Plan" && !thread.calls.some((call) => call.model.startsWith("sonnet") || call.model.startsWith("haiku"));
}

/** What the same tokens would have cost on Sonnet. */
function sonnetSaving(log) {
  let saving = 0;
  for (const thread of log.threads) {
    if (!runsOnDefaultModel(thread)) continue;
    for (const call of thread.calls) if (call.own && call.rates) saving += call.cost - price(call, SONNET, true).cost;
  }
  return saving;
}
