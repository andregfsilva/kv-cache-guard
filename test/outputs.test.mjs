import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Chat, ROOT, World } from "./helpers.mjs";
import { recommend } from "../src/advice.mjs";
import { DEFAULT_POLICY, chatsOf, extraStep, replay } from "../src/compaction.mjs";
import { chooseLimit, limitEffect, longOutputs } from "../src/outputs.mjs";
import { readLogs } from "../src/usage.mjs";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const near = (actual, expected, message, margin = 1e-6) => assert.ok(Math.abs(actual - expected) < 1e-9 + Math.abs(expected) * margin, `${message ?? ""} ${actual} is not ${expected}`);
const read = (w) => readLogs({ root: path.join(w.claude, "projects") });

/** A chat that runs tools: one request per call, and the result as Claude Code logs it. */
class Work extends Chat {
  use(name, input, { chars = 100, start = "", file = null, exact = true, error = false, size = this.size + 1_000 } = {}) {
    const { message } = this.answer({ size, tools: [{ name, input }] });
    const text = file
      ? `<persisted-output>\nOutput too large (${(chars / 1024).toFixed(1)}KB). Full output saved to: /tmp/x y/tool-results/${file}\n\nPreview (first 2KB):\n${"p".repeat(2_000)}\n...\n</persisted-output>`
      : start.padEnd(chars, "r");
    this.at += 1000;
    this.row("user", {
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: message.content[0].id, content: exact ? text : [{ type: "text", text }], is_error: error }] },
      ...(file && exact ? { toolUseResult: { stdout: "p", persistedOutputSize: chars } } : {}),
    });
    return this;
  }

  run(command, options) {
    return this.use("Bash", { command }, options);
  }
}

test("cut outputs are recognised, and so is what Claude did next", (t) => {
  const w = new World(t);
  const chat = new Work({ id: "m" });
  chat.run("npm test -- --all", { chars: 40_000, file: "a.txt" }); // opened twice, the second time in part
  chat.use("Read", { file_path: "/tmp/x y/tool-results/a.txt" }, { chars: 30_000 });
  chat.run("sed -n 1,5p '/tmp/x y/tool-results/a.txt'", { chars: 6_000 });
  chat.run("grep -rn needle src lib", { chars: 51_200, file: "b.txt", exact: false }); // run again, a little different
  chat.run("grep -rn needle src", { chars: 9_000 });
  chat.use("PowerShell", { command: "Get-ChildItem -Recurse C:\\work" }, { chars: 31_000, file: "p.txt" }); // the shell on Windows
  chat.use("PowerShell", { command: "Get-Content C:\\x\\tool-results\\p.txt -Tail 50" }, { chars: 3_100 });
  chat.run("git log --stat", { chars: 35_000, file: "c.txt" }); // run again too late to be because of the cut
  for (let i = 0; i < 3; i++) chat.run(`echo ${i}`);
  chat.run("git log --stat", { chars: 100 });
  chat.run("cat big.log", { chars: 33_000, file: "d.txt" }); // forgotten in a compaction
  chat.compact();
  chat.run("cat big.log", { size: 50_000, chars: 7_000 });
  chat.run("false", { chars: 9_500, error: true }); // failed commands have a limit of their own
  chat.use("Grep", { pattern: "x" }, { chars: 25_000 });
  chat.run("cat notes.txt", { chars: 20_000, start: "Output too large (9KB). Full output saved to: /tmp/e.txt" }); // only looks like one
  chat.answer({ size: 90_000 });
  w.log("m.jsonl", chat.rows);
  const found = longOutputs(read(w)).map((o) => [o.size, o.cut, o.steps, o.back]);
  assert.deepEqual(found, [
    [40_000, true, 2, 36_000 / 40_000],
    [51_200, true, 1, 9_000 / 51_200],
    [9_000, false, 0, 0],
    [31_000, true, 1, 0.1],
    [35_000, true, 0, 0],
    [33_000, true, 0, 0],
    [20_000, false, 0, 0],
  ]);
});

test("what one output costs: its text for the rest of the chat, or a step and the text that is read back", (t) => {
  const w = new World(t);
  const chat = new Work({ id: "m" });
  chat.run("npm test", { size: 50_000, chars: 24_940 }).answer({ size: 60_000 });
  chat.answer({ size: 61_000 });
  w.log("m.jsonl", chat.rows);
  const [o] = longOutputs(read(w));
  near(o.saves, 10_000 * ((8 + 0.2) / 1e6), "22,740 characters less, written once and read once");
  near(o.step, (60_000 * 0.2 + 250 * 20) / 1e6);
  near(o.reread, (24_940 / 2.274) * (8 / 1e6), "read back one request later");
});

/** Outputs with round numbers: `n` cut ones that Claude went back to in `share` of the cases, and 100 that it got in full. */
function outputs({ n = 40, share = 0, size = 35_000, time = 0, whole = 18_000 } = {}) {
  const base = { thread: null, at: 1, time, saves: 1, step: 0.2, reread: 1.2 };
  const cut = Array.from({ length: n }, (_, i) => ({ ...base, size, cut: true, steps: i < share * n ? 1 : 0, back: i < share * n ? 1 : 0 }));
  return [...cut, ...Array.from({ length: 100 }, () => ({ ...base, size: whole, cut: false, steps: 0, back: 0 }))];
}

test("the limit goes down one step at a time, and only on enough evidence that it pays", () => {
  const full = { whole: 25_000 };
  assert.deepEqual(chooseLimit(outputs({ ...full, share: 0.3 })), { value: 20_000, avoid: {} });
  assert.equal(chooseLimit(outputs({ ...full, n: 39, share: 0.3 })).value, null, "too few cut outputs");
  assert.equal(chooseLimit(outputs({ ...full, share: 0.5 })).value, null, "it would save 30% now, but nothing if Claude goes back 1.5 times as often");
  assert.equal(chooseLimit([...outputs({ share: 0 })].filter((o) => o.cut)).value, null, "nothing to gain");
  assert.deepEqual(chooseLimit([]), { value: null, avoid: {} });

  // The second step looks only at outputs that the first one cut, since it was made.
  const set = { limit: 20_000, since: 1_000 };
  assert.equal(chooseLimit(outputs({ share: 0.3, size: 25_000, time: 2_000 }), set).value, 15_000);
  assert.equal(chooseLimit(outputs({ share: 0.3, size: 25_000, time: 500 }), set).value, 20_000);
  assert.equal(chooseLimit(outputs({ share: 0.3, size: 35_000, time: 2_000 }), set).value, 20_000);
  assert.equal(chooseLimit(outputs({ size: 9_000, time: 2_000, whole: 7_000 }), { limit: 8_000 }).value, 8_000, "the lowest");
  assert.equal(chooseLimit(outputs(), { limit: 25_000 }).value, 25_000, "a value from elsewhere is left alone");
});

test("a step that does not pay is taken back, and not tried again for eight weeks", () => {
  const now = Date.now();
  const bad = outputs({ n: 12, share: 1, size: 25_000, time: 2_000 });
  const back = chooseLimit(bad, { limit: 20_000, since: 1_000 }, now);
  assert.deepEqual(back, { value: null, avoid: { 20_000: now + 8 * WEEK } });
  assert.equal(chooseLimit(outputs({ n: 9, share: 1, size: 25_000, time: 2_000 }), { limit: 20_000, since: 1_000 }, now).value, 20_000, "nine cases can be bad luck");
  assert.equal(chooseLimit(outputs({ share: 1, size: 18_000, time: 2_000 }), { limit: 15_000, since: 1_000 }, now).value, 20_000, "one step, not all of them");

  const good = outputs({ share: 0.1, whole: 25_000 });
  assert.equal(chooseLimit(good, { avoid: back.avoid }, now + 7 * WEEK).value, null);
  assert.equal(chooseLimit(good, { avoid: back.avoid }, now + 9 * WEEK).value, 20_000);
});

test("times that only a wrong clock can have stored do not hold the limit back", async () => {
  const { chooseLimit } = await import(pathToFileURL(path.join(ROOT, "src", "outputs.mjs")).href);
  const now = Date.now();
  const later = now + 500 * WEEK;
  assert.equal(chooseLimit(outputs({ share: 0.1, whole: 25_000 }), { avoid: { 20_000: later } }, now).value, 20_000);
  assert.equal(chooseLimit(outputs({ share: 0.1, size: 25_000, time: now - DAY }), { limit: 20_000, since: later }, now).value, 15_000);
});

test("in the replay, output that goes to a file is as if it had been short, plus the steps and the text read back", (t) => {
  const chat = (chars, size, growth) => {
    const w = new World(t);
    const c = new Work({ id: "m" });
    c.run("make", { size: 50_000, chars }).answer({ size });
    for (let i = 1; i < 40; i++) c.answer({ size: size + i * growth });
    w.log("m.jsonl", c.rows);
    return read(w);
  };
  const cost = (log, change) => chatsOf(log, { main: 110_000, sub: 90_000 }, change).reduce((sum, c) => sum + replay(c, DEFAULT_POLICY), 0);
  const replayed = (log, seen) => {
    const { chats } = limitEffect(longOutputs(log), 20_000, seen);
    return cost(log, (thread) => chats.get(thread));
  };
  // A chat that gets compacted: the text is gone from its first request on, and does not count again afterwards.
  near(replayed(chat(24_940, 70_000, 9_000), []), cost(chat(100, 60_000, 9_000)));

  const log = chat(24_940, 70_000, 5_000);
  const short = replayed(log, []);
  near(replayed(log, [{ steps: 1, back: 0 }, { steps: 0, back: 0 }]), short + 0.5 * extraStep(log.threads[0].calls[1]), "one more step in half of the cases");
  const half = replayed(log, [{ steps: 0, back: 1 }, { steps: 0, back: 0 }]);
  near(half - short, (0.5 * 24_940) / 2.274 * ((8 + 38 * 0.2) / 1e6), "half of the text comes back, one request later");
});

/** Work in which Claude rarely goes back to a cut output, and gets many outputs of 25,000 characters in full. */
function busy(w, { id = "b", at = Date.now() - 3 * DAY, cut = 40, size = 40_000, share = 0.1, whole = 60, answers = 2_000 } = {}) {
  for (let c = 0; c < 4; c++) {
    const chat = new Work({ id: `${id}${c}`, at: at + c * 60_000 });
    chat.answer({ size: 20_000 });
    for (let i = 0; i < cut / 4; i++) {
      chat.run(`make target${i}`, { chars: size, file: `${id}${c}${i}.txt`, size: 30_000 });
      if (i < (share * cut) / 4) chat.use("Read", { file_path: `/tmp/${id}${c}${i}.txt` }, { chars: size, size: 30_000 });
    }
    for (let i = 0; i < whole / 4; i++) chat.run(`report ${i}`, { chars: 25_000, size: 40_000 });
    for (let i = 0; i < answers / 4; i++) chat.answer({ size: 60_000 });
    w.log(`${id}${c}.jsonl`, chat.rows);
  }
}

test("the setting itself: one step per run, on new evidence, and back again by itself or with undo", (t) => {
  const w = new World(t);
  const limit = () => w.get()?.bashOutputMaxChars;
  busy(w);
  assert.match(w.cli(["apply"]), /bashOutputMaxChars = 20000: command output over 20k characters goes to a file/);
  assert.equal(limit(), 20_000);
  const { since, avoid } = w.json(w.state).output;
  assert.ok(Math.abs(Date.now() - since) < 60_000);
  assert.deepEqual(avoid, {});
  assert.match(w.cli(["audit"]), /Command output over 20,000 characters to a file .*about [\d.]+% less; Claude went back to 4 of 40 outputs cut so far/);
  w.cli(["apply"]);
  assert.equal(limit(), 20_000, "the same logs are not evidence for a second step");

  // Two weeks later it turns out that Claude needs those outputs after all.
  const state = w.json(w.state);
  w.write(w.state, { ...state, output: { ...state.output, since: Date.now() - DAY } });
  busy(w, { id: "n", at: Date.now() - DAY / 2, size: 25_000, share: 1, whole: 0, answers: 100 });
  assert.match(w.cli(["apply"]), /bashOutputMaxChars: back to the default/);
  assert.equal(limit(), undefined);
  assert.ok(Math.abs(w.json(w.state).output.avoid[20_000] - Date.now() - 8 * WEEK) < 60_000);
  busy(w, { id: "g", at: Date.now() - 1_000 });
  w.cli(["apply"]);
  assert.equal(limit(), undefined, "not tried again at once, even when it looks good");

  w.cli(["undo"]);
  w.cli(["apply"]);
  assert.equal(limit(), 20_000, "undo and apply start over");
  w.cli(["undo"]);
  assert.equal(w.get()?.bashOutputMaxChars, undefined);
});

test("a limit that the user chose stays, in the settings or in the environment", (t) => {
  for (const [settings, env] of [[{ bashOutputMaxChars: 60_000 }, {}], [{ env: { BASH_MAX_OUTPUT_LENGTH: "50000" } }, {}], [{}, { BASH_MAX_OUTPUT_LENGTH: "50000" }]]) {
    const w = new World(t);
    busy(w);
    w.write(w.settings, settings);
    w.cli(["apply"], { env });
    assert.equal(w.get().bashOutputMaxChars, settings.bashOutputMaxChars);
    assert.equal(w.get().skillListingMaxDescChars, 150, "the rest is applied");
  }
});

test("a limit that the user hands over goes on from the nearest step, and comes back with undo", (t) => {
  for (const [own, step] of [[{ bashOutputMaxChars: 60_000 }, 20_000], [{ bashOutputMaxChars: 11_000 }, 12_000], [{ env: { BASH_MAX_OUTPUT_LENGTH: "9000" } }, 10_000]]) {
    const w = new World(t);
    busy(w);
    w.write(w.settings, own);
    assert.match(w.cli(["apply"]), new RegExp(`- bashOutputMaxChars: you set .*This plugin would choose ${step}\\..*apply output-limit\\n`));
    assert.match(w.cli(["apply", "output-limit"]), new RegExp(`bashOutputMaxChars = ${step}`));
    assert.deepEqual(w.get(), { skillListingMaxDescChars: 150, bashOutputMaxChars: step, ...(own.env ? { env: {} } : {}) });
    w.cli(["undo"]);
    assert.deepEqual(w.get(), own);
  }
});

test("without cut outputs in the logs the limit is left alone, and the audit says why", (t) => {
  const w = new World(t);
  busy(w, { cut: 0 });
  assert.equal(recommend(read(w)).output.value, null);
  assert.match(w.cli(["audit"]), /Command output to a file sooner +too early: that needs 40 outputs over 30,000 characters/);
});
