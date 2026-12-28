import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Chat, World } from "./helpers.mjs";
import { chooseLifetime, withLifetime } from "../src/lifetime.mjs";
import { ownCalls, readLogs, totalsOf } from "../src/usage.mjs";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} is not ${expected}`);
const costOf = (calls) => calls.reduce((sum, call) => sum + call.cost, 0);
const MINUTE = 60_000;

/** A chat of `turns` with the user away in between, `pause` minutes each, as it is logged with either lifetime. */
function chat(hour, { turns = 6, steps = 5, pause = 20, ...options } = {}) {
  const c = new Chat({ id: "m", ...options });
  let size = 30_000;
  c.answer({ size, hour });
  for (let i = 1; i < turns * steps; i++) {
    const paused = i % steps === 0;
    if (paused) c.user("next", pause * MINUTE);
    const kept = paused && pause > (hour ? 60 : 5) ? 0 : size;
    size += 10_000;
    c.answer({ size, cached: kept, hour });
  }
  return c.rows;
}

const threadsOf = (t, ...chats) => {
  const w = new World(t);
  chats.forEach((rows, i) => w.log(`c${i}.jsonl`, rows));
  return readLogs({ root: path.join(w.claude, "projects") }).threads;
};

test("a chat is priced with the other lifetime exactly as if it had run with it", (t) => {
  for (const pause of [3, 20, 90]) {
    const [short] = threadsOf(t, chat(false, { pause }));
    const [long] = threadsOf(t, chat(true, { pause }));
    near(costOf(withLifetime(short, true)), costOf(long.calls));
    near(costOf(withLifetime(long, false)), costOf(short.calls));
    near(costOf(withLifetime(long, true)), costOf(long.calls));
    assert.equal(costOf(long.calls) < costOf(short.calls), pause === 20, `pauses of ${pause} minutes`);
  }
});

test("what the logs cannot tell counts against five minutes, and a change of model loses the cache with both", (t) => {
  const [dollars5, dollars1h, read] = [5e-6, 8e-6, 0.2e-6]; // for each token
  const shared = new Chat({ id: "m" }); // the first 20,000 tokens came from another chat's cache
  shared.answer({ size: 30_000, cached: 20_000, out: 0 });
  near(costOf(withLifetime(threadsOf(t, shared.rows)[0], false)), 30_000 * dollars5);

  const summarised = new Chat({ id: "m" }); // left alone and summarised, which costs 5 minutes the old chat once more
  summarised.answer({ size: 300_000, out: 0 });
  summarised.compact();
  summarised.user("back", 70 * MINUTE);
  summarised.answer({ size: 80_000, cached: 20_000, out: 0 });
  summarised.answer({ size: 80_000, out: 0 }); // writes nothing
  const calls = withLifetime(threadsOf(t, summarised.rows)[0], false);
  near(costOf(calls), (300_000 + 60_000 + 300_000) * dollars5 + 100_000 * read);
  assert.deepEqual(calls.map((call) => [call.size, call.writeRate]), [[300_000, 5], [80_000, 5], [80_000, 5]]);

  const switched = new Chat({ id: "m" });
  switched.answer({ size: 100_000, out: 0, hour: false });
  switched.user("next", 20 * MINUTE);
  switched.answer({ size: 100_000, cached: 0, out: 0, hour: false, model: "claude-opus-5-5" });
  near(costOf(withLifetime(threadsOf(t, switched.rows)[0], true)), 200_000 * dollars1h);
});

test("a lifetime is chosen only when it is clearly cheaper for the user's own pauses", (t) => {
  const choose = (chats, sub = false) => {
    const w = new World(t);
    chats.forEach((options, i) => w.log(sub ? path.join("m", "subagents", `agent-${i}.jsonl`) : `c${i}.jsonl`, chat(options.hour, { ...options, sub, id: `c${i}`, at: Date.now() - (100 - i) * 60 * MINUTE })));
    const log = readLogs({ root: path.join(w.claude, "projects") });
    return chooseLifetime(log, totalsOf(ownCalls(log)).cost, sub);
  };
  const many = (options) => Array(20).fill(options);
  const chosen = (life) => [life.now, life.best, life.value];

  assert.deepEqual(chosen(choose(many({ hour: false, pause: 20 }))), ["5m", "1h", "1h"]);
  assert.deepEqual(chosen(choose(many({ hour: true, pause: 3 }))), ["1h", "5m", "5m"]);
  assert.deepEqual(chosen(choose(many({ hour: true, pause: 20 }))), ["1h", "1h", null], "it is already right");
  assert.deepEqual(chosen(choose(many({ hour: false, pause: 3 }))), ["5m", "5m", null]);
  assert.deepEqual(chosen(choose(many({ hour: false, pause: 20 }), true)), ["5m", "1h", "1h"], "subagents");
  assert.equal(choose(many({ hour: false }), true).gains["1h"] > 0.02, true);
  assert.equal(choose([]).chats, 0);

  const unclear = (value, options) => {
    const life = choose(Array.from({ length: 20 }, (_, i) => options(i)));
    assert.ok(life.gains[value] > 0.02, `${value} saves ${life.gains[value]}`);
    assert.deepEqual([life.best, life.value], [value, null]);
  };
  // Cheaper only if a plan counts the full price of an hour. Nobody knows whether it does.
  unclear("5m", () => ({ hour: true, pause: 20, turns: 2, steps: 10 }));
  // Two long chats with many pauses say little about the next ones, and neither do pauses in old or in new chats only.
  unclear("1h", (i) => ({ hour: false, ...(i % 10 === 5 ? { pause: 20, turns: 15 } : { pause: 3 }) }));
  unclear("1h", (i) => ({ hour: false, pause: i < 12 ? 20 : 3 }));
  unclear("1h", (i) => ({ hour: false, pause: i < 12 ? 3 : 20 }));
});

/** Somebody with an API key: five minutes, and a break of 20 minutes now and then. */
const apiKey = (t, settings = {}) => {
  const w = new World(t);
  w.write(w.settings, settings);
  w.history({ hour: false });
  return w;
};
const own = ({ promptCacheTtl, subagentPromptCacheTtl }) => [promptCacheTtl, subagentPromptCacheTtl];

test("the audit says what the other lifetime would have cost, also to somebody on five minutes", (t) => {
  const w = new World(t);
  w.log("m.jsonl", chat(false));
  const [short, long] = [false, true].map((hour) => costOf(threadsOf(t, chat(hour))[0].calls));
  const row = (world) => world.cli(["audit"]).split("\n").find((line) => line.includes("Cache lifetime, main chat")).trim().split(/ {2,}/);
  assert.deepEqual(row(w), ["Cache lifetime, main chat", "5m", `leave it: 1h might save ${(100 * (1 - long / short)).toFixed(0)}%, but that is not certain enough`], "one chat says too little");
  const v = new World(t);
  v.log("m.jsonl", chat(true));
  assert.deepEqual(row(v), ["Cache lifetime, main chat", "1h", `leave it: 5m would have cost up to ${(100 * (short / long - 1)).toFixed(0)}% more`]);
  assert.doesNotMatch(v.cli(["audit"]), /Cache lifetime, subagents/, "there were none");

  const text = apiKey(t).cli(["audit"]);
  const [, share] = text.match(/Cache lifetime, main chat +5m +1h would have cost ([\d.]+)% less/);
  assert.match(text, new RegExp(`\n  promptCacheTtl +1h +about ${share}% less\n`));
});

test("the lifetime is set from the logs, kept while it is not clearly wrong, and taken back by undo", (t) => {
  const w = apiKey(t, { model: "opus" });
  assert.match(w.cli(["apply"]), /- promptCacheTtl = 1h: the prompt cache of a chat lives an hour, because you often come back after more than five minutes \(about [\d.]+% of your cost/);
  assert.deepEqual(own(w.get()), ["1h", undefined]);
  assert.doesNotMatch(w.cli(["audit"]) + w.cli(["apply"]), /Left alone/);

  const replaceLogs = (options) => {
    fs.rmSync(path.join(w.claude, "projects"), { recursive: true });
    w.history(options);
    w.cli(["apply"]);
    return own(w.get());
  };
  assert.deepEqual(replaceLogs({ hour: true }), ["1h", undefined], "with the new lifetime in the logs, it is still the right one");
  assert.deepEqual(replaceLogs({ hour: true, pauses: 0 }), ["5m", undefined], "the user stopped taking breaks");
  assert.deepEqual(replaceLogs({ hour: false, pauses: 0 }), ["5m", undefined]);
  w.cli(["undo"]);
  assert.deepEqual(w.get(), { model: "opus" });

  const few = new World(t);
  few.history({ hour: false, chats: 5 });
  few.cli(["apply"]);
  assert.deepEqual(own(few.get()), [undefined, undefined], "too few answers to choose by");
  assert.match(few.cli(["audit"]), /Cache lifetime, main chat +5m +leave it: 1h might save [\d.]+%, but that is not certain enough/);
  assert.doesNotMatch(few.cli(["audit"]), /promptCacheTtl/);
});

test("for subagents only an hour is ever set, and Claude Code's own five minutes come back when that is better", (t) => {
  const w = new World(t);
  w.write(w.settings, {});
  const agents = (hour, pause) => {
    fs.rmSync(path.join(w.claude, "projects"), { recursive: true, force: true });
    w.history();
    for (let i = 0; i < 40; i++) w.agent(`a${i}`, chat(hour, { pause, sub: true, turns: 12, id: `a${i}`, at: Date.now() - (60 - i) * 60 * MINUTE }));
    const out = w.cli(["apply"]);
    return [...own(w.get()), out.split("\n").filter((line) => line.includes("subagentPromptCacheTtl")).join("\n")];
  };
  assert.deepEqual(agents(true, 3), [undefined, undefined, ""], "an hour from somewhere else, such as the definition of an agent, is somebody's choice");
  const [, value, text] = agents(false, 20);
  assert.equal(value, "1h");
  assert.match(text, /- subagentPromptCacheTtl = 1h: the prompt cache of subagents lives an hour/);
  assert.deepEqual(agents(true, 3), [undefined, undefined, "- subagentPromptCacheTtl: back to the default, which now suits your logs better"]);
});

test("whatever the user, the shell or an administrator decided about the cache wins", (t) => {
  const left = (w, options) => w.cli(["audit"], options).split("\n").filter((line) => line.startsWith("  - ")).map((line) => line.slice(4));
  const untouched = (settings, { env = {}, managed, name = "promptCacheTtl" } = {}) => {
    const w = apiKey(t, settings);
    if (managed) w.write(path.join(w.managed, "managed-settings.json"), managed);
    // Claude Code copies `env` from the settings into the environment.
    const options = { env: { ...settings.env, ...env } };
    w.cli(["apply"], options);
    assert.deepEqual([...own(w.get()), w.get().env], [...own(settings), settings.env], JSON.stringify([settings, env, managed]));
    return left(w, options).filter((line) => line.startsWith(name));
  };
  assert.deepEqual(untouched({ promptCacheTtl: "5m" }), ['promptCacheTtl: you set it to "5m". This plugin would choose 1h. To hand it over, run /kv-cache-guard:apply cache']);
  assert.match(untouched({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } })[0], /^promptCacheTtl: you set env\["CLAUDE_CODE_PROMPT_CACHE_TTL"\] to "5m"\. This plugin would choose 1h\./);
  assert.match(untouched({}, { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } })[0], /^promptCacheTtl: the environment variable CLAUDE_CODE_PROMPT_CACHE_TTL is set outside your settings\./);
  assert.match(untouched({}, { managed: { promptCacheTtl: "5m" } })[0], /^promptCacheTtl: your administrator set it to "5m"\. .* Only your administrator can change that$/);

  const variables = ["DISABLE_PROMPT_CACHING", "DISABLE_PROMPT_CACHING_OPUS", "FORCE_PROMPT_CACHING_5M", "ENABLE_PROMPT_CACHING_1H", "ENABLE_PROMPT_CACHING_1H_BEDROCK"];
  for (const name of variables) {
    const because = `promptCacheTtl: you set ${name}. This plugin would choose 1h. To hand it over, remove that variable, then run /kv-cache-guard:apply cache`;
    assert.deepEqual(untouched({ env: { [name]: "1" } }), [because]);
    assert.deepEqual(untouched({}, { env: { [name]: "1" } }), [because]);
  }
  assert.match(untouched({}, { managed: { env: { DISABLE_PROMPT_CACHING: "1" } } })[0], /^promptCacheTtl: your administrator set DISABLE_PROMPT_CACHING\. /);
  for (const name of ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS"]) {
    const [advice] = untouched({}, { env: { [name]: "1" } });
    assert.match(advice, new RegExp(`^promptCacheTtl: you set ${name}, and not every gateway or cloud provider has both lifetimes\\. This plugin would choose 1h\\. If yours has, you can set it in .*settings\\.json yourself$`));
  }
  assert.match(untouched({ forceLoginGatewayUrl: "https://gateway.example" })[0], /^promptCacheTtl: you set forceLoginGatewayUrl, and not every gateway/);
  assert.match(untouched({}, { managed: { forceLoginMethod: "gateway" } })[0], /^promptCacheTtl: your administrator set forceLoginMethod, and not every gateway/);
  // With nothing to gain, a gateway is no news. A variable that was made empty is not set.
  assert.deepEqual(untouched({}, { env: { ANTHROPIC_BASE_URL: "https://gateway.example" }, name: "subagentPromptCacheTtl" }), []);
  const w = apiKey(t, { env: { CLAUDE_CODE_USE_VERTEX: "" } });
  w.cli(["apply"], { env: { CLAUDE_CODE_USE_VERTEX: "" } });
  assert.equal(w.get().promptCacheTtl, "1h");
});

test("a lifetime of the user is handed over by name, also from a variable, and the present one stays when it is right", (t) => {
  const w = apiKey(t, { promptCacheTtl: "5m", model: "opus" });
  assert.match(w.cli(["apply", "cache"]), /promptCacheTtl = 1h \(you had "5m"\): /);
  w.cli(["undo"]);
  assert.deepEqual(w.get(), { promptCacheTtl: "5m", model: "opus" });

  // An hour is already at work, through a variable that has to go, because it would win from the setting.
  const settings = { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } };
  const v = new World(t);
  v.write(v.settings, settings);
  v.history();
  assert.match(v.cli(["audit"], settings), /promptCacheTtl: you set env\["CLAUDE_CODE_PROMPT_CACHE_TTL"\] to "1h"\. This plugin would choose 1h\./);
  assert.match(v.cli(["apply", "cache"], settings), /promptCacheTtl = 1h: [\s\S]*env\["CLAUDE_CODE_PROMPT_CACHE_TTL"\]: taken out \(you had "1h"\)/);
  assert.deepEqual([v.get().promptCacheTtl, v.get().env], ["1h", {}]);
  v.cli(["undo"], settings);
  assert.deepEqual(v.get(), settings);
});
