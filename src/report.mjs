// Turns the measurements of usage.mjs into text for the terminal. Totals only.

import { forSubagents } from "./advice.mjs";
import { perfectGain } from "./compaction.mjs";
import { ENOUGH } from "./outputs.mjs";
import { PRICES, MIN_RESPONSES, connectors, ownCalls, rebuilds, startupCost, totalsOf, unusedSkills } from "./usage.mjs";

const pct = (part, whole) => (whole > 0 ? `${((100 * part) / whole).toFixed(part / whole < 0.0995 ? 1 : 0)}%` : "-");
const count = (n) => Math.round(n).toLocaleString("en-US");
const usd = (n) => `$${n.toFixed(2)}`;
const k = (tokens) => `${Math.round(tokens / 1000)}k`;
const row = (name, value, note = "") => `  ${name.padEnd(46)}${String(value).padStart(9)}${note ? `   ${note}` : ""}`;
const LOW_SHARE = 0.5;
const ISSUES = "https://github.com/andregfsilva/kv-cache-guard/issues";
const YARDSTICK = `Dollars are API list prices of ${PRICES.checked}, used as a yardstick. With a subscription they are not your bill.`;

/** One plain action per cause. Only causes that the logs show; the rest is called unknown. */
const REBUILD_TEXT = {
  "main:idle": ["you came back after the cache expired", "start a new chat, or run /compact before a long break"],
  "main:slowTool": ["a tool ran longer than the cache lives", "let long jobs run in the background"],
  "main:model": ["the model or fast mode was switched mid-chat", "switch at the start of a chat"],
  "main:unknown": ["another change; the logs do not say which", ""],
  "sub:idle": ["a subagent got a message after its cache expired", "give follow-up work to a new subagent"],
  "sub:slowTool": ["a subagent's tool ran longer than its cache lives", "let long jobs run in the background"],
  "sub:model": ["a subagent switched model", ""],
  "sub:unknown": ["another change in a subagent; the logs do not say which", ""],
};

export function auditText(log, advice, changes, left = []) {
  const calls = ownCalls(log);
  const t = totalsOf(calls);
  if (t.n === 0) return "No Claude Code logs with prices found yet. Use Claude Code for a few days and run this again.";
  const days = Math.max(1, Math.round((Math.min(log.to, Date.now()) - log.from) / 86_400_000));
  const cached = t.tokens.read + t.tokens.write + t.tokens.input;
  const start = startupCost(log);
  const out = [];
  const title = (text) => out.push("", text);

  out.push(`kv-cache-guard audit: ${count(t.n)} Claude responses over ${days} days, ${usd(t.cost)} at list prices`);
  if (advice.unpriced > 0) out.push(`Left out: ${count(advice.unpriced)} responses of models without a price in the table.`);

  title("PROMPT CACHE");
  out.push(row("Input read from the cache (hit rate)", pct(t.tokens.read, cached)));
  out.push(row("Cost of cache writes", pct(t.costs.write, t.cost), "new text enters the chat; shorter tool output and fewer files read lower it"));
  out.push(row("Cost of cache reads", pct(t.costs.read, t.cost), "every step re-reads the whole chat; shorter chats lower it"));
  out.push(row("Cost of output", pct(t.costs.out, t.cost)));
  out.push(row("Cost of start-up text", pct(start.cost, t.cost), `median ${k(start.mainMedian)} tokens per chat, ${k(start.subMedian)} per subagent; trim skills, connectors and CLAUDE.md`));
  out.push(row("Cost of rebuilding lost cache", pct(t.rebuild, t.cost)));
  for (const [key, cause] of Object.entries(rebuilds(log)).sort((a, b) => b[1].cost - a[1].cost)) {
    const [what, action] = REBUILD_TEXT[key];
    out.push(row(`  ${count(cause.n)} times`, pct(cause.cost, t.cost), `${what}${action ? `: ${action}` : ""}`));
  }
  out.push(row("Compactions", count(log.boundaries.size)));
  for (const [name, life] of [["main chat", advice.lifetimes.main], ["subagents", advice.lifetimes.sub]]) {
    if (life.chats === 0) continue;
    const other = life.best !== life.now ? life.best : life.now === "1h" ? "5m" : "1h";
    const gain = life.gains[life.value ?? other];
    const note = life.value ? `${life.value} would have cost ${pct(gain, 1)} less` : gain > 0 ? `leave it: ${other} might save ${pct(gain, 1)}, but that is not certain enough` : `leave it: ${other} would have cost ${other === "5m" ? "up to " : ""}${pct(-gain, 1)} more`;
    out.push(row(`Cache lifetime, ${name}`, life.now, note));
  }

  title("WHERE THE COST IS");
  out.push(row("Main chats", pct(t.cost - t.sub, t.cost)), row("Subagents", pct(t.sub, t.cost)));
  for (const [model, cost] of Object.entries(t.models).sort((a, b) => b[1] - a[1]).slice(0, 6)) out.push(row(model, pct(cost, t.cost)));
  ["up to 100k tokens", "100k to 200k", "200k to 300k", "over 300k"].forEach((name, i) => out.push(row(`Context ${name}`, pct(t.sizes[i], t.cost))));
  if (t.bigHaiku > 0) out.push(row("Haiku 5.5 in prompts over 100k tokens", pct(t.bigHaiku, t.cost), "it costs 5 times as much there; keep its chats short"));
  if (t.topEffort > 0) {
    out.push(row("Effort xhigh or max", pct(t.topEffort, t.cost), "on SWE-bench Pro, Claude Opus 5.5 at xhigh scored about 1.4 points above high for 2.5 times the cost"));
  }

  title("START-UP TEXT");
  const skills = unusedSkills(log);
  if (skills.length > 0) out.push(row("Skills listed but never used in these logs", count(skills.length)), ...wrap(shorten(skills, skills.length)));
  const unused = connectors(log, t.cost);
  if (unused.length > 0) {
    out.push(row("Connectors and tool servers never used in them", count(unused.length), `${pct(unused.reduce((sum, c) => sum + c.share, 0), 1)} of all cost`));
    const named = unused.filter((c) => c.name.split("-").length !== 5); // the others are known by an id only
    out.push(...wrap(shorten(named.map((c) => `${c.name} (${count(c.tokens)} tokens)`), unused.length)));
  }
  const files = [...log.instructionFiles.values()];
  if (files.length > 0) out.push(row("CLAUDE.md files loaded", count(files.length), `largest about ${count(Math.max(...files) / 2.3)} tokens`));

  title("WHAT THIS PLUGIN DOES ABOUT IT (estimated on these logs)");
  const line = (name, value, gain) => out.push(row(name, value, gain));
  if (advice.tooManyUnpriced) out.push("  Compaction sizes are left as they are: over 10% of the responses came from models without a known price.");
  else if (!advice.enough) out.push(`  Too early to choose a compaction size: that needs about ${count(MIN_RESPONSES)} responses.`);
  else {
    const { value, adaptive, gain, fixedGain, restarts } = advice.window;
    if (!value) line("autoCompactWindow", "auto", "no size saves over 2% on your logs with enough certainty");
    else {
      line("autoCompactWindow", value, `about ${pct(fixedGain, 1)} less, if a summary restarts a chat at ${k(restarts.now.main)} tokens`);
      if (adaptive) line("  with summaries held back until they pay", "", `about ${pct(gain, 1)} less${restarts.ahead ? `, as one that is not written in advance restarts it at ${k(restarts.held.main)}` : ""}`);
      line("  perfect timing, known only afterwards", "", `${pct(perfectGain(log, t.cost, restarts), 1)} less`);
    }
  }
  const { gains, light, lifetimes, output } = advice;
  const less = (share) => `about ${pct(share, 1)} less`;
  if (lifetimes.main.value) line("promptCacheTtl", lifetimes.main.value, less(lifetimes.main.gains[lifetimes.main.value]));
  if (forSubagents(lifetimes.sub.value)) line("subagentPromptCacheTtl", "1h", less(lifetimes.sub.gains["1h"]));
  if (gains) line("Skill descriptions cut to 150 characters", "", less(gains.skills));
  if (output.value) line(`Command output over ${count(output.value)} characters to a file`, "", `${gains ? `${less(gains.output)}; ` : ""}Claude went back to ${count(output.wentBack)} of ${count(output.cut)} outputs cut so far`);
  else if (advice.enough) line("Command output to a file sooner", "", output.cut < ENOUGH ? `too early: that needs ${ENOUGH} outputs over 30,000 characters` : "would not save with enough certainty on your logs");
  if (light.known) {
    line("Light agent", `${pct(light.share, 1)} picked`, `Claude chose it for ${count(light.picked)} of the ${count(light.possible)} agents whose work it could do${gains ? `: ${less(gains.light)}` : ""}`);
    if (light.share < LOW_SHARE) out.push(`    That is low, so its description needs work. Please report it: ${ISSUES}`);
  } else if (gains) line("Light agent", "", `${less(gains.light)} if Claude picks it every time it fits, as for ${count(light.fitting)} of your ${count(light.agents)} general-purpose agents`);
  if (gains) {
    line("All of these together", "", `${less(gains.together)}${light.known ? "" : " if Claude does that"} (${pct(gains.low, 1)} or more in 95% of random draws of your chats)`);
    if (!light.known) line("  if it never picks the light agent", "", less(gains.withoutLight));
    line("  with Sonnet agents and blocked connectors", "", `${less(gains.withOptional)}; only if you ask, as they change what you get`);
    out.push("  The parts overlap, so the lines do not add up.");
  } else out.push("  Too few chats from before the plugin are left in these logs to estimate the rest. Use compare to see the effect.");
  out.push(changes.length > 0 ? `  Set by this plugin now: ${changes.join("; ")}` : "  This plugin has set nothing at the moment.");
  if (left.length > 0) out.push("  Left alone:", ...left.map((text) => `  - ${text}`));
  out.push("", YARDSTICK);
  return out.join("\n");
}

/** The slash command must stay below the lowest limit for command output, or Claude would get a preview of it. */
function shorten(names, total) {
  const shown = names.slice(0, 20);
  return total > shown.length ? [...shown, `and ${total - shown.length} more`] : shown;
}

function wrap(names) {
  const lines = [];
  let line = "    ";
  for (const [i, name] of names.entries()) {
    const piece = `${name}${i < names.length - 1 ? ", " : ""}`;
    if (line.length + piece.length > 110) {
      lines.push(line.trimEnd());
      line = "    ";
    }
    line += piece;
  }
  return [...lines, line.trimEnd()];
}

/** `before` is the kept snapshot when there is one, because Claude Code deletes old logs. */
export function compareText(before, after) {
  const col = (value) => String(value).padStart(14);
  const line = (name, f) => `${name.padEnd(44)}${[before, after].map((t) => col(t.n > 0 ? f(t) : "-")).join("")}`;
  const cached = (t) => t.tokens.read + t.tokens.write + t.tokens.input;
  const out = [
    `${"".padEnd(44)}${col("BEFORE")}${col("AFTER")}`,
    line("Claude responses", (t) => count(t.n)),
    line("Cost per 100 responses, list prices", (t) => usd((100 * t.cost) / t.n)),
    line("Average context, tokens", (t) => count(t.context / t.n)),
    line("Cost in contexts over 200k tokens", (t) => pct(t.big, t.cost)),
    line("Input read from the cache", (t) => pct(t.tokens.read, cached(t))),
    line("Cost of rebuilding lost cache", (t) => pct(t.rebuild, t.cost)),
    line("Subagent cost that ran on Sonnet", (t) => pct(t.subSonnet, t.sub)),
    "",
  ];
  if (after.n < MIN_RESPONSES) out.push(`Too early to judge: ${count(after.n)} responses since the change. Wait for about ${count(MIN_RESPONSES)}.`);
  else {
    const less = 1 - after.cost / after.n / (before.cost / before.n);
    out.push(before.n > 0 ? `A response now costs ${pct(Math.abs(less), 1)} ${less >= 0 ? "less" : "more"} than before. Different work also changes this number.` : "There is nothing from before the change to compare with.");
  }
  out.push(YARDSTICK);
  return out.join("\n");
}
