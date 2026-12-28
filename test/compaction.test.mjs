import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Chat, World } from "./helpers.mjs";
import { DEFAULT_POLICY, bestPossible, buyCost, chatsOf, chooseCompaction, holdBack, isPaid, lowEnd, rentOf, replay, restartSizes, shouldCompact } from "../src/compaction.mjs";
import { recommend } from "../src/advice.mjs";
import { ownCalls, ratesOf, readLogs, totalsOf } from "../src/usage.mjs";

const HOUR = 3_600_000;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const read = (w) => readLogs({ root: path.join(w.claude, "projects") });
const WINDOW = { window: 250_000, restarts: { main: 100_000, sub: 80_000 } };
const LIMIT = 217_000; // where Claude Code compacts with that window

test("the rule: hold back while re-reading has cost less than a compaction would, and let go once it has cost as much", () => {
  const rates = ratesOf("opus-5-6", 250_000, false); // per million: read 0.2, output 20; an hour's cache write 8
  const chat = { start: 40_000, restart: 100_000 };
  near(buyCost(chat, 250_000, rates, 8), (250_000 * 0.2 + 6_000 * 20 + 80_000 * 8 + 20_000 * 0.2) / 1e6); // 0.814
  near(rentOf(chat, 250_000, rates), (150_000 * 0.2) / 1e6); // 0.03 per request
  assert.equal(rentOf(chat, 90_000, rates), 0, "a chat smaller than after a compaction pays no rent");
  assert.equal(shouldCompact(chat, 27 * 0.03, 250_000, rates, 8), false);
  assert.equal(shouldCompact(chat, 28 * 0.03, 250_000, rates, 8), true);
  assert.equal(shouldCompact(chat, 0, 367_000, rates, 8), true, "never past Claude Code's own limit");
});

/** Writes a chat answer by answer, and asks the hook before each one, as Claude Code does. */
function askAtEveryStep(w, chat, sizes, sub) {
  const held = [];
  for (const [i, size] of sizes.entries()) {
    if (i > 0) held.push(holdBack({ trigger: "auto", transcript_path: w.log("m.jsonl", chat.rows), ...(sub ? { agent_id: "x1" } : {}) }, WINDOW).hold);
    chat.answer({ size });
    if (sub) w.agent("x1", chat.rows);
  }
  return held;
}

test("the hook decides exactly as the simulation does, in main chats and in subagents", (t) => {
  // The last chat has long paid for a summary when it reaches the limit, and is still not compacted before that.
  for (const [sub, step, from = 40_000, before = 0] of [[false, 9_000], [false, 4_000], [true, 9_000], [true, 6_000], [false, 900, 200_000, 60]]) {
    const w = new World(t);
    const chat = new Chat({ id: "c", sub, at: Date.now() - 30 * 60_000 });
    const sizes = Array.from({ length: 40 }, (_, i) => from + i * step).filter((size) => size < 367_000);
    for (let i = 0; i < before; i++) chat.answer({ size: from - before + i });
    if (sub) w.log("m.jsonl", []);
    const held = askAtEveryStep(w, chat, sizes, sub);

    const [simulated] = chatsOf(read(w), WINDOW.restarts);
    const trigger = LIMIT;
    let compactedAt = Infinity;
    replay(simulated, { trigger, adaptive: true }, (i) => (compactedAt = Math.min(compactedAt, i - before)));
    for (let i = 1; i < sizes.length && i <= compactedAt; i++) {
      if (sizes[i] <= trigger) continue; // Claude Code does not ask yet
      assert.equal(held[i - 1], i < compactedAt, `sub ${sub}, steps of ${step}, request ${i} of ${sizes.length}, compacted at ${compactedAt}`);
    }
    if (step === 9_000) assert.ok(compactedAt > sizes.findIndex((size) => size > trigger), "a fast chat is held back for a while");
    if (step === 900) assert.equal(compactedAt, sizes.findIndex((size) => size >= trigger) + 1);
  }
});

test("only the time since the last compaction counts", () => {
  const rates = ratesOf("opus-5-6", 0, false);
  const call = (size, epoch) => ({ id: `${epoch}-${size}`, size, epoch, model: "opus-5-6", fast: false, rates, writeRate: 8 });
  const slow = Array.from({ length: 200 }, (_, i) => call(200_000 + i * 200, 0));
  assert.equal(isPaid(slow, 100_000), true);
  assert.equal(isPaid([...slow, call(230_000, 1), call(240_000, 1)], 100_000), false);
});

test("when anything is unexpected, the compaction goes ahead", (t) => {
  const w = new World(t);
  const make = ({ model, at = Date.now() - 20 * 60_000, size = 230_000 } = {}, after = () => {}) => {
    const chat = new Chat({ id: "c", at, model });
    for (let s = 40_000; s <= size; s += 10_000) chat.answer({ size: s });
    after(chat);
    return { trigger: "auto", transcript_path: w.log("m.jsonl", chat.rows) };
  };
  const hold = (input, options, settings = WINDOW) => holdBack(input, settings, { env: {}, ...options }).hold;
  assert.equal(hold(make()), true, "the case that all others below differ from");

  assert.equal(hold({ ...make(), trigger: "manual" }), false, "/compact");
  assert.equal(hold({ ...make(), trigger: undefined }), false);
  assert.equal(hold(make({ at: Date.now() - 3 * HOUR })), false, "left idle: the cache is about to expire");
  assert.equal(hold(make({ model: "claude-novel-9" })), false, "unknown model");
  assert.equal(hold(make({ model: "claude-opus-4-6" })), false, "a model with a small window");
  assert.equal(hold(make({ size: 150_000 })), false, "asked long before our size, so another limit is at work");

  // Below the limit it wants to write the summary in advance. This chat paid for one long ago.
  const slow = (size) => make({ size: 0 }, (chat) => {
    for (let i = 300; i >= 0; i--) chat.answer({ size: size - i * 100, after: 1000 });
  });
  assert.equal(hold(slow(LIMIT - 1_000)), true, "a summary in advance leaves too much behind");
  assert.equal(hold(slow(LIMIT - 1_000), {}, { ...WINDOW, inAdvance: true }), false, "unless the user asked for those");
  assert.equal(hold(slow(LIMIT)), false, "at the limit, the rent decides");
  assert.equal(hold(make({ size: 230_000 }), {}, { ...WINDOW, inAdvance: true }), true);
  assert.equal(hold(make({}, (chat) => chat.compact())), false, "compacted a moment ago");
  assert.equal(hold(make({}, (chat) => chat.row("assistant", { isApiErrorMessage: true, message: { id: "e", model: "<synthetic>", content: [] } }))), false, "the last request failed");
  assert.equal(hold(make({}, (chat) => chat.answer({ size: 368_000 }))), false, "near Claude Code's own limit");
  for (const name of ["CLAUDE_CODE_DISABLE_1M_CONTEXT", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "ANTHROPIC_BASE_URL"]) assert.equal(hold(make(), { env: { [name]: "1" } }), false, name);
  for (const settings of [{ window: 250_000 }, { window: 250_000, restarts: { main: 100_000 } }, { restarts: WINDOW.restarts }]) assert.equal(hold(make(), {}, settings), false);
  assert.throws(() => hold({ trigger: "auto", transcript_path: path.join(w.work, "missing.jsonl") }), "the command turns this into silence");
  assert.equal(hold({ trigger: "auto", transcript_path: w.file("empty.jsonl", "") }), false);
  assert.throws(() => hold({ ...make(), agent_id: "unknown" }));
});

test("no policy beats the best possible one, also in odd chats", (t) => {
  let seed = 3;
  const random = (max) => (seed = (seed * 16_807) % 2_147_483_647) % max;
  const w = new World(t);
  for (let c = 0; c < 40; c++) {
    const chat = new Chat({ id: `r${c}`, sub: false });
    let size = 20_000 + random(80_000);
    for (let i = 0; i < 20 + random(120); i++) {
      if (random(30) === 0) chat.user("back", 2 * HOUR);
      chat.answer({ size, cached: random(25) === 0 ? 0 : undefined });
      size += random(40) === 0 ? random(300_000) : random(5_000);
      if (size > 900_000 || random(60) === 0) {
        chat.compact();
        size = 60_000;
      }
    }
    w.log(`r${c}.jsonl`, chat.rows);
  }
  const chats = chatsOf(read(w), WINDOW.restarts);
  assert.equal(chats.length, 40);
  for (const chat of chats) {
    const best = bestPossible(chat);
    assert.ok(Number.isFinite(best) && best > 0);
    for (const policy of [DEFAULT_POLICY, { trigger: 167_000 }, { trigger: 250_000 }, { trigger: 217_000, adaptive: true }]) assert.ok(replay(chat, policy) >= best - 1e-9);
  }
});

/** Chats that were compacted once: `[how many, the size after it, the size before, written in advance]`. */
function compacted(w, ...groups) {
  for (const [g, [count, size, before = 300_000, ahead = false]] of groups.entries()) {
    for (let c = 0; c < count; c++) {
      const chat = new Chat({ id: `k${g}-${c}` });
      chat.answer({ size: before });
      chat.compact({ ahead });
      chat.answer({ size, cached: 0 });
      w.log(`k${g}-${c}.jsonl`, chat.rows);
    }
  }
}

test("the size after a compaction comes from the user's own chats, once there are enough, for each kind of summary", (t) => {
  const sizes = (groups, ahead) => {
    const w = new World(t);
    compacted(w, ...groups);
    return restartSizes(read(w).threads, ahead);
  };
  const [large, small] = [{ main: 120_000, sub: 100_000 }, { main: 85_000, sub: 75_000 }];
  assert.deepEqual(sizes([]), { ahead: false, now: large, held: large }, "no compaction: the kind is unknown, so nothing is gained by changing it");
  assert.deepEqual(sizes([[20, 30_000, 90_000]]), { ahead: false, now: large, held: large }, "chats that were small anyway say nothing");
  assert.deepEqual(sizes([[20, 0]]), { ahead: false, now: large, held: large }, "nor does an answer without token counts");
  assert.deepEqual(sizes([[2, 50_000]]), { ahead: false, now: small, held: small }, "never written in advance; two chats prove no size");
  assert.deepEqual(sizes([[20, 50_000]]), { ahead: false, now: { ...small, main: 60_000 }, held: { ...small, main: 60_000 } }, "their median and 10,000 more");
  assert.deepEqual(sizes([[20, 100_000, 300_000, true]]), { ahead: true, now: { ...large, main: 110_000 }, held: small });
  assert.deepEqual(sizes([[20, 100_000, 300_000, true], [20, 50_000]]), { ahead: true, now: { ...large, main: 110_000 }, held: { ...small, main: 60_000 } });
  assert.deepEqual(sizes([[20, 50_000]], true), { ahead: true, now: large, held: { ...small, main: 60_000 } }, "since the hook is on, the logs no longer show what it prevents");
});

test("holding back pays more for a user whose summaries are written in advance", (t) => {
  const choose = (...groups) => {
    const w = new World(t);
    w.history();
    compacted(w, ...groups);
    const { window, gains } = recommend(read(w));
    near(gains.together, window.gain); // these chats have nothing else to save
    return window;
  };
  const [unknown, moment, ahead] = [choose(), choose([1, 70_000]), choose([1, 110_000, 300_000, true])];
  for (const { adaptive, value } of [unknown, moment, ahead]) assert.deepEqual([adaptive, value > 0], [true, true]);
  const extra = ({ gain, fixedGain }) => gain - fixedGain;
  assert.ok(extra(ahead) > extra(unknown) + 0.01 && extra(ahead) > extra(moment) + 0.01, "the hook also makes the summaries smaller");
  assert.ok(Math.abs(ahead.fixedGain - unknown.all[ahead.value].fixed) < 0.01, "a size alone does not change the kind");
});

test("a size is chosen only when it holds for older and newer chats and for other draws of them", (t) => {
  const choose = (fill) => {
    const w = new World(t);
    fill(w);
    const log = read(w);
    return chooseCompaction(log, totalsOf(ownCalls(log)).cost);
  };
  const good = choose((w) => w.history());
  assert.ok(good.value >= 200_000 && good.value <= 350_000);
  assert.equal(good.adaptive, true, "holding back the hasty chats helps");
  assert.ok(good.gain > good.fixedGain && good.fixedGain > 0, "the size saves by itself, when the hook does not run");

  const steady = choose((w) => {
    for (let c = 0; c < 16; c++) {
      const chat = new Chat({ id: `s${c}` });
      for (let size = 40_000; size < 240_000; size += 20_000) chat.answer({ size });
      for (let size = 240_000; size <= 300_000; size += 400) chat.answer({ size });
      w.log(`s${c}.jsonl`, chat.rows);
    }
  });
  assert.deepEqual([steady.value > 0, steady.adaptive, steady.gain], [true, false, steady.fixedGain], "chats that fill up at once and then go on for a while: waiting only costs");
  assert.equal(choose((w) => w.history({ chats: 60, peak: 180_000 })).value, null, "chats never get large");
  assert.equal(choose((w) => {
    w.history({ chats: 6, hasty: false, ago: 9 * 24 * HOUR });
    for (let c = 0; c < 30; c++) {
      const chat = new Chat({ id: `n${c}`, at: Date.now() - HOUR * 24 });
      for (let size = 40_000; size <= 300_000; size += 10_000) chat.answer({ size });
      w.log(`n${c}.jsonl`, chat.rows);
    }
  }).value, null, "it would have cost more in the newer chats");
});

test("the low end of a gain", () => {
  assert.ok(lowEnd(Array(50).fill(1)) > 0);
  assert.equal(lowEnd([1, 2, 3, -1]), lowEnd([1, 2, 3, -1]), "the same every time");
  assert.ok(lowEnd([100, ...Array(49).fill(-1)]) < 0, "one lucky chat is not enough");
});
