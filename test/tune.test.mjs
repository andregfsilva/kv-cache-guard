import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Chat, ROOT, WINDOWS, World } from "./helpers.mjs";

const LIMIT = 367_000; // where Claude Code compacts when nothing is set

const backups = (w) => fs.readdirSync(w.claude).filter((name) => /^settings\.json\.kv-cache-guard-backup-[-\dTZ]+$/.test(name));

/** Enough history for a compaction size, and the size that is chosen for it. */
function applied(w, settings) {
  if (settings !== undefined) w.write(w.settings, settings);
  w.history();
  w.cli(["apply"]);
  return w.get();
}

test("with little history only the setting that needs no logs is applied; sizes follow later", (t) => {
  const w = new World(t);
  w.write(w.settings, { model: "opus" });
  w.cli(["apply"]);
  assert.deepEqual(w.get(), { model: "opus", skillListingMaxDescChars: 150 });
  w.history();
  w.cli(["apply"]);
  assert.ok(w.get().autoCompactWindow >= 200_000);
});

test("undo restores the file byte for byte, in its own style", (t) => {
  for (const original of ['{\n    "model": "opus",\n    "env": {\n        "A": "1"\n    }\n}', '{\r\n\t"model": "opus"\r\n}\r\n', "{}\n"]) {
    const w = new World(t);
    applied(w, original);
    const now = fs.readFileSync(w.settings, "utf8");
    assert.notEqual(now, original);
    assert.equal(now.includes("\r\n"), original.includes("\r\n"));
    w.cli(["undo"]);
    assert.equal(fs.readFileSync(w.settings, "utf8"), original);
  }
});

test("undo removes a settings file that did not exist before", (t) => {
  const w = new World(t);
  applied(w);
  assert.ok(fs.existsSync(w.settings));
  w.cli(["undo"]);
  assert.equal(fs.existsSync(w.settings), false);
});

test("undo keeps what the user changed or added since, and stays off", (t) => {
  const w = new World(t);
  const settings = applied(w, { model: "opus" });
  w.write(w.settings, { ...settings, skillListingMaxDescChars: 300, theme: "dark" });
  const out = w.cli(["undo"]);
  assert.match(out, /skillListingMaxDescChars: you changed it since/);
  assert.deepEqual(w.get(), { model: "opus", skillListingMaxDescChars: 300, theme: "dark" });
  w.cli(["session-start"]);
  assert.match(w.cli(["status"]), /Automatic settings: off/);
  assert.equal(w.get(w.state).lastRun > 0, true);
  assert.equal(w.get().autoCompactWindow, undefined);
});

test("a value the user or an administrator set is never overridden", (t) => {
  const user = new World(t);
  const own = { autoCompactWindow: 500_000, skillListingMaxDescChars: 1536 };
  assert.deepEqual(applied(user, own), own);
  assert.equal(user.get(user.state).hold ?? null, null, "and no compaction is held back at the user's own size");

  const perModel = new World(t);
  assert.equal(applied(perModel, { modelSettings: { "claude-opus-5-6": { autoCompactWindow: "auto" } } }).autoCompactWindow, undefined);

  const off = new World(t);
  assert.deepEqual(applied(off, { autoCompactEnabled: false }), { autoCompactEnabled: false, skillListingMaxDescChars: 150 });

  const shell = new World(t);
  shell.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "600000";
  assert.equal(applied(shell, {}).autoCompactWindow, undefined);

  const managed = new World(t);
  managed.write(path.join(managed.managed, "managed-settings.json"), { skillListingMaxDescChars: 800 });
  managed.write(path.join(managed.managed, "managed-settings.d", "10-size.json"), { autoCompactWindow: 400_000 });
  assert.deepEqual(applied(managed, { model: "opus" }), { model: "opus" });

  const broken = new World(t);
  broken.write(path.join(broken.managed, "managed-settings.json"), "{ not json");
  broken.write(broken.settings, {});
  assert.equal(broken.run(["apply"]).status, 1, "unknown administrator settings: change nothing");
  assert.deepEqual(broken.get(), {});
});

test("the percentage at which the user has chats compacted is a choice of the same size", (t) => {
  const own = { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" } };
  const w = new World(t);
  assert.deepEqual(applied(w, own), { ...own, skillListingMaxDescChars: 150 });
  assert.match(w.cli(["apply", "window"], own), /CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"\]: taken out \(you had "50"\)/);
  w.cli(["undo"], own);
  assert.deepEqual(w.get(), own);

  const shell = new World(t);
  Object.assign(shell.env, own.env);
  assert.deepEqual(applied(shell, {}), { skillListingMaxDescChars: 150 });
});

test("settings that an administrator delivers in another way than a file count as well", (t) => {
  const theirs = { autoCompactWindow: 400_000, skillListingMaxDescChars: 800 };
  const w = new World(t);
  w.write(path.join(w.claude, "remote-settings.json"), theirs); // Claude Code's copy of what comes from claude.ai
  assert.deepEqual(applied(w, { model: "opus" }), { model: "opus" });

  if (process.platform !== "darwin") return;
  const mac = new World(t);
  const profile = path.join(mac.managed, "com.anthropic.claudecode.plist");
  const keys = Object.entries(theirs).map(([key, value]) => `<key>${key}</key><integer>${value}</integer>`).join("");
  mac.write(profile, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${keys}</dict></plist>`);
  assert.deepEqual(applied(mac, { model: "opus" }), { model: "opus" });
  assert.match(mac.cli(["audit"]), /skillListingMaxDescChars: your administrator set it to 800/);
  mac.write(profile, "damaged");
  assert.match(mac.run(["apply"]).stderr, /settings of your administrator cannot be read/);
});

test("the record of what is ours does not depend on ~/.cache, which people empty and containers do not keep", (t) => {
  const w = new World(t);
  const emptied = () => fs.rmSync(path.join(w.home, ".cache"), { recursive: true, force: true });
  assert.ok(applied(w, { model: "opus" }).autoCompactWindow);
  emptied();
  w.cli(["undo"]);
  assert.deepEqual(w.get(), { model: "opus" });
  emptied();
  w.cli(["background-run"]);
  assert.deepEqual(w.get(), { model: "opus" }, "still switched off");
});

test("a value the user changes or removes is theirs from then on", (t) => {
  for (const edit of [(s) => ({ ...s, skillListingMaxDescChars: 200 }), ({ skillListingMaxDescChars, ...rest }) => rest]) {
    const w = new World(t);
    const mine = edit(applied(w, { model: "opus" }));
    w.write(w.settings, mine);
    w.cli(["apply"]);
    assert.deepEqual(w.get(), mine);
    w.write(w.settings, { ...mine, skillListingMaxDescChars: 150 }); // even when it equals our value again
    w.cli(["undo"]);
    assert.equal(w.get().skillListingMaxDescChars, 150);
  }
});

test("an answer without token counts, as some gateways log it, spoils nothing", (t) => {
  const w = new World(t);
  w.history();
  for (let c = 0; c < 28; c++) {
    const file = path.join(w.claude, "projects", "-work", `h${c}.jsonl`);
    const empty = new Chat({ id: `e${c}` }).answer({ size: 0, out: 0 });
    fs.writeFileSync(file, `${JSON.stringify(empty)}\n${fs.readFileSync(file, "utf8")}`);
  }
  w.cli(["apply"]);
  assert.ok(w.get().autoCompactWindow >= 200_000);
  assert.doesNotMatch(w.cli(["audit"]), /NaN/);
});

test("a later run adjusts its own value, and goes back to the default when that is better", (t) => {
  const w = new World(t);
  assert.ok(applied(w, { model: "opus" }).autoCompactWindow);
  fs.rmSync(path.join(w.claude, "projects"), { recursive: true });
  w.history({ chats: 60, peak: 180_000 });
  assert.match(w.cli(["apply"]), /back to the default/);
  assert.deepEqual(w.get(), { model: "opus", skillListingMaxDescChars: 150 });
});

test("settings that cannot be read exactly are never written", (t) => {
  const latin1 = Buffer.from('{ "name": "Andr\u00e9" }', "latin1");
  for (const text of ['{ "model": "opus", // mine\n}', "[1]", '{"a":1}}', '{"id":12345678901234567890}', '{"a":[1e999]}', latin1]) {
    const w = new World(t);
    fs.mkdirSync(w.claude);
    fs.writeFileSync(w.settings, text);
    assert.equal(w.run(["apply"]).status, 1);
    w.cli(["background-run"]);
    assert.deepEqual(fs.readFileSync(w.settings), Buffer.from(text));
  }
  const exact = new World(t);
  assert.equal(applied(exact, '{ "big": 9007199254740993000, "small": 1.50, "power": 1E3 }').big, 9007199254740993000);
  const w = new World(t);
  applied(w, {});
  const settings = fs.readFileSync(w.settings, "utf8");
  w.write(w.state, "{ damaged");
  assert.equal(w.run(["undo"]).status, 1, "without its record it cannot know what is its own");
  assert.equal(w.run(["apply"]).status, 1);
  assert.equal(fs.readFileSync(w.settings, "utf8"), settings);
});

test("runs that start together lose nothing and leave one record", async (t) => {
  const w = new World(t);
  w.write(w.settings, { model: "opus" });
  w.history();
  const results = await Promise.all([w.start(["apply"]), w.start(["apply", "sonnet-agents"]), w.start(["apply", "status-line"]), w.start(["apply"])]);
  assert.deepEqual(results.map((r) => r.status), [0, 0, 0, 0], results.map((r) => r.out).join("\n"));
  const settings = w.get();
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, "sonnet");
  assert.ok(settings.statusLine && settings.autoCompactWindow && settings.skillListingMaxDescChars);
  w.cli(["undo"]);
  assert.deepEqual(w.get(), { model: "opus" });
});

test("a change that another program makes at the same moment is kept", (t) => {
  // The other program saves just after kv-cache-guard made its backup, or just after it wrote its temporary file.
  for (const moment of ["copyFileSync", "writeFileSync"]) {
    const w = new World(t);
    w.write(w.settings, { model: "opus" });
    const preload = `
      const fs = require("node:fs"), save = fs.writeFileSync, real = fs.${moment};
      let once = true;
      fs.${moment} = (...args) => {
        real(...args);
        if (once && args.some((arg) => String(arg).startsWith(${JSON.stringify(`${w.settings}.`)}))) {
          once = false;
          save(${JSON.stringify(w.settings)}, JSON.stringify({ model: "opus", theme: "dark" }));
        }
      };
      require("node:module").syncBuiltinESMExports();`;
    const res = w.run(["apply"], { preload });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(w.get(), { model: "opus", theme: "dark", skillListingMaxDescChars: 150 }, moment);
    assert.equal(backups(w).length, 1);
  }
});

test("a settings file that can be copied but not replaced leaves no backup behind", (t) => {
  const w = new World(t);
  w.write(w.settings, { model: "opus" });
  const preload = `
    const fs = require("node:fs"), real = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(w.settings)}) throw Object.assign(new Error("busy"), { code: "EBUSY" }); // one file mounted in a container
      return real(from, to);
    };
    require("node:module").syncBuiltinESMExports();`;
  assert.equal(w.run(["apply"], { preload }).status, 1);
  assert.deepEqual(fs.readdirSync(w.claude).sort(), ["kv-cache-guard", "settings.json"]);
  assert.deepEqual([w.get(), w.get(w.state).changes], [{ model: "opus" }, []]);
});

/** Kills the process just before its Nth change to a file. */
const KILL = `
  const fs = require("node:fs");
  let left = Number(process.env.KILL_AT);
  for (const name of ["writeFileSync", "renameSync", "copyFileSync", "chmodSync", "mkdirSync", "rmSync"]) {
    const real = fs[name];
    fs[name] = (...args) => {
      if (--left === 0) {
        process.kill(process.pid, "SIGKILL");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      }
      return real(...args);
    };
  }
  require("node:module").syncBuiltinESMExports();`;

test("killed at any moment: the next run finishes the work, and undo restores every byte", async (t) => {
  const original = '{\n  "model": "opus"\n}\n';
  const kill = async (command, at) => {
    const w = new World(t);
    const read = () => fs.readFileSync(w.settings, "utf8");
    w.write(w.settings, original);
    if (command === "undo") await w.start(["apply"]);
    w.env.KILL_AT = String(at);
    const { status } = await w.start([command], { preload: KILL });
    const lock = path.join(path.dirname(w.state), "settings.lock");
    const before = new Date(Date.now() - 11 * 60_000); // after ten minutes, the lock of a killed run no longer counts
    if (fs.existsSync(lock)) fs.utimesSync(lock, before, before);
    if (command === "undo") await w.start(["undo"]);
    const undone = command !== "undo" || read() === original;
    await w.start(["apply"]);
    const applied = w.get().skillListingMaxDescChars === 150;
    await w.start(["undo"]);
    const others = [...fs.readdirSync(w.claude), ...fs.readdirSync(path.dirname(w.state))].filter((name) => !["settings.json", "kv-cache-guard", "state.json", ...backups(w)].includes(name));
    return { at, killed: status !== 0, undone, applied, restored: read() === original, clean: others.length === 0 };
  };
  for (const command of ["apply", "undo"]) {
    const runs = await Promise.all(Array.from({ length: 40 }, (_, i) => kill(command, i + 1)));
    const wrong = (what) => runs.filter((run) => !run[what]).map((run) => run.at);
    assert.deepEqual(wrong("undone"), [], "undo can be repeated");
    assert.deepEqual(wrong("applied"), [], `${command}: our own value is not taken for a choice of the user`);
    assert.deepEqual(wrong("restored"), [], `${command}: byte for byte`);
    assert.deepEqual(wrong("clean"), [], `${command}: no temporary file or lock is left`);
    assert.ok(runs[9].killed && !runs.at(-1).killed, `${command}: every change was tried`);
  }
});

test("backups: the oldest and the two newest stay, and files with another name are left alone", (t) => {
  const w = new World(t);
  const original = '{ "model": "opus" }\n';
  w.write(w.settings, original);
  const others = ["settings.json.kv-cache-guard-backup-mine", "settings.json.kv-cache-guard-backup-2020-01-01T000000-000Z.txt", "settings.json.backup.2020-01-01T000000-000Z", "other.json.kv-cache-guard-backup-2020-01-01T000000-000Z"];
  for (const name of others) w.write(path.join(w.claude, name), "x");
  const made = new Set();
  for (let i = 0; i < 4; i++) {
    for (const command of ["apply", "undo"]) {
      w.cli([command]);
      for (const name of backups(w)) made.add(name);
    }
  }
  const all = [...made].sort();
  assert.equal(all.length, 8);
  assert.deepEqual(backups(w).sort(), [all[0], ...all.slice(-2)]);
  assert.equal(fs.readFileSync(path.join(w.claude, all[0]), "utf8"), original);
  for (const name of others) assert.ok(fs.existsSync(path.join(w.claude, name)), name);
});

test("a symlinked settings file stays a link, and keeps its permissions", { skip: WINDOWS }, (t) => {
  const w = new World(t);
  const real = w.write(path.join(w.home, "dotfiles", "settings.json"), {});
  fs.chmodSync(real, 0o640);
  fs.mkdirSync(w.claude, { recursive: true });
  fs.symlinkSync(real, w.settings);
  w.cli(["apply"]);
  assert.equal(fs.lstatSync(w.settings).isSymbolicLink(), true);
  assert.equal(w.json(real).skillListingMaxDescChars, 150);
  assert.equal(fs.statSync(real).mode & 0o777, 0o640);
});

test("a read-only settings file is left alone: silently in the background, and audit and apply say so", async (t) => {
  const w = new World(t);
  w.history();
  w.write(w.settings, { model: "opus" });
  const freeze = () => fs.chmodSync(w.settings, 0o444);
  freeze();
  const [text, { mode }] = [fs.readFileSync(w.settings, "utf8"), fs.statSync(w.settings)];
  assert.equal(w.cli(["session-start"]), "", "it does not announce changes that it will not make");
  await until(() => w.get(w.state)?.lastRun, "the background run");
  assert.equal(w.get(w.state).message ?? null, null);
  for (const command of [["audit"], ["apply"], ["apply", "window"]]) assert.match(w.cli(command), /autoCompactWindow: ~.\.claude.settings\.json is read-only\. This plugin would choose \d+ .*make that file writable/);
  assert.match(w.cli(["apply", "sonnet-agents"]), /sonnet-agents: not changed, because .* is read-only/);
  assert.deepEqual([fs.readFileSync(w.settings, "utf8"), fs.statSync(w.settings).mode], [text, mode]);
  assert.deepEqual(fs.readdirSync(w.claude).sort(), ["kv-cache-guard", "projects", "settings.json"]);

  fs.chmodSync(w.settings, 0o644);
  w.cli(["apply"]);
  const settings = w.get();
  assert.equal(settings.skillListingMaxDescChars, 150);
  freeze();
  const undo = w.run(["undo"]);
  assert.deepEqual([undo.status, undo.stderr], [1, "kv-cache-guard: ~/.claude/settings.json is read-only, so it was left alone. Make it writable and run this again.\n".split("/").join(path.sep)]);
  assert.deepEqual(w.get(), settings);
  fs.chmodSync(w.settings, 0o644);
  w.cli(["undo"]);
  assert.equal(fs.readFileSync(w.settings, "utf8"), text, "its record was kept");
});

test("audit and apply name each setting that is left alone: why, what this plugin would choose, and how to hand it over", (t) => {
  const says = (settings, lines, { env, managed } = {}) => {
    const w = new World(t);
    w.history();
    w.write(w.settings, settings);
    if (managed) w.write(path.join(w.managed, "managed-settings.json"), managed);
    for (const command of ["audit", "apply"]) {
      const out = w.cli([command], { env });
      for (const line of lines) assert.match(out, line, command);
      assert.equal(out.split("\n").filter((line) => /- .*(would choose|would leave it)/.test(line)).length, lines.length, out);
    }
  };
  const window = "This plugin would choose \\d+ and hold each compaction back until it pays\\. ";
  const model = { "claude-opus-5-6": { autoCompactWindow: "auto" }, "claude-opus-5-5": { autoCompactWindow: 300_000 } };
  says({ autoCompactWindow: 500_000, skillListingMaxDescChars: 1536, bashOutputMaxChars: 60_000 }, [
    new RegExp(`- autoCompactWindow: you set it to 500000\\. ${window}To hand it over, run /kv-cache-guard:apply window\\n`),
    /- skillListingMaxDescChars: you set it to 1536\. This plugin would choose 150\. To hand it over, run \/kv-cache-guard:apply skills\n/,
    /- bashOutputMaxChars: you set it to 60000\. This plugin would leave it to Claude Code, whose own value suits your logs\. To hand it over, run \/kv-cache-guard:apply output-limit\n/,
  ]);
  says({ skillListingMaxDescChars: 150, modelSettings: model }, [
    /- autoCompactWindow: you set modelSettings\["claude-opus-5-6"\]\["autoCompactWindow"\] to "auto" \(and 1 more like it\)/,
    /- skillListingMaxDescChars: you set it to 150\. This plugin would choose 150 too\./,
  ]);
  says({ autoCompactWindow: 500_000 }, [
    new RegExp(`- autoCompactWindow: your administrator set it to 400000\\. ${window}Only your administrator can change that\\n`),
    /- skillListingMaxDescChars: your administrator set it to 800\./,
  ], { managed: { autoCompactWindow: 400_000, skillListingMaxDescChars: 800 } });
  says({}, [/- autoCompactWindow: your administrator switched automatic compaction off\./], { managed: { env: { DISABLE_AUTO_COMPACT: "1" } } });
  says({ autoCompactEnabled: false }, [/- autoCompactWindow: you switched automatic compaction off\. .*turn that on again/]);
  says({}, [/- autoCompactWindow: the environment variable CLAUDE_CODE_AUTO_COMPACT_WINDOW is set outside your settings\. .*remove that variable/], { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600000" } });

  const w = new World(t);
  const { autoCompactWindow, ...rest } = applied(w, {});
  assert.doesNotMatch(w.cli(["audit"]) + w.cli(["apply"]), /Left alone/, "what this plugin decides needs no explanation");
  w.write(w.settings, rest);
  assert.match(w.cli(["audit"]), /- autoCompactWindow: you took out the value that this plugin had set\. .*apply window\n/);
  w.cli(["undo"]);
  assert.match(w.cli(["audit"]), /Left alone:\n +- every setting, because you ran undo/);
  w.write(w.settings, "{ broken");
  w.write(w.state, {});
  assert.match(w.cli(["audit"]), /Left alone:\n +- every setting\. .*settings\.json is not valid JSON/);
});

test("a value of the user is handed over by name only, and undo puts it back", (t) => {
  const w = new World(t);
  const original = '{\n  "bashOutputMaxChars": 60000,\n  "autoCompactWindow": 500000,\n  "skillListingMaxDescChars": 1536,\n  "model": "opus"\n}\n';
  const { autoCompactWindow: size } = applied(new World(t), {});
  applied(w, original);
  assert.equal(fs.readFileSync(w.settings, "utf8"), original);

  assert.match(w.cli(["apply", "skills"]), /skillListingMaxDescChars = 150 \(you had 1536\)/);
  assert.deepEqual(w.get(), { ...JSON.parse(original), skillListingMaxDescChars: 150 });
  const out = w.cli(["apply", "window", "output-limit"]);
  assert.match(out, new RegExp(`autoCompactWindow = ${size} \\(you had 500000\\)`));
  assert.match(out, /bashOutputMaxChars: taken out \(you had 60000\)/);
  assert.deepEqual(w.get(), { autoCompactWindow: size, skillListingMaxDescChars: 150, model: "opus" });
  assert.ok(w.get(w.state).hold.main > 0, "compactions are timed from now on");
  assert.match(w.cli(["status"]), new RegExp(`autoCompactWindow = ${size} \\(you had 500000\\)[\\s\\S]*bashOutputMaxChars taken out \\(you had 60000\\)`));
  const changed = fs.readFileSync(w.settings, "utf8");
  assert.doesNotMatch(w.cli(["apply"]), /Left alone/);
  assert.match(w.cli(["apply", "window"]), new RegExp(`It stays ${size}: `));
  assert.equal(fs.readFileSync(w.settings, "utf8"), changed);

  assert.match(w.cli(["undo"]), /back to 60000[\s\S]*back to 500000[\s\S]*back to 1536/);
  assert.equal(fs.readFileSync(w.settings, "utf8"), original);
  assert.match(w.cli(["apply"]), /autoCompactWindow: you set it to 500000/);
  assert.equal(fs.readFileSync(w.settings, "utf8"), original, "a later apply does not remember the hand-over");
});

test("a size that the user chose per model or in env is handed over as well", (t) => {
  const original = '{\n  "env": {\n    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "600000",\n    "B": "2"\n  },\n  "modelSettings": {\n    "claude-opus-5-6": {\n      "autoCompactWindow": 300000,\n      "effortLevel": "high"\n    },\n    "claude-opus-5-5": {\n      "autoCompactWindow": "auto"\n    }\n  }\n}\n';
  const w = new World(t);
  assert.equal(applied(w, original).autoCompactWindow, undefined);
  const inSession = { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600000" } }; // Claude Code copies `env` into the environment
  assert.match(w.cli(["apply", "window"], inSession), /env\["CLAUDE_CODE_AUTO_COMPACT_WINDOW"\]: taken out \(you had "600000"\), because it wins from autoCompactWindow/);
  const { autoCompactWindow, ...rest } = w.get();
  assert.ok(autoCompactWindow >= 200_000);
  assert.deepEqual(rest, { env: { B: "2" }, modelSettings: { "claude-opus-5-6": { effortLevel: "high" }, "claude-opus-5-5": {} }, skillListingMaxDescChars: 150 });
  assert.doesNotMatch(w.cli(["apply"], inSession), /Left alone/);
  w.cli(["undo"], inSession);
  assert.equal(fs.readFileSync(w.settings, "utf8"), original);

  // Chosen again after the hand-over, for one model: that one is the user's from then on.
  w.cli(["apply", "window"]);
  const mine = w.get();
  mine.modelSettings["claude-opus-5-5"].autoCompactWindow = 400_000;
  w.write(w.settings, mine);
  assert.match(w.cli(["apply"]), /you set modelSettings\["claude-opus-5-5"\]\["autoCompactWindow"\] to 400000/);
  w.cli(["undo"]);
  assert.deepEqual(w.get(), { ...JSON.parse(original), modelSettings: { "claude-opus-5-6": { autoCompactWindow: 300_000, effortLevel: "high" }, "claude-opus-5-5": { autoCompactWindow: 400_000 } } });
});

test("handed over with little history, the user's value stays until the logs can tell", (t) => {
  const w = new World(t);
  const own = { model: "opus", autoCompactWindow: 500_000, bashOutputMaxChars: 60_000 };
  w.write(w.settings, own);
  assert.match(w.cli(["apply", "window", "output-limit"]), /autoCompactWindow: .*It stays as it is until your logs can tell/);
  assert.deepEqual(w.get(), { ...own, skillListingMaxDescChars: 150 });
  assert.equal(w.get(w.state).hold ?? null, null);
  assert.doesNotMatch(w.cli(["audit"]), /Left alone/);
  w.history();
  w.write(w.state, { ...w.get(w.state), lastRun: 0, lastTry: 1 });
  w.cli(["background-run"]);
  const { autoCompactWindow, bashOutputMaxChars } = w.get();
  assert.ok(autoCompactWindow >= 200_000 && autoCompactWindow !== 500_000);
  assert.equal(bashOutputMaxChars, undefined);
  assert.match(w.get(w.state).message, /autoCompactWindow = \d+ \(you had 500000\)/);
  w.cli(["undo"]);
  assert.deepEqual(w.get(), own);

  w.cli(["apply", "window"]);
  w.write(w.settings, { ...w.get(), autoCompactWindow: 450_000 });
  w.cli(["apply"]);
  assert.equal(w.get().autoCompactWindow, 450_000, "changed again: the user's again");
});

test("what an administrator or the shell decides cannot be handed over", (t) => {
  const w = new World(t);
  const own = { autoCompactWindow: 500_000, skillListingMaxDescChars: 1536 };
  applied(w, own);
  assert.match(w.cli(["apply", "window"], { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600000" } }), /^Nothing was changed\.\nLeft alone:\n- autoCompactWindow: the environment variable/);
  w.write(path.join(w.managed, "managed-settings.json"), { autoCompactWindow: 400_000, skillListingMaxDescChars: 800 });
  assert.match(w.cli(["apply", "window", "skills"]), /^Nothing was changed\.\nLeft alone:\n- autoCompactWindow: your administrator set it to 400000[\s\S]*Only your administrator/);
  assert.deepEqual(w.get(), own);
  assert.deepEqual(w.get(w.state).changes, []);
});

test("choices are applied by name only, with their trade-off", (t) => {
  const w = new World(t);
  w.write(w.settings, { effortLevel: "xhigh", modelSettings: { "claude-opus-5-6": { effortLevel: "xhigh" }, "claude-opus-5-5": { effortLevel: "medium" } }, deniedMcpServers: [{ serverName: "claude.ai Old" }] });
  const chat = new Chat({ id: "m" });
  // Two special characters in a row look like the end of a server's name in the names of its tools.
  const used = { "claude.ai Used": "mcp__claude_ai_Used__send", "claude.ai Sales & Marketing": "mcp__claude_ai_Sales___Marketing__send", "claude.ai Jira (EU)": "mcp__claude_ai_Jira_EU__find" };
  const names = ["claude.ai Slack", "claude.ai Old", ...Object.keys(used)];
  chat.attach({ type: "mcp_instructions_delta", addedNames: names, addedBlocks: names });
  chat.attach({ type: "deferred_tools_delta", addedNames: Object.values(used), addedLines: Object.values(used) });
  chat.answer({ size: 30_000, tools: Object.values(used).map((name) => ({ name, input: {} })) });
  w.log("m.jsonl", chat.rows);
  const before = w.get();
  assert.match(w.cli(["apply"]), /Off unless you ask.*sonnet-agents.*block-connectors \(1 not used in the last 30 days\)/);
  assert.deepEqual(w.get(), { ...before, skillListingMaxDescChars: 150 });

  const out = w.cli(["apply", "sonnet-agents", "block-connectors", "effort-high"]);
  assert.match(out, /weaker than Opus[\s\S]*Explore and Plan/);
  assert.match(out, /did not use in the last 30 days stay off: claude\.ai Slack\./);
  assert.match(out, /1\.4 points above high/);
  assert.deepEqual(w.get(), {
    ...before,
    effortLevel: "high",
    modelSettings: { "claude-opus-5-6": { effortLevel: "high" }, "claude-opus-5-5": { effortLevel: "medium" } },
    deniedMcpServers: [{ serverName: "claude.ai Old" }, { serverName: "claude.ai Slack" }],
    skillListingMaxDescChars: 150,
    env: { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" },
  });

  // The user unblocks it: it stays unblocked, also after undo.
  w.write(w.settings, { ...w.get(), deniedMcpServers: [{ serverName: "claude.ai Old" }] });
  w.cli(["apply"]);
  assert.deepEqual(w.get().deniedMcpServers, [{ serverName: "claude.ai Old" }]);
  w.cli(["undo"]);
  assert.deepEqual(w.get(), before);
  assert.equal(w.run(["apply", "everything"]).status, 1);

  // The session in which undo ran still has our value in its environment, and it is not the user's.
  assert.match(w.cli(["apply", "sonnet-agents"], { env: { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" } }), /subagents run on Sonnet/);
  assert.equal(w.get().env.CLAUDE_CODE_SUBAGENT_MODEL, "sonnet");
  w.cli(["undo"]);
  assert.match(w.cli(["apply", "sonnet-agents"], { env: { CLAUDE_CODE_SUBAGENT_MODEL: "opus" } }), /not changed, because the environment variable/);
});

test("an existing status line is never replaced; ours follows the plugin when it moves", (t) => {
  const w = new World(t);
  w.write(w.settings, { statusLine: { type: "command", command: "mine" } });
  assert.match(w.cli(["apply", "status-line"]), /status-line: not changed/);
  assert.equal(w.get().statusLine.command, "mine");

  const v = new World(t);
  v.cli(["apply", "status-line"]);
  const moved = (file) => v.write(file, fs.readFileSync(file, "utf8").split("/adapters/").join("/old/adapters/"));
  const right = v.get().statusLine.command;
  moved(v.settings);
  moved(v.state);
  assert.notEqual(v.get().statusLine.command, right);
  v.cli(["session-start"]);
  assert.equal(v.get().statusLine.command, right);

  moved(v.settings);
  moved(v.state);
  fs.mkdirSync(path.join(path.dirname(v.state), "settings.lock"));
  const start = Date.now();
  v.cli(["session-start"]);
  assert.ok(Date.now() - start < 5_000, "a lock that a killed run left behind does not hold up the session");
});

test("the status line works wherever the plugin lies", { skip: WINDOWS }, (t) => {
  const w = new World(t);
  const copy = path.join(w.home, "it's $HOME `date` \"x\"");
  for (const part of ["adapters", "src", "package.json"]) fs.cpSync(path.join(ROOT, part), path.join(copy, part), { recursive: true });
  const res = spawnSync(process.execPath, [path.join(copy, "adapters", "cli.mjs"), "apply", "status-line"], { env: w.env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const line = spawnSync("/bin/sh", ["-c", w.get().statusLine.command], { env: w.env, input: "{}", encoding: "utf8" });
  assert.deepEqual([line.stdout.trim(), line.stderr], ["cache: no answer yet", ""]);
});

test("the status line shows size, time left and rebuild cost", (t) => {
  const w = new World(t);
  const chat = new Chat({ id: "m", at: Date.now() - 20 * 60_000 - 5_000 });
  chat.answer({ size: 100_000 });
  chat.answer({ size: 100_000 }); // wrote nothing, so the lifetime comes from the answer before
  const transcript = w.log("m.jsonl", chat.rows);
  const show = () => w.cli(["claude-status"], { input: JSON.stringify({ transcript_path: transcript }) }).trim();
  assert.equal(show(), "context 100k · cache 39 min left · rebuild ~$0.80 at list price");
  chat.answer({ size: 120_000, hour: false, after: 0 });
  w.log("m.jsonl", chat.rows);
  assert.match(show(), /cache expired/);
  assert.equal(w.cli(["claude-status"], { input: "{}" }).trim(), "cache: no answer yet");
});

/**
 * A running chat that is asked about a compaction, in a home where the plugin chose the size. Its last answer is just
 * past the limit, or with `early` just below, where Claude Code asks because it wants to write the summary in advance.
 */
function running(t, { step = 10_000, sub = false, early = false } = {}) {
  const w = new World(t);
  const limit = applied(w, { model: "opus" }).autoCompactWindow - 33_000;
  const chat = new Chat({ id: "now", sub, at: Date.now() - 20 * 60_000 });
  for (let size = 40_000; size < limit + (early ? 0 : step); size += step) chat.answer({ size });
  const input = { session_id: "s1", transcript_path: w.log("now.jsonl", sub ? [] : chat.rows), cwd: w.work, hook_event_name: "PreCompact", trigger: "auto", custom_instructions: null };
  if (sub) Object.assign(input, { agent_id: "a1", agent_type: "general-purpose" });
  const save = () => (sub ? w.agent("a1", chat.rows, undefined, "now") : w.log("now.jsonl", chat.rows));
  save();
  const ask = (extra = {}, env = {}) => {
    const res = w.run(["pre-compact"], { input: JSON.stringify({ ...input, ...extra }), env });
    assert.deepEqual([res.status, res.stderr], [0, ""]);
    return res.stdout === "" ? "compact" : JSON.parse(res.stdout).decision;
  };
  const next = () => {
    chat.answer({ size: chat.size + step });
    save();
  };
  return { w, ask, next, chat, input };
}

test("before a compaction: held back until it pays, in main chats and subagents, and never past the default limit", (t) => {
  const release = (options) => {
    const { ask, next, chat } = running(t, options);
    let held = 0;
    for (; ask() === "block"; next()) held++;
    return { held, size: chat.size };
  };
  for (const sub of [false, true]) {
    const { held, size } = release({ sub, step: 4_000 });
    assert.ok(held >= 2 && size < LIMIT, `held back ${held} times, until ${size}`);
  }
  const fast = release({ step: 10_000 });
  assert.ok(fast.size >= LIMIT && fast.size < LIMIT + 10_000, `a fast chat goes on until Claude Code's own limit, not ${fast.size}`);
  assert.equal(release({ step: 500 }).held, 0, "a slow chat has paid for it already");
});

test("before a compaction: no summary is written in advance, unless somebody asked for that", (t) => {
  const early = (options) => running(t, { step: 500, early: true, ...options });
  assert.equal(early({ sub: true }).ask(), "block");
  const { ask, next } = early();
  assert.equal(ask(), "block", "although this chat has paid for a summary already");
  next();
  assert.equal(ask(), "compact", "at the limit that counts");
  for (const place of [["home", ".claude", "settings.json"], ["work", ".claude", "settings.json"], ["managed", "managed-settings.json"]]) {
    const { w, ask } = early();
    const file = path.join(w[place[0]], ...place.slice(1));
    w.write(file, { ...w.get(file), precomputeCompactionEnabled: true });
    assert.equal(ask(), "compact", place.join("/"));
  }
});

test("once the hook is on, the logs no longer show what it prevents, and that does not switch it off", (t) => {
  const w = new World(t);
  const compact = (ahead, size) => {
    for (let c = 0; c < 12; c++) {
      const chat = new Chat({ id: `k${c}` });
      chat.answer({ size: 300_000 });
      chat.compact({ ahead });
      chat.answer({ size, cached: 0 });
      w.log(`k${c}.jsonl`, chat.rows);
    }
  };
  compact(true, 105_000);
  applied(w, { model: "opus" });
  const { hold } = w.get(w.state);
  assert.deepEqual(hold, { main: 85_000, sub: 75_000, ahead: true });
  assert.match(w.cli(["audit"]), /if a summary restarts a chat at 115k tokens\n.*held back until they pay .*restarts it at 85k/);
  compact(false, 60_000);
  w.cli(["apply"]);
  assert.deepEqual(w.get(w.state).hold, { main: 70_000, sub: 75_000, ahead: true });
  assert.match(w.cli(["audit"]), /if a summary restarts a chat at 120k tokens\n.*restarts it at 70k/);
});

test("before a compaction: asked twice without an answer in between, the second one goes ahead", (t) => {
  const { ask, next } = running(t);
  assert.equal(ask(), "block");
  assert.equal(ask(), "compact", "the request failed, perhaps because the chat is too long");
  assert.equal(ask({ session_id: "s2" }), "block", "chats do not influence each other");
  next();
  assert.equal(ask(), "block");
});

test("before a compaction: another choice of the user, the project or the administrator lets it go ahead", (t) => {
  const { w, ask, next } = running(t);
  const settings = w.get();
  const project = path.join(w.work, ".claude", "settings.json");
  const asks = (what, expected, env) => {
    next();
    assert.equal(ask({}, env), expected, what);
  };
  asks("nothing else is set", "block");
  for (const other of [{ autoCompactWindow: 200_000 }, { autoCompactEnabled: false }, { modelSettings: { "claude-opus-5-6": { autoCompactWindow: 300_000 } } }]) {
    w.write(w.settings, { ...settings, ...other });
    asks(`the user set ${JSON.stringify(other)}`, "compact");
    w.write(w.settings, settings);
    w.write(project, other);
    asks(`the project sets ${JSON.stringify(other)}`, "compact");
    fs.rmSync(project);
  }
  w.write(project, "{ broken");
  asks("project settings that cannot be read", "compact");
  w.write(project, { model: "opus" });
  asks("a project with other settings", "block");
  asks("a session in the home folder, where both files are the same", "block", { CLAUDE_PROJECT_DIR: w.home });
  asks("set in the shell", "compact", { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" });
  for (const theirs of [{ autoCompactWindow: 300_000 }, { modelSettings: { "claude-opus-5-6": { autoCompactWindow: 300_000 } } }]) {
    w.write(w.settings, { ...settings, modelSettings: { "claude-opus-5-6": { effortLevel: "high" } } }); // as /effort writes it
    w.write(path.join(w.managed, "managed-settings.json"), theirs);
    asks(`the administrator set ${JSON.stringify(theirs)}`, "compact");
  }
  w.write(w.settings, settings);
  fs.rmSync(w.managed, { recursive: true });
  asks("all of that is gone again", "block");
  w.cli(["undo"]);
  asks("after undo", "compact");
  assert.deepEqual(w.get(), { model: "opus" }, "and no size stays behind");
});

test("before a compaction: after /model, and when the cache is about to expire, it is let go", (t) => {
  const { w, ask, next, chat } = running(t);
  const save = () => w.log("now.jsonl", chat.rows);
  chat.user("<command-name>/model</command-name>\n<command-args>haiku</command-args>");
  save();
  assert.equal(ask(), "compact", "the next model may have a smaller window");
  next();
  assert.equal(ask(), "block");
  for (const [minutes, expected] of [[43, "block"], [47, "compact"]]) {
    chat.at = Date.now() - minutes * 60_000 - 2_000;
    next();
    assert.equal(ask(), expected, `${minutes} minutes ago`);
  }
});

test("before a compaction: an agent whose definition may have a window of its own is let go", (t) => {
  for (const sub of [true, false]) { // a main chat has a type when it was started with --agent
    const { ask, next } = running(t, { sub });
    assert.equal(ask({ agent_type: "my-reviewer" }), "compact");
    next();
    assert.equal(ask({ agent_type: "Explore" }), "block");
  }
});

test("before a compaction: errors and a missing record are silent and let it go ahead", (t) => {
  const { w, ask, next } = running(t);
  for (const input of ["", "not json", "{}", '{"trigger":"auto"}', '{"trigger":"auto","transcript_path":"/nowhere/x.jsonl"}', '{"trigger":"manual"}']) {
    const res = w.run(["pre-compact"], { input });
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, "", ""], input);
  }
  assert.equal(ask(), "block");
  const state = fs.readFileSync(w.state, "utf8");
  for (const damaged of ["{ damaged", "{}", JSON.stringify({ ...JSON.parse(state), hold: { main: 0 } })]) {
    next();
    w.write(w.state, damaged);
    assert.equal(ask(), "compact", damaged.slice(0, 20));
  }
  fs.rmSync(w.state);
  next();
  assert.equal(ask(), "compact");
});

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await wait(50);
  }
  assert.fail(`timed out: ${what}`);
}

test("automatic: a session start returns at once, measures in the background and reports once", async (t) => {
  const w = new World(t);
  w.write(w.settings, { model: "opus" });
  w.history();
  const [first, second] = (await Promise.all([w.start(["session-start"]), w.start(["session-start"])])).map((r) => r.out);
  assert.match(first + second, /reading your Claude Code logs/);
  await until(() => w.get(w.state)?.message, "the background run");
  assert.ok(w.get().autoCompactWindow);

  const messages = (await Promise.all([1, 2, 3].map(() => w.start(["session-start"])))).map((r) => r.out).filter(Boolean);
  assert.equal(messages.length, 1, "one session tells it");
  const { systemMessage } = JSON.parse(messages[0]);
  for (const part of [/autoCompactWindow = \d+/, /skillListingMaxDescChars = 150/, /\/kv-cache-guard:undo/, /kv-cache-guard:light/, /sonnet-agents/]) assert.match(systemMessage, part);
  assert.ok(systemMessage.length < 10_000);

  assert.equal(w.cli(["session-start"]), "", "nothing to say, nothing due");
  const { lastRun } = w.get(w.state);
  w.write(w.state, { ...w.get(w.state), lastRun: Date.now() - 8 * 86_400_000, lastTry: Date.now() - 8 * 86_400_000 });
  assert.equal(w.cli(["session-start"]), "", "a later run is silent when nothing changes");
  await until(() => w.get(w.state).lastRun >= lastRun, "the weekly run");
  assert.equal(w.get(w.state).message ?? null, null);
  assert.deepEqual(fs.readdirSync(path.dirname(w.state)), ["state.json"], "no lock or temporary file stays behind");
  assert.ok(w.get(w.state).hold.main > 0, "compactions can be held back from now on");
});

test("automatic: what changed is told where somebody reads it, not in a run of claude -p", async (t) => {
  const w = new World(t);
  w.write(w.settings, { model: "opus" });
  const start = (entrypoint) => w.cli(["session-start"], { env: { CLAUDE_CODE_ENTRYPOINT: entrypoint } });
  assert.equal(start("sdk-cli"), "");
  await until(() => w.get(w.state)?.message, "the background run, which goes on as always");
  assert.equal(start("sdk-ts"), "");
  assert.match(start("cli"), /skillListingMaxDescChars = 150/);
  assert.equal(start("cli"), "");
});

test("automatic: the first message comes once, and not when that cannot be recorded", { skip: WINDOWS || process.getuid() === 0 }, async (t) => {
  const root = new World(t);
  root.write(root.settings, { model: "opus" });
  fs.chmodSync(root.claude, 0o500); // as for a folder that belongs to root
  assert.equal(root.cli(["session-start"]), "");
  await wait(300); // the background run can do nothing either
  fs.chmodSync(root.claude, 0o700);
  assert.deepEqual([root.get(), fs.readdirSync(root.claude)], [{ model: "opus" }, ["settings.json"]]);

  const w = new World(t);
  w.write(w.settings, "{ broken");
  assert.match(w.cli(["session-start"]), /reading your Claude Code logs/);
  await until(() => w.get(w.state)?.lastTry, "the failing run");
  w.write(w.state, { ...w.get(w.state), lastTry: undefined });
  assert.equal(w.cli(["session-start"]), "");
});

test("automatic: failures are silent and tried again a day later, not at every start", async (t) => {
  const w = new World(t);
  w.write(w.settings, "{ broken");
  assert.match(w.cli(["session-start"]), /systemMessage/);
  await until(() => w.get(w.state)?.lastTry, "the failing run");
  await wait(200);
  assert.equal(w.get(w.state).lastRun, undefined);
  const { lastTry } = w.get(w.state);
  assert.equal(w.cli(["session-start"]), "");
  await wait(300);
  assert.equal(w.get(w.state).lastTry, lastTry);
  assert.equal(fs.readFileSync(w.settings, "utf8"), "{ broken");
});

test("a clock that was years ahead for a while stops nothing", async (t) => {
  const { w, ask, next, chat } = running(t);
  const locks = path.dirname(w.state);
  const later = Date.now() + 1_000 * 86_400_000;
  const runs = (what) => {
    w.cli(["background-run"]);
    assert.ok(w.get(w.state).lastRun > Date.now() - 60_000 && w.get(w.state).lastRun <= Date.now(), what);
  };
  w.write(w.state, { ...w.get(w.state), lastRun: later, lastTry: later, appliedAt: later });
  runs("the last run seems to be in the future");
  assert.ok(w.get(w.state).appliedAt <= Date.now(), "or before and after could not be compared for years");

  w.write(w.state, { ...w.get(w.state), lastRun: 0, lastTry: 0 });
  fs.mkdirSync(path.join(locks, "measure.lock"));
  fs.utimesSync(path.join(locks, "measure.lock"), new Date(later), new Date(later));
  runs("the lock of a killed run seems to be in the future");

  const { keepNewest } = await import(pathToFileURL(path.join(ROOT, "src", "config-file.mjs")).href);
  const dir = path.join(w.home, "marks");
  for (const [name, at] of [["wrong", later], ["old", Date.now() - 60_000], ["new", Date.now()]]) fs.utimesSync(w.write(path.join(dir, name), ""), new Date(at), new Date(at));
  keepNewest(dir, 1);
  assert.deepEqual(fs.readdirSync(dir), ["new"]);

  next();
  assert.equal(ask(), "block");
  chat.at = later;
  next();
  assert.equal(ask(), "compact", "nobody knows how long ago the last answer was");
  const input = JSON.stringify({ transcript_path: path.join(w.claude, "projects", "-work", "now.jsonl") });
  assert.match(w.cli(["claude-status"], { input }), /cache (59|60) min left/);
  assert.match(w.cli(["audit"]), / responses over [34] days/);
});

test("an undo during a background run wins", (t) => {
  const w = new World(t);
  w.write(w.settings, {});
  w.cli(["undo"]);
  w.cli(["background-run"]);
  assert.deepEqual(w.get(), {});
});

test("CLAUDE_CONFIG_DIR is respected, with its own record", (t) => {
  const w = new World(t);
  w.write(w.settings, {});
  const other = path.join(w.home, "work account");
  w.cli(["apply"], { env: { CLAUDE_CONFIG_DIR: other } });
  assert.deepEqual(w.get(), {});
  assert.equal(w.json(path.join(other, "settings.json")).skillListingMaxDescChars, 150);
  w.cli(["undo"]);
  assert.equal(w.json(path.join(other, "settings.json")).skillListingMaxDescChars, 150, "undo of one account leaves the other alone");
});

test("what is kept on disk holds no names, text or paths", (t) => {
  const w = new World(t);
  const chat = new Chat({ id: "m" });
  chat.attach({ type: "skill_listing", content: "- my-private-skill: text", names: ["my-private-skill"] });
  chat.user("private prompt");
  chat.answer({ size: 30_000 });
  w.log("private.jsonl", chat.rows);
  w.history();
  w.cli(["apply"]);
  const state = fs.readFileSync(w.state, "utf8");
  assert.doesNotMatch(state, /private|work/);
  assert.equal(w.get(w.state).before.n > 2000, true);
  if (!WINDOWS) assert.equal(fs.statSync(w.state).mode & 0o777, 0o600);
  assert.match(w.cli(["compare"]), /Too early to judge/);
});

/** The shells Claude Code runs hook commands with: sh, and on Windows Git Bash or else PowerShell. */
const SHELLS = WINDOWS
  ? [
      { file: path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe"), args: ["-c"], root: "${CLAUDE_PLUGIN_ROOT}" },
      { file: path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args: ["-NoProfile", "-Command"], root: "${env:CLAUDE_PLUGIN_ROOT}" },
    ].filter(({ file }) => fs.existsSync(file))
  : [{ file: "/bin/sh", args: ["-c"], root: "${CLAUDE_PLUGIN_ROOT}" }];

for (const shell of SHELLS) {
  test(`the hook commands work, and are silent without Node, in ${path.basename(shell.file)}`, (t) => {
    const { w, input } = running(t);
    const { hooks } = w.json(path.join(ROOT, "hooks", "hooks.json"));
    const run = (event, PATH) => {
      const line = hooks[event][0].hooks[0].command.split("${CLAUDE_PLUGIN_ROOT}").join(shell.root);
      return spawnSync(shell.file, [...shell.args, line], { input: JSON.stringify(input), env: { ...w.env, PATH, CLAUDE_PLUGIN_ROOT: ROOT }, encoding: "utf8" });
    };
    const empty = path.join(w.home, "empty");
    fs.mkdirSync(empty);
    for (const event of Object.keys(hooks)) {
      const missing = run(event, empty);
      assert.deepEqual([missing.status, missing.stdout], [0, ""], `${event}: ${missing.stderr}`);
    }
    const before = run("PreCompact", w.env.PATH);
    assert.deepEqual([before.status, JSON.parse(before.stdout).decision], [0, "block"]);
    fs.rmSync(w.state);
    const start = run("SessionStart", w.env.PATH);
    assert.equal(start.status, 0);
    assert.match(JSON.parse(start.stdout).systemMessage, /kv-cache-guard/);
  });
}

test("leftovers of version 1 are named, not changed", (t) => {
  const w = new World(t);
  const old = { autoCompactWindow: 85_000, modelSettings: { "claude-opus-5-6": { autoCompactWindow: 90_000 } }, env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "2" }, skillListingMaxDescChars: 100 };
  w.write(w.settings, old);
  w.write(path.join(w.home, ".cache", "kv-cache-guard", "sessions", "s1.json"), "{}");
  w.cli(["background-run"]);
  assert.deepEqual(w.get(), old);
  assert.equal(fs.existsSync(path.join(w.home, ".cache", "kv-cache-guard", "sessions")), false);
  const { systemMessage } = JSON.parse(w.cli(["session-start"]));
  for (const part of [/autoCompactWindow is 85000/, /claude-opus-5-6/, /CONCURRENT_SUBAGENTS is 2/]) assert.match(systemMessage, part);
});
