import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { Chat, World } from "./helpers.mjs";
import { compareText } from "../src/report.mjs";
import { recommend } from "../src/advice.mjs";
import { DEFAULT_POLICY, HEADROOM, chatsOf, replay } from "../src/compaction.mjs";
import { modelName, ownCalls, ratesOf, readLogs, rebuilds, startupCost, totalsOf, unusedSkills } from "../src/usage.mjs";

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9 + Math.abs(expected) * 1e-6, `${message ?? ""} ${actual} is not ${expected}`);
const read = (w) => readLogs({ root: path.join(w.claude, "projects") });

test("model names are recognised in every form, and unknown models have no price", () => {
  for (const id of ["claude-opus-5-6", "claude-opus-5-6[1m]", "claude-opus-5-6-20261101", "us.anthropic.claude-opus-5-6-20261101-v1:0", "claude-opus-5-6@20261101"]) assert.equal(modelName(id), "opus-5-6", id);
  assert.equal(modelName("claude-opus-5-20260301"), "opus-5");
  assert.equal(modelName("gpt-9"), "gpt-9");
  assert.equal(ratesOf("gpt-9", 0, false), null);
  assert.equal(ratesOf("checked", 0, false), null, "the table's own fields are not models");
  assert.equal(ratesOf("haiku-5-5", 100_001, false)[0], 0.5);
  assert.equal(ratesOf("opus-5-6", 0, true)[4], 40);
});

test("each answer counts once: repeated rows, copied history and subagents", (t) => {
  const w = new World(t);
  const main = new Chat({ id: "main" });
  main.answer({ size: 10_000, out: 5 });
  const last = main.answer({ size: 12_000, out: 7 });
  main.rows.push({ ...last, message: { ...last.message, usage: { ...last.message.usage, output_tokens: 300 } } }); // later row of the same answer
  w.log("a.jsonl", main.rows);
  w.log("fork.jsonl", main.rows);
  const agent = new Chat({ id: "agent", sub: true, model: "claude-sonnet-5-6" });
  agent.answer({ size: 1_000, out: 0 });
  w.log(path.join("a", "subagents", "agent-1.jsonl"), [...agent.rows, main.rows[0]]);
  w.write(path.join(w.claude, "projects", "-work", "broken.jsonl"), '{"type":"assistant"\nnot json "type":"assistant"\n');

  const totals = totalsOf(ownCalls(read(w)));
  assert.equal(totals.n, 3);
  assert.deepEqual(totals.tokens, { input: 0, write: 13_000, read: 10_000, out: 305 });
  near(totals.sub, (1_000 * 2.5) / 1e6);
  near(totals.cost, (12_000 * 8 + 10_000 * 0.2 + 305 * 20 + 1_000 * 2.5) / 1e6);
});

test("rebuilds of the cache are counted by the cause the logs show", (t) => {
  const w = new World(t);
  const HOUR = 3_600_000;
  const chat = new Chat({ id: "m" });
  chat.answer({ size: 100_000 });
  chat.user("back", 2 * HOUR);
  chat.answer({ size: 101_000, cached: 0 }); // idle
  chat.toolResult(70 * 60_000);
  chat.answer({ size: 102_000, cached: 0 }); // a tool that ran for over an hour
  chat.user("quick");
  chat.answer({ size: 103_000, cached: 0, model: "claude-opus-5-5" }); // model switch
  chat.user("quick");
  chat.answer({ size: 104_000, cached: 20_000, model: "claude-opus-5-5" }); // unknown
  chat.compact();
  chat.answer({ size: 30_000, cached: 0, model: "claude-opus-5-5" }); // a compaction is not a rebuild
  w.log("m.jsonl", chat.rows);
  const agent = new Chat({ id: "s", sub: true });
  agent.answer({ size: 50_000 });
  agent.user("more", 10 * 60_000);
  agent.answer({ size: 51_000, cached: 0 });
  w.log(path.join("m", "subagents", "agent-s.jsonl"), agent.rows);

  const found = rebuilds(read(w));
  assert.deepEqual(Object.fromEntries(Object.entries(found).map(([key, c]) => [key, [c.n, c.tokens]])), {
    "main:idle": [1, 100_000], "main:slowTool": [1, 101_000], "main:model": [1, 102_000], "main:unknown": [1, 83_000], "sub:idle": [1, 50_000],
  });
  near(found["main:idle"].cost, (100_000 * (8 - 0.2)) / 1e6);
});

test("the start-up prompt is charged for its write and for every later read", (t) => {
  const w = new World(t);
  const chat = new Chat({ id: "m" });
  chat.answer({ size: 30_000 });
  chat.answer({ size: 40_000 });
  chat.answer({ size: 50_000 });
  w.log("m.jsonl", chat.rows);
  near(startupCost(read(w)).cost, (30_000 * 8 + 2 * 30_000 * 0.2) / 1e6);
});

test("too little history: no opinion about sizes", (t) => {
  const w = new World(t);
  w.history({ chats: 5 });
  const advice = recommend(read(w));
  assert.deepEqual([advice.enough, advice.window.value], [false, null]);
  assert.equal(advice.gains.together, 0);
});

test("very large logs: past the time limit the newest sessions are used, whole sessions only", (t) => {
  const w = new World(t);
  const answers = 218; // of the main chat, up to the default limit
  for (let c = 0; c < 40; c++) {
    const chat = new Chat({ id: `s${c}` });
    for (let i = 0; i < answers; i++) chat.answer({ size: 40_000 + i * 1_500 });
    chat.attach({ type: "mcp_instructions_delta", addedNames: ["claude.ai Slack"], addedBlocks: ["text"] });
    const agent = new Chat({ id: `a${c}`, sub: true });
    agent.answer({ size: 1_000 });
    const main = w.log(`s${c}.jsonl`, chat.rows);
    const sub = w.log(path.join(`s${c}`, "subagents", "agent-1.jsonl"), [...chat.rows.slice(0, 5), ...agent.rows]);
    const at = new Date(Date.now() - c * 60_000); // s0 is the newest
    for (const file of [main, sub]) fs.utimesSync(file, at, at);
  }
  const root = path.join(w.claude, "projects");
  const full = readLogs({ root });
  assert.deepEqual([full.complete, ownCalls(full).length], [true, 40 * (answers + 1)]);

  // A clock that passes the limit after 30 sessions. The first look at it decides how old a log may be.
  const { now } = Date;
  let looks = 0;
  t.after(() => (Date.now = now));
  Date.now = () => (looks++ <= 30 ? 0 : 10);
  const partial = readLogs({ root, deadline: 5 });
  Date.now = now;
  assert.equal(partial.complete, false);
  const calls = ownCalls(partial);
  assert.equal(calls.length, 30 * (answers + 1));
  assert.ok(calls.every(({ call }) => Number(call.id.slice(1).split("-")[0]) < 30), "the newest ones");
  assert.equal(calls.filter(({ thread }) => thread.sub).length, 30, "copied answers still count for the main chat");
  const advice = recommend(partial);
  assert.ok(advice.enough && advice.window.value > 0, "enough was read to choose a size");
  assert.deepEqual([advice.connectors.length, recommend(full).connectors.length], [0, 1], "part of the logs cannot prove that a connector is unused");
});

test("sizes are left alone when over 10% of the answers have no known price", (t) => {
  const mix = (unknown) => {
    const w = new World(t);
    w.write(w.settings, {});
    w.history(); // about 5,000 answers
    const chat = new Chat({ id: "new", model: "claude-novel-9" });
    for (let i = 1; i <= unknown; i++) chat.answer({ size: 40_000 + i });
    w.log("new.jsonl", chat.rows);
    return w;
  };
  const few = mix(300);
  assert.equal(recommend(read(few)).tooManyUnpriced, false);
  assert.match(few.cli(["audit"]), /Left out: 300 responses[\s\S]*autoCompactWindow +\d{6}/);
  const many = mix(800);
  assert.equal(recommend(read(many)).window.value, null);
  assert.match(many.cli(["audit"]), /left as they are: over 10% of the responses/);
  many.cli(["apply"]);
  assert.deepEqual(many.get(), { skillListingMaxDescChars: 150 });

  // A size chosen earlier is kept, not taken back.
  few.cli(["apply"]);
  const { autoCompactWindow } = few.get();
  const log = (w) => path.join(w.claude, "projects", "-work", "new.jsonl");
  fs.copyFileSync(log(many), log(few));
  few.cli(["apply"]);
  assert.ok(autoCompactWindow > 0);
  assert.equal(few.get().autoCompactWindow, autoCompactWindow);
});

test("connectors and skills: only unused ones, with the exact name needed for blocking", (t) => {
  const w = new World(t);
  const chat = new Chat({ id: "m" });
  chat.attach({ type: "skill_listing", content: `- used: ${"d".repeat(400)}\n- idle: short`, names: ["used", "idle"] });
  chat.attach({ type: "mcp_instructions_delta", addedNames: ["claude.ai Slack", "claude.ai Used One", "terminal"], addedBlocks: ["s".repeat(2300), "u".repeat(2300), "t".repeat(230)] });
  chat.attach({ type: "deferred_tools_delta", addedNames: ["Edit", "mcp__claude_ai_No_Name__find", "mcp__claude_ai_monday_com__find"], addedLines: ["Edit", "n".repeat(230), "m".repeat(230)], needsAuthMcpServers: ["claude.ai monday.com"] });
  chat.answer({ size: 30_000, tools: [{ name: "Skill", input: { skill: "used" } }, { name: "mcp__claude_ai_Used_One__send", input: {} }] });
  chat.answer({ size: 31_000 });
  w.log("m.jsonl", chat.rows);
  const log = read(w);
  assert.deepEqual(unusedSkills(log), ["idle"]);
  const advice = recommend(log);
  assert.deepEqual(
    Object.fromEntries(advice.connectors.map((c) => [c.name, [c.blockable, c.tokens]])),
    { "claude.ai Slack": [true, 1000], "claude.ai monday.com": [true, 100], claude_ai_No_Name: [false, 100], terminal: [false, 100] }
  );
  const total = totalsOf(ownCalls(log)).cost;
  near(advice.gains.skills * total, ((400 - 150) / 3) * ((8 + 0.2) / 1e6), "only the part of a description over 150 characters");
});

test("Sonnet for subagents is estimated for agents that take the default model only", (t) => {
  const w = new World(t);
  const agent = (name, meta) => {
    const chat = new Chat({ id: name, sub: true });
    chat.answer({ size: 100_000, out: 1_000 });
    w.agent(name, chat.rows, meta);
  };
  agent("a", { agentType: "custom", modelNotNamed: true });
  agent("b", { agentType: "Explore", modelNotNamed: true });
  agent("c", { agentType: "custom", modelNotNamed: false });
  const now = (100_000 * 5 + 1_000 * 20) / 1e6;
  const advice = recommend(read(w));
  near(advice.sonnetAgents.gain, (now - (100_000 * 2.5 + 1_000 * 10) / 1e6) / (3 * now));
  near(advice.gains.withOptional, advice.sonnetAgents.gain, "the replay agrees when this is the only part");
  near(advice.gains.together, 0);
});

test("light agent: counts general-purpose agents that used nothing else, and keeps their task and CLAUDE.md", (t) => {
  const w = new World(t);
  const agent = (name, tools, type = "general-purpose") => {
    const chat = new Chat({ id: name, sub: true });
    chat.attach({ type: "instructions", files: [{ path: "/x/CLAUDE.md", content: "c".repeat(2_300) }] });
    chat.user("t".repeat(4_600));
    chat.attach({ type: "skill_listing", content: `- a: ${"d".repeat(3_150)}`, names: ["a"] });
    chat.answer({ size: 40_000, out: 0, tools: tools.map((tool) => ({ name: tool, input: {} })) });
    chat.answer({ size: 41_000, out: 0 });
    w.agent(name, chat.rows, { agentType: type });
  };
  agent("a", ["Bash", "PowerShell", "Read", "ToolSearch"]);
  agent("b", ["Bash", "Skill"]);
  agent("c", ["mcp__claude_ai_Slack__send"]);
  agent("d", ["Bash"], "Explore");
  agent("e", ["Bash"], "kv-cache-guard:light");
  const advice = recommend(read(w));
  assert.deepEqual([advice.light.agents, advice.light.fitting, advice.light.known], [3, 1, false]);
  const total = (5 * (41_000 * 5 + 40_000 * 0.2)) / 1e6;
  const light = ((40_000 - 6_500 - 3_000) * (5 + 0.2)) / 1e6; // its own 3,000 tokens stay
  const skills = (1_000 * (5 + 0.2)) / 1e6; // 3,150 characters cut to 150
  near(advice.gains.light, light / total);
  near(advice.gains.skills, (5 * skills) / total);
  near(advice.gains.together, (light + 4 * skills) / total, "the light agent has no skill list left to cut");
  near(advice.gains.withoutLight, advice.gains.skills);
});

/** A chat from before the plugin and one that offers the light agent halfway. Two agents started without that offer. */
function beforeAndAfter(t, { answers = 2_000 } = {}) {
  const w = new World(t);
  const offered = Date.now() - 86_400_000;
  const agent = (session, name, { type = "general-purpose", tool = "Bash", at = offered + 60_000, task = "Find this", later } = {}) => {
    const chat = new Chat({ id: name, sub: true, at });
    chat.user(task, 0);
    chat.attach({ type: "skill_listing", content: `- a: ${"d".repeat(3_150)}`, names: ["a"] });
    chat.answer({ size: 40_000, out: 0, tools: [{ name: tool, input: {} }] });
    if (later) chat.user(later);
    w.agent(name, chat.rows, { agentType: type }, session);
  };
  const old = new Chat({ id: "old", at: offered - 10 * 86_400_000 });
  for (let i = 1; i < answers; i++) old.answer({ size: 10_000, out: 0 });
  w.log("old.jsonl", old.rows);
  agent("old", "o", { at: offered - 9 * 86_400_000 });
  const chat = new Chat({ id: "new", at: offered });
  chat.answer({ size: 10_000, out: 0 });
  chat.attach({ type: "agent_listing_delta", addedTypes: ["general-purpose", "kv-cache-guard:light"], removedTypes: [] });
  chat.answer({ size: 10_000, out: 0 });
  w.log("new.jsonl", chat.rows);
  agent("new", "early", { at: offered - 1_000 }); // started before the plugin was there
  agent("new", "slack", { tool: "mcp__claude_ai_Slack__send" }); // the light agent could not have done this
  return { w, agent };
}

test("light agent: every time it fits until it had 20 chances, and from then on as often as Claude really picked it", (t) => {
  const { w, agent } = beforeAndAfter(t);
  for (let i = 0; i < 19; i++) agent("new", `n${i}`, i < 5 ? { type: "kv-cache-guard:light" } : {});
  // A skill names its agent, as our own `recall` does, so Claude did not choose there.
  const task = "Base directory for this skill: /somewhere\n\nFind this";
  for (let i = 0; i < 10; i++) agent("new", `skill${i}`, { type: i < 7 ? "kv-cache-guard:light" : "general-purpose", task });
  agent("old", "skill", { at: Date.now() - 9 * 86_400_000, task });
  agent("new", "user", { tool: "Skill", later: task }); // this one was Claude's choice, and used a skill itself
  const guess = recommend(read(w));
  assert.deepEqual(guess.light, { picked: 5, possible: 19, known: false, share: 1, agents: 18, fitting: 16 });
  assert.match(w.cli(["audit"]), /Light agent .* less if Claude picks it every time it fits, as for 16 of your 18 general-purpose agents\n.*All of these together .* if Claude does that .*\n.*if it never picks the light agent/);

  agent("new", "n19");
  const known = recommend(read(w));
  assert.deepEqual([known.light.picked, known.light.possible, known.light.known, known.light.share], [5, 20, true, 0.25]);
  near(known.gains.light, 0.25 * guess.gains.light);
  const text = w.cli(["audit"]);
  assert.match(text, /Light agent +25% picked +Claude chose it for 5 of the 20 agents whose work it could do: about/);
  assert.match(text, /That is low, so its description needs work/);
  assert.doesNotMatch(text, /every time it fits|never picks/);

  // A share between nothing and everything also gives a figure in between, and the skill list is cut in the rest.
  const { skills, light, together, withoutLight } = known.gains;
  near(withoutLight, skills);
  near(together, skills + light - 0.25 * (2 / 3) * skills, "two of the three skill lists are in agents that could have been light");

  for (let i = 20; i < 40; i++) agent("new", `n${i}`, { type: "kv-cache-guard:light" });
  assert.doesNotMatch(w.cli(["audit"]), /That is low/);
});

test("savings are judged on chats from before the plugin, because later ones already contain them", (t) => {
  const { w } = beforeAndAfter(t);
  const { gains } = recommend(read(w));
  const total = (10_000 * 8 + 1_998 * 10_000 * 0.2 + 2 * 40_000 * 5) / 1e6; // the old chat, and the two agents without the plugin
  near(gains.skills, (2 * 1_000 * 5) / 1e6 / total);

  const { w: later } = beforeAndAfter(t, { answers: 1_000 });
  assert.equal(recommend(read(later)).gains, null);
  assert.match(later.cli(["audit"]), /Too few chats from before the plugin are left/);
  later.cli(["apply"]); // works without those figures
  assert.equal(later.get().skillListingMaxDescChars, 150);
});

test("the combined figure is what the same chats would have cost with every choice made", (t) => {
  // In 20 chats of different lengths, in no order, the user goes away twice for `pause` minutes.
  const chats = ({ hour, pause, extra = 0 }) => {
    const w = new World(t);
    for (let c = 0; c < 20; c++) {
      const chat = new Chat({ id: `m${c}`, at: Date.now() - 86_400_000 + c * 1000 });
      if (extra > 0) chat.attach({ type: "skill_listing", content: `- a: ${"d".repeat(3 * extra + 150)}`, names: ["a"] });
      chat.attach({ type: "mcp_instructions_delta", addedNames: ["claude.ai Slack"], addedBlocks: ["s".repeat(4_600)] });
      const end = 356_000 - ((c * 7) % 20) * 5_000;
      for (let i = 0, size = 30_000; size <= end; i++, size += 700) {
        const back = i === 100 || i === 200;
        if (back) chat.user("next", pause * 60_000);
        chat.answer({ size: size + extra, hour, ...(back && !hour && pause > 5 ? { cached: 0 } : {}) });
      }
      w.log(`m${c}.jsonl`, chat.rows);
    }
    return read(w);
  };
  // The first log has 10,000 tokens of skill descriptions too many in every chat, and the wrong cache lifetime.
  for (const [value, hour, pause] of [["5m", true, 2], ["1h", false, 20]]) {
    const [bad, good] = [chats({ hour, pause, extra: 10_000 }), chats({ hour: !hour, pause })];
    const { window, gains, connectors, lifetimes } = recommend(bad);
    assert.equal(lifetimes.main.value, value);
    assert.deepEqual(window.restarts.now, window.restarts.held, "no compaction in these logs");
    const restart = window.restarts.now.main;
    assert.ok(window.gain > 0.02 && gains.skills > 0.02 && connectors.length === 1);
    const cost = (log, restart, policy) => chatsOf(log, { main: restart, sub: restart }).reduce((sum, chat) => sum + replay(chat, policy), 0);
    const total = totalsOf(ownCalls(bad)).cost;
    near(gains.together * total, cost(bad, restart, DEFAULT_POLICY) - cost(good, restart - 10_000, { trigger: window.value - HEADROOM, adaptive: window.adaptive }));
    assert.ok(gains.together > Math.max(window.gain, gains.skills, lifetimes.main.gains[value]) && gains.withOptional > gains.together);
  }
});

test("audit prints totals: no text, paths or project names, and works without any log", (t) => {
  const w = new World(t);
  assert.match(w.cli(["audit"]), /No Claude Code logs/);
  const chat = new Chat({ id: "m" });
  chat.attach({ type: "instructions", files: [{ path: "/secret/place/CLAUDE.md", type: "Project", content: "secret text" }] });
  chat.user("my secret prompt");
  chat.answer({ size: 30_000, effort: "xhigh", tools: [{ name: "Read", input: { file_path: "/secret/place/plan.txt" } }] });
  w.log("m.jsonl", chat.rows);
  const text = w.cli(["audit"]);
  assert.match(text, /PROMPT CACHE[\s\S]*WHERE THE COST IS[\s\S]*WHAT THIS PLUGIN DOES[\s\S]*All of these together/);
  assert.match(text, /Too early to choose a compaction size/);
  assert.match(text, /Effort xhigh or max\s+100%/);
  assert.doesNotMatch(text, /secret|plan\.txt|-work/);
});

test("the audit stays shorter than the lowest limit for command output, however long the lists are", (t) => {
  const w = new World(t);
  const chat = new Chat({ id: "m" });
  const names = Array.from({ length: 300 }, (_, i) => `some-plugin:a-skill-with-a-long-name-${i}`);
  chat.attach({ type: "skill_listing", content: names.map((name) => `- ${name}: text`).join("\n"), names });
  chat.attach({ type: "mcp_instructions_delta", addedNames: names.map((name) => `claude.ai ${name}`), addedBlocks: names });
  for (let i = 0; i < 2_100; i++) chat.answer({ size: 30_000 + i * 100, effort: "xhigh", model: ["claude-opus-5-6", "claude-haiku-5-5", "claude-sonnet-5-6"][i % 3] });
  w.log("m.jsonl", chat.rows);
  const own = (name) => ({ [name]: { autoCompactWindow: 1_000_000 } });
  w.write(w.settings, { modelSettings: { ...own("claude-opus-5-6-some-long-name"), ...own("b"), ...own("c") }, skillListingMaxDescChars: 1536, promptCacheTtl: "1h", subagentPromptCacheTtl: "1h", env: { BASH_MAX_OUTPUT_LENGTH: "100000" } });
  const text = w.cli(["audit"]);
  assert.match(text, /and 280 more/);
  assert.match(text, /- autoCompactWindow: you set .*\n +- skillListingMaxDescChars: you set .*\n +- bashOutputMaxChars: you set .*\n +- promptCacheTtl: you set .*\n +- subagentPromptCacheTtl: you set /);
  assert.ok(text.length < 8_000, `${text.length} characters`);
});

test("before and after: too early below 2,000 answers, and a plain result above", () => {
  const totals = (n, cost) => ({ ...totalsOf([]), n, cost, context: n * 1000 });
  assert.match(compareText(totals(5000, 50), totals(300, 1)), /Too early to judge: 300/);
  assert.match(compareText(totals(5000, 50), totals(4000, 30)), /costs 25% less than before/);
  assert.match(compareText(totals(5000, 50), totals(4000, 50)), /costs 25% more than before/);
  assert.match(compareText(totals(0, 0), totals(4000, 50)), /nothing from before/);
});
