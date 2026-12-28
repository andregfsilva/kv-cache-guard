import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { ROOT, WINDOWS, World } from "./helpers.mjs";

const SETTINGS = { model: "opus", env: { KEEP: "1" }, permissions: { deny: ["Read(.env)"] } };
const ROOT_SLASH = ROOT.split("\\").join("/");

function machine(t, settings = SETTINGS) {
  const w = new World(t);
  w.calls = w.stubClaude();
  w.write(w.settings, settings);
  w.agy = w.write(path.join(w.home, ".gemini", "config", "config.json"), { plugins: { swarm: { enabled: true } } });
  w.agyLink = path.join(w.home, ".gemini", "config", "plugins", "kv-cache-guard");
  w.pi = w.write(path.join(w.home, ".pi", "agent", "settings.json"), { packages: ["npm:other"], images: { autoResize: false } });
  w.markets = path.join(w.claude, "plugins", "known_marketplaces.json");
  return w;
}

/** Files under the home folder, without backups and what the stand-in for `claude` writes itself. */
const files = (w) => Object.fromEntries(Object.entries(w.tree()).filter(([file, text]) => text !== "dir" && !["backup", "claude-calls", "known_marketplaces"].some((part) => file.includes(part)) && !file.startsWith("bin")));
const backups = (file) => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.kv-cache-guard-backup-`));

test("installs through Claude Code's own commands, applies the automatic settings and registers Pi", (t) => {
  const w = machine(t);
  const res = w.install();
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(w.calls(), [`plugin marketplace add ${ROOT}`, "plugin install kv-cache-guard@kv-cache-guard"]);
  assert.deepEqual(w.get(), { ...SETTINGS, skillListingMaxDescChars: 150 });
  assert.match(res.stdout, /skillListingMaxDescChars = 150/);
  assert.match(res.stdout, /Off unless you ask.*sonnet-agents/, "nobody can answer here, so the choice is mentioned once and stays off");
  assert.deepEqual(w.get(w.pi), { packages: ["npm:other", ROOT_SLASH], images: { autoResize: false } });
  assert.deepEqual(w.get(w.agy), { plugins: { swarm: { enabled: true } } }, "Antigravity only when asked");
  assert.equal(w.cli(["session-start"]), "", "the first session has nothing left to do");
});

test("Antigravity is added on request", (t) => {
  const w = machine(t);
  assert.equal(w.install("--with-antigravity").status, 0);
  assert.deepEqual(w.get(w.agy).plugins, { swarm: { enabled: true }, "kv-cache-guard": { enabled: true } });
  assert.equal(fs.realpathSync(w.agyLink), fs.realpathSync(ROOT));
  const { matcher, hooks } = w.json(path.join(ROOT, "hooks.json"))["kv-cache-guard"].PreToolUse[0];
  assert.equal(matcher, "read_file");
  const out = spawnSync(hooks[0].command, { shell: true, cwd: w.agyLink, env: w.env, input: "{}", encoding: "utf8" });
  assert.deepEqual(JSON.parse(out.stdout), { decision: "allow" });
});

test("--dry-run writes nothing at all", (t) => {
  const w = machine(t);
  const before = w.tree();
  const res = w.install("--dry-run", "--with-antigravity");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /would run: claude plugin marketplace add/);
  assert.match(res.stdout, /skillListingMaxDescChars = 150/);
  assert.deepEqual(w.tree(), before);
  w.install("--with-antigravity");
  const installed = w.tree();
  const undo = w.install("--dry-run", "--uninstall");
  assert.match(undo.stdout, /would take back skillListingMaxDescChars/);
  assert.deepEqual(w.tree(), installed);
});

test("every changed file is backed up first, and a second run changes nothing", (t) => {
  const w = machine(t);
  const originals = [w.settings, w.agy, w.pi].map((file) => [file, fs.readFileSync(file, "utf8")]);
  w.install("--with-antigravity");
  for (const [file, text] of originals) {
    const [name, ...more] = backups(file);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), name), "utf8"), text);
    assert.deepEqual(more, []);
  }
  const once = files(w);
  assert.equal(w.install("--with-antigravity").status, 0);
  const twice = files(w);
  const state = path.relative(w.home, w.state); // holds the time of the last run
  for (const tree of [once, twice]) delete tree[state];
  assert.deepEqual(twice, once);
  for (const [file] of originals) assert.equal(backups(file).length, 1, "nothing changed, so no new backup");
});

test("--uninstall puts every file back and leaves only backups", (t) => {
  const w = machine(t);
  const before = files(w);
  w.install("--with-antigravity");
  w.cli(["apply", "sonnet-agents", "status-line"]);
  const res = w.install("--uninstall");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(w.calls().at(-1), "plugin marketplace remove kv-cache-guard");
  assert.deepEqual(files(w), before);
});

test("--uninstall is final: the plugin does not start again while Claude Code still has it", async (t) => {
  // Without the claude command, the user removes the plugin in Claude Code, and that starts a session.
  const w = machine(t);
  w.install();
  fs.rmSync(w.bin, { recursive: true });
  assert.match(w.install("--uninstall").stdout, /\/plugin marketplace remove kv-cache-guard[\s\S]*Uninstalled\. .*kv-cache-guard stays/);
  assert.equal(w.cli(["session-start"]), "");
  w.cli(["background-run"]);
  assert.deepEqual(w.get(), SETTINGS);

  // A background run is measuring at that moment. It waits here until the uninstall is done.
  const busy = machine(t);
  busy.write(busy.settings, SETTINGS);
  const flag = path.join(busy.home, "flag");
  const preload = `
    const fs = require("node:fs"), real = fs.readdirSync;
    fs.readdirSync = (dir, ...rest) => {
      if (String(dir).endsWith("projects")) {
        fs.writeFileSync(${JSON.stringify(flag)}, "");
        for (let i = 0; i < 400 && fs.existsSync(${JSON.stringify(flag)}); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      return real(dir, ...rest);
    };
    require("node:module").syncBuiltinESMExports();`;
  const run = busy.start(["background-run"], { preload });
  for (let i = 0; i < 500 && !fs.existsSync(flag); i++) await wait(20);
  assert.equal(busy.install("--uninstall").status, 0);
  fs.rmSync(flag);
  assert.equal((await run).status, 0);
  assert.deepEqual(busy.get(), SETTINGS);

  // A session that was open during the uninstall keeps the hooks, and runs them when a chat is resumed in it.
  const open = machine(t);
  const copy = path.join(open.claude, "plugins", "cache", "kv-cache-guard", "kv-cache-guard", "2.0.0");
  for (const part of ["adapters", "src", "package.json"]) fs.cpSync(path.join(ROOT, part), path.join(copy, part), { recursive: true });
  const hook = (name) => spawnSync(process.execPath, [path.join(copy, "adapters", "cli.mjs"), name], { env: open.env, encoding: "utf8" });
  open.install();
  const mark = open.write(path.join(copy, ".orphaned_at"), String(Date.now())); // Claude Code does this
  assert.equal(open.install("--uninstall").status, 0);
  assert.deepEqual(["session-start", "background-run"].map((name) => hook(name).stdout), ["", ""]);
  assert.deepEqual([open.get(), open.get(open.state)], [SETTINGS, undefined]);
  fs.rmSync(mark); // installed again
  hook("background-run");
  assert.notDeepEqual(open.get(), SETTINGS);
});

test("an uninstall that was cut off at its last step can be finished at once", (t) => {
  const w = machine(t);
  w.install();
  const kill = w.write(path.join(w.home, "kill.cjs"), `
    const fs = require("node:fs"), real = fs.rmSync;
    fs.rmSync = (file, ...rest) => (String(file).endsWith("state.json") ? process.kill(process.pid, "SIGKILL") : real(file, ...rest));`);
  w.env.NODE_OPTIONS = `--require ${JSON.stringify(kill)}`;
  assert.notEqual(w.install("--uninstall").status, 0);
  assert.equal(w.get(w.state).off, true);
  delete w.env.NODE_OPTIONS;
  const lock = path.join(path.dirname(w.state), "measure.lock"); // of a measurement that was cut off
  const earlier = new Date(Date.now() - 11 * 60_000);
  fs.mkdirSync(lock);
  fs.utimesSync(lock, earlier, earlier);
  assert.match(w.install("--uninstall").stdout, /Uninstalled\.\s*$/);
  assert.equal(fs.existsSync(path.dirname(w.state)), false);
});

test("--uninstall forgets the settings it took back, also when the file of another program is damaged", (t) => {
  const damaged = (name) => `{ "${name}": {}, // comment\n}`;
  const after = (file, text) => {
    const w = machine(t);
    w.install();
    fs.rmSync(w.bin, { recursive: true }); // no claude command
    for (const name of ["known_marketplaces.json", "installed_plugins.json"]) fs.rmSync(path.join(w.claude, "plugins", name), { force: true });
    w.write(file(w), text);
    assert.equal(w.install("--uninstall").status, file(w).endsWith("installed_plugins.json") ? 0 : 1);
    return { w, record: w.get(w.state) };
  };
  const marketplaces = (w) => path.join(w.claude, "plugins", "known_marketplaces.json");
  const installed = (w) => path.join(w.claude, "plugins", "installed_plugins.json");
  for (const file of [(w) => w.pi, marketplaces, installed]) {
    const { w, record } = after(file, damaged("other"));
    assert.deepEqual(w.get(), SETTINGS);
    assert.equal(record, undefined, file(w));
    assert.equal(fs.existsSync(path.dirname(w.state)), false);
  }
  for (const file of [marketplaces, installed]) assert.equal(after(file, damaged("kv-cache-guard")).record.off, true, "Claude Code may still have the plugin");
  const { w, record } = after((w) => w.settings, damaged("model"));
  assert.equal(record.changes.length, 1, "nothing was taken back, so the record is still needed");

  // An uninstall that was cut off while saving: only the settings can tell whether they were taken back.
  const unsettled = { ...record, changes: [], off: true, rollback: record };
  w.write(w.state, unsettled);
  assert.equal(w.install("--uninstall").status, 1);
  assert.deepEqual(w.get(w.state), unsettled);
});

test("--uninstall keeps what the user changed since", (t) => {
  const w = machine(t);
  w.install();
  w.write(w.settings, { ...w.get(), skillListingMaxDescChars: 400, theme: "dark" });
  w.write(w.pi, { ...w.get(w.pi), theme: "light" });
  assert.match(w.install("--uninstall").stdout, /skillListingMaxDescChars: you changed it since/);
  assert.deepEqual(w.get(), { ...SETTINGS, skillListingMaxDescChars: 400, theme: "dark" });
  assert.deepEqual(w.get(w.pi), { packages: ["npm:other"], images: { autoResize: false }, theme: "light" });
});

test("settings that cannot be parsed stop the Claude Code part before it starts; the others go on", (t) => {
  const broken = '{"model":"opus", // comment\n}';
  const w = machine(t, broken);
  const res = w.install();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /settings\.json is not valid JSON/);
  assert.equal(fs.readFileSync(w.settings, "utf8"), broken);
  assert.deepEqual(w.calls(), [], "nothing half-installed");
  assert.equal(w.get(w.pi).packages.length, 2);

  w.write(w.pi, broken);
  assert.equal(w.install("--uninstall").status, 1);
  assert.equal(fs.readFileSync(w.settings, "utf8"), broken);
  assert.equal(fs.readFileSync(w.pi, "utf8"), broken);
});

test("symlinked settings files stay links", { skip: WINDOWS }, (t) => {
  const w = machine(t);
  for (const file of [w.settings, w.pi]) {
    const real = path.join(w.home, "dotfiles", path.basename(path.dirname(file)), "settings.json");
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.renameSync(file, real);
    fs.symlinkSync(real, file);
  }
  assert.equal(w.install().status, 0);
  for (const file of [w.settings, w.pi]) assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  assert.equal(w.get().skillListingMaxDescChars, 150);
  assert.equal(w.get(w.pi).packages.length, 2);
  assert.equal(w.install("--uninstall").status, 0);
  assert.equal(fs.lstatSync(w.settings).isSymbolicLink(), true);
  assert.deepEqual(w.get(), SETTINGS);
});

test("an existing status line is kept", (t) => {
  const statusLine = { type: "command", command: "my-status" };
  const w = machine(t, { ...SETTINGS, statusLine });
  w.install();
  assert.deepEqual(w.get().statusLine, statusLine);
  w.install("--uninstall");
  assert.deepEqual(w.get().statusLine, statusLine);
});

test("without the claude command it says what to type, and changes no settings", (t) => {
  const w = machine(t);
  fs.rmSync(w.bin, { recursive: true });
  const res = w.install();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\/plugin marketplace add andregfsilva\/kv-cache-guard\s+\/plugin install kv-cache-guard@kv-cache-guard/);
  assert.deepEqual(w.get(), SETTINGS);
});

test("a failing claude command is reported, and no setting is changed", { skip: WINDOWS }, (t) => {
  const w = machine(t);
  w.write(path.join(w.bin, "claude"), "#!/bin/sh\necho no network >&2\nexit 1\n");
  const res = w.install();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /marketplace add.*failed: no network/);
  assert.deepEqual(w.get(), SETTINGS);
});

test("version 1 is replaced; another marketplace called local is not touched", (t) => {
  const old = machine(t);
  const copy = path.join(old.home, "old copy");
  old.write(path.join(copy, ".claude-plugin", "marketplace.json"), { name: "local", plugins: [{ name: "kv-cache-guard" }] });
  old.write(old.markets, { local: { source: { source: "directory", path: copy }, installLocation: copy } });
  assert.equal(old.install().status, 0);
  assert.equal(old.calls()[0], "plugin marketplace remove local");

  const other = machine(t);
  other.write(other.markets, { local: { source: { source: "directory", path: "/elsewhere" }, installLocation: "/elsewhere" } });
  assert.equal(other.install().status, 0);
  other.install("--uninstall");
  assert.ok(!other.calls().some((call) => call.endsWith("remove local")));
});

test("folders and commands of others are never replaced", (t) => {
  const w = machine(t);
  w.write(path.join(w.agyLink, "mine.txt"), "work");
  const command = WINDOWS ? path.join(w.env.APPDATA, "npm", "kv-cache-guard.cmd") : path.join(w.home, ".local", "bin", "kv-cache-guard");
  w.write(command, "mine\n");
  const agy = fs.readFileSync(w.agy, "utf8");
  assert.equal(w.install("--with-antigravity").status, 1);
  assert.equal(w.install("--uninstall").status, 0);
  assert.equal(fs.readFileSync(path.join(w.agyLink, "mine.txt"), "utf8"), "work");
  assert.equal(fs.readFileSync(w.agy, "utf8"), agy);
  assert.equal(fs.readFileSync(command, "utf8"), "mine\n");
});

test("temporary files of a run that was cut off are removed by the next install and by --uninstall, and only those", { skip: WINDOWS }, (t) => {
  const w = machine(t);
  const { pid } = spawnSync(process.execPath, ["-e", ""]); // a process that is gone
  const command = path.join(w.home, ".local", "bin", "kv-cache-guard");
  const ours = [`${command}.tmp.${pid}`, `${w.pi}.kv-cache-guard.tmp.${pid}`, `${w.settings}.kv-cache-guard.tmp.${pid}`, path.join(w.cache, `install.json.tmp.${pid}`)];
  const others = [`${command}.tmp.${process.pid}`, `${command}.tmp.${pid}.bak`, `${command}.tmp.old`, `${command}.tmp.`, `${command}-my.tmp.${pid}`, `${w.settings}.tmp.${pid}`, `${w.pi}.tmp.${pid}`];
  for (const args of [[], [], ["--uninstall"]]) {
    for (const file of [...ours, ...others]) w.write(file, "half");
    const before = w.tree();
    w.install("--dry-run", ...args);
    assert.deepEqual(w.tree(), before);
    const res = w.install(...args);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(ours.filter((file) => fs.existsSync(file)), [], args.join());
    assert.deepEqual(others.filter((file) => !fs.existsSync(file)), [], args.join());
  }
  assert.deepEqual([w.cache, path.dirname(w.state)].filter((dir) => fs.existsSync(dir)), [], "nothing stays behind");

  w.write(w.settings, "damaged");
  w.write(`${w.state}.tmp.${pid}`, "half");
  assert.equal(w.install("--uninstall").status, 1);
  assert.equal(fs.existsSync(`${w.state}.tmp.${pid}`), false, "also when the Claude Code part is skipped");
});

test("a file that cannot be read or is read-only is skipped with one plain sentence", { skip: WINDOWS || process.getuid() === 0 }, (t) => {
  for (const [mode, sentence] of [[0o000, "cannot be read (permission denied), so it was left alone."], [0o400, "is read-only, so it was left alone. Make it writable and run this again."]]) {
    const w = machine(t);
    const text = fs.readFileSync(w.pi, "utf8");
    fs.chmodSync(w.pi, mode);
    const res = w.install();
    assert.deepEqual([res.status, res.stderr], [1, `[Pi] SKIPPED: ~/.pi/agent/settings.json ${sentence}\n\nSome parts were skipped; see above.\n`]);
    assert.equal(w.get().skillListingMaxDescChars, 150, "the others go on");
    assert.equal(fs.statSync(w.pi).mode & 0o777, mode);
    fs.chmodSync(w.pi, 0o600);
    assert.equal(fs.readFileSync(w.pi, "utf8"), text);
  }
  const w = machine(t);
  fs.chmodSync(w.settings, 0o444);
  assert.match(w.install().stdout, /no settings to change\.\n  left alone: skillListingMaxDescChars: ~\/\.claude\/settings\.json is read-only\./);
  assert.deepEqual(w.get(), SETTINGS);

  // The folder of the record is read-only, and Claude Code has dropped the plugin already.
  const v = machine(t);
  v.install();
  v.cli(["undo"]);
  fs.rmSync(path.join(v.claude, "plugins"), { recursive: true });
  fs.chmodSync(path.dirname(v.state), 0o500);
  const res = v.install("--uninstall");
  fs.chmodSync(path.dirname(v.state), 0o700);
  assert.deepEqual([res.status, res.stderr], [1, "[Claude Code] SKIPPED: ~/.claude/kv-cache-guard/settings.lock cannot be changed (permission denied).\n\nSome parts were skipped; see above.\n"]);
  assert.equal(v.get(v.state).off, true);
});

test("the installed terminal command runs", { skip: WINDOWS }, (t) => {
  const w = machine(t);
  w.install();
  const run = spawnSync(path.join(w.home, ".local", "bin", "kv-cache-guard"), ["status"], { env: w.env, encoding: "utf8" });
  assert.match(run.stdout, /Automatic settings: on[\s\S]*skillListingMaxDescChars = 150/);
});

test("unknown options stop before anything happens", (t) => {
  const w = machine(t);
  const before = w.tree();
  assert.equal(w.install("--unistall").status, 2);
  assert.deepEqual(w.tree(), before);
});
