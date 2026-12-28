#!/usr/bin/env node
// Installs kv-cache-guard from a local copy, for Claude Code, Pi, and (when asked) Antigravity, on macOS, Linux and
// Windows. For Claude Code alone no copy is needed; see the README. Safe to run again.
//
// - Claude Code's plugin files are changed by Claude Code's own `claude plugin` commands only.
// - Other files are planned first and written second. One that cannot be read exactly is never written, and a problem
//   with one program does not stop the others.
// - Each change is backed up and recorded with the value it replaced, so --uninstall undoes those changes only.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";

const USAGE = `Usage: node install.mjs [--dry-run] [--with-antigravity | --uninstall]

  --dry-run           Show every change without writing anything
  --with-antigravity  Also install in Antigravity, where the only effect is a first look of 200 lines at large logs
  --uninstall         Undo what this plugin changed; anything you changed since then is left alone`;

const MIN_NODE_MAJOR = 22;
const flags = new Set(process.argv.slice(2));
const DRY_RUN = flags.delete("--dry-run");
const WITH_ANTIGRAVITY = flags.delete("--with-antigravity");
const UNINSTALL = flags.delete("--uninstall");
if (flags.delete("--help") || flags.delete("-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (flags.size > 0 || (WITH_ANTIGRAVITY && UNINSTALL)) {
  console.error(`${flags.size > 0 ? `Unknown option: ${[...flags].join(" ")}` : "--with-antigravity and --uninstall cannot be combined."}\n\n${USAGE}`);
  process.exit(2);
}
if (Number(process.versions.node.split(".")[0]) < MIN_NODE_MAJOR) {
  console.error(`kv-cache-guard needs Node.js ${MIN_NODE_MAJOR} or newer; this is ${process.versions.node}. Nothing was changed.`);
  process.exit(1);
}

const { CACHE_DIR, CLAUDE_DIR, ConfigError, DATA_DIR, HOME, JsonFile, STATE_FILE, dropLeftovers, explain, label, leftovers, lstatOrNull, shellQuote, tilde, writeFileAtomic } = await import("./src/config-file.mjs");
const tune = await import("./src/tune.mjs");
const { PLUGIN_ROOT } = tune;
const PLUGIN_SLASH = PLUGIN_ROOT.split("\\").join("/");
const RECORD_FILE = path.join(CACHE_DIR, "install.json");
const NAME = "kv-cache-guard";
const REPO = "andregfsilva/kv-cache-guard";
const isOurCommand = (text) => String(text || "").split("\\").join("/").includes("adapters/cli.mjs");

/** What earlier runs changed: `{ file, keys, had, previous, value, owned, createdParents }` or `{ file, keys, item }`. */
function readRecord() {
  const empty = { version: 1, changes: [] };
  if (!lstatOrNull(RECORD_FILE)) return empty;
  const { data } = new JsonFile(RECORD_FILE);
  return Array.isArray(data.changes) ? data : empty;
}

/** All edits for one harness: collected first, then written together. */
class Plan {
  constructor(name, record) {
    this.name = name;
    this.record = record;
    this.files = new Map();
    this.actions = [];
    this.notes = [];
    this.newChanges = [];
    this.undone = [];
  }

  json(file) {
    if (!this.files.has(file)) {
      this.files.set(file, new JsonFile(file));
      this.clean(this.files.get(file).base);
    }
    return this.files.get(file);
  }

  /** Removes the temporary files of runs that were cut off (see writeFileAtomic). */
  clean(base) {
    for (const file of leftovers(base)) this.action(`remove ${tilde(file)}, left by a run that was cut off`, () => fs.rmSync(file, { force: true }));
  }

  /** `owned` entries belong to this plugin by name, so uninstall removes them even if the harness edited them. */
  set(file, keys, value, { owned = false } = {}) {
    const doc = this.json(file);
    const current = doc.get(keys);
    if (isDeepStrictEqual(current, value)) return;
    const earlier = this.record.changes.find((c) => c.file === file && !c.item && isDeepStrictEqual(c.keys, keys));
    const createdParents = [...(earlier?.createdParents || []), ...doc.set(keys, value)];
    const createdFile = earlier?.createdFile || doc.raw === null;
    // Keep the oldest "previous": a second install must not record our own value as the user's.
    const ours = earlier && isDeepStrictEqual(current, earlier.value);
    this.newChanges.push(
      ours
        ? { ...earlier, value }
        : { file, keys, value, owned, createdParents, createdFile, had: current !== undefined && !owned, ...(current !== undefined && !owned ? { previous: current } : {}) }
    );
  }

  addItem(file, keys, item) {
    const doc = this.json(file);
    const current = doc.get(keys);
    if (current !== undefined && !Array.isArray(current)) throw new ConfigError(`${tilde(file)}: "${label(keys)}" is not a list.`);
    const createdParents = doc.set(keys, [...(current || []), item]);
    this.newChanges.push({ file, keys, item, createdFile: doc.raw === null, createdParents: current === undefined ? [...createdParents, keys] : createdParents });
  }

  undo(change) {
    this.undone.push(change);
    if (!lstatOrNull(change.file)) return;
    const doc = this.json(change.file);
    doc.dropIfEmpty ||= Boolean(change.createdFile);
    const current = doc.get(change.keys);
    if (change.item !== undefined) {
      if (Array.isArray(current) && current.includes(change.item)) {
        doc.set(change.keys, current.filter((entry) => entry !== change.item));
      }
    } else if (current === undefined) {
      // already gone
    } else if (!change.owned && !isDeepStrictEqual(current, change.value)) {
      this.notes.push(`${tilde(change.file)}: ${label(change.keys)} was changed after the install, so it stays as it is.`);
    } else if (change.had) {
      doc.set(change.keys, change.previous);
    } else {
      doc.remove(change.keys);
    }
    doc.removeEmptyParents(change.createdParents);
  }

  action(text, run) {
    this.actions.push({ text, run });
  }

  finish() {
    const docs = [...this.files.values()].filter((doc) => doc.changes.length > 0);
    for (const doc of docs) doc.checkWritable();
    const verb = DRY_RUN ? "would change" : "changing";
    if (docs.length === 0 && this.actions.length === 0) console.log(`[${this.name}] nothing to change.`);
    else console.log(`[${this.name}] ${verb}:`);
    for (const doc of docs) {
      console.log(`  ${tilde(doc.file)}${doc.raw === null ? " (new file)" : ""}`);
      for (const change of doc.changes) console.log(`    ${change}`);
      const backup = DRY_RUN ? null : doc.commit();
      if (backup) console.log(`    backup: ${tilde(backup)}`);
    }
    for (const { text, run } of this.actions) {
      console.log(`  ${text}`);
      if (!DRY_RUN) run();
    }
    for (const note of this.notes) console.log(`  note: ${note}`);

    const same = (a, b) => a.file === b.file && a.item === b.item && isDeepStrictEqual(a.keys, b.keys);
    this.record.changes = this.record.changes
      .filter((old) => !this.newChanges.some((c) => same(c, old)) && !this.undone.some((c) => same(c, old)))
      .concat(this.newChanges);
  }
}

/** Link `link` to the plugin. A real file or directory in its place belongs to someone else. */
function planLink(plan, link) {
  const entry = lstatOrNull(link);
  if (entry?.isSymbolicLink()) {
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
    if (target === PLUGIN_ROOT) return;
  } else if (entry) {
    throw new ConfigError(`${tilde(link)} already exists and is not a link. Move it away first; it was not touched.`);
  }
  plan.action(`link ${tilde(link)} -> ${PLUGIN_ROOT}`, () => {
    if (entry) (process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync)(link);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(PLUGIN_ROOT, link, process.platform === "win32" ? "junction" : "dir");
  });
}

function planUnlink(plan, link) {
  if (!lstatOrNull(link)?.isSymbolicLink()) return;
  if (path.resolve(path.dirname(link), fs.readlinkSync(link)) !== PLUGIN_ROOT) return;
  plan.action(`remove link ${tilde(link)}`, () => (process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync)(link));
}

/** Is this marketplace a copy of kv-cache-guard? Version 1 was registered under the name "local". */
function isOurMarketplace(entry) {
  try {
    const dir = entry.source?.path || entry.installLocation;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, ".claude-plugin", "marketplace.json"), "utf8"));
    return manifest.plugins.length === 1 && manifest.plugins[0].name === NAME;
  } catch {
    return false;
  }
}

/** The `claude` program, or null. */
function findClaude() {
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  const dirs = [...(process.env.PATH || "").split(path.delimiter), path.join(HOME, ".local", "bin")];
  for (const dir of dirs) for (const name of names) if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  return null;
}

function runClaude(program, args) {
  const text = `claude plugin ${args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ")}`;
  console.log(`  ${DRY_RUN ? "would run: " : ""}${text}`);
  if (DRY_RUN) return;
  const options = { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] };
  // Windows can only start a .cmd file through a shell.
  const run = program.endsWith(".cmd")
    ? spawnSync([program, "plugin", ...args].map((part) => `"${part}"`).join(" "), { ...options, shell: true })
    : spawnSync(program, ["plugin", ...args], options);
  if (run.status !== 0) throw new ConfigError(`\`${text}\` failed: ${(run.stderr || run.stdout || run.error?.message || "no message").trim()}`);
}

async function confirm(question) {
  const io = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return ["y", "yes"].includes((await io.question(`${question} [y/N] `)).trim().toLowerCase());
  } finally {
    io.close();
  }
}

/** Choices that change what the user gets: asked once, and only when somebody is there to answer. */
async function offerChoices(advice) {
  if (tune.readState().asked) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const offer = tune.optionalText(advice);
    if (offer) console.log(`  ${offer}`);
    return;
  }
  const open = tune.openChoices(advice);
  const chosen = [];
  if (open.sonnet && (await confirm("  Run subagents on Sonnet unless a model is named? Cheaper, but weaker than Opus on hard tasks."))) chosen.push("sonnet-agents");
  if (open.connectors.length > 0 && (await confirm(`  Block the connectors you did not use in the last 30 days? ${open.connectors.join(", ")}.`))) chosen.push("block-connectors");
  tune.markAsked();
  if (chosen.length > 0) for (const line of tune.applyOptional(chosen, advice).lines) console.log(`    ${line}`);
}

const claude = {
  name: "Claude Code",
  dir: CLAUDE_DIR,
  settings: path.join(CLAUDE_DIR, "settings.json"),
  marketplaces: path.join(CLAUDE_DIR, "plugins", "known_marketplaces.json"),
  installed: path.join(CLAUDE_DIR, "plugins", "installed_plugins.json"),

  async install() {
    const program = findClaude();
    if (!program) {
      console.log(`[${this.name}] the \`claude\` command was not found. Run these inside Claude Code:`);
      console.log(`  /plugin marketplace add ${REPO}\n  /plugin install ${NAME}@${NAME}`);
      return;
    }
    new JsonFile(this.settings); // stop here when the settings cannot be read
    const known = new JsonFile(this.marketplaces);
    const old = known.get(["local"]);
    let now = known.get([NAME]);
    const isInstalled = new JsonFile(this.installed).get(["plugins", `${NAME}@${NAME}`]) !== undefined;
    console.log(`[${this.name}] installing the plugin:`);
    if (old && isOurMarketplace(old)) runClaude(program, ["marketplace", "remove", "local"]);
    if (now?.source?.path && now.source.path !== PLUGIN_ROOT) {
      runClaude(program, ["marketplace", "remove", NAME]); // another copy on this computer
      now = undefined;
    }
    runClaude(program, ["marketplace", ...(now ? ["update", NAME] : ["add", PLUGIN_ROOT])]);
    runClaude(program, [now && isInstalled ? "update" : "install", `${NAME}@${NAME}`]);
    if (DRY_RUN) {
      const { advice } = tune.measure();
      const lines = tune.previewAutomatic(advice);
      console.log(lines.length > 0 ? `  would change ${tilde(this.settings)}:` : "  no settings to change.");
      for (const line of lines) console.log(`    ${line}`);
      for (const line of tune.leftAlone(advice)) console.log(`  left alone: ${line}`);
      return;
    }
    tune.removeOldData();
    tune.switchOn();
    const { lines, advice, backup } = tune.runAutomatic();
    console.log(lines.length > 0 ? `  settings changed in ${tilde(this.settings)}:` : "  no settings to change.");
    for (const line of lines) console.log(`    ${line}`);
    if (backup) console.log(`    backup: ${tilde(backup)}`);
    for (const line of tune.leftAlone(advice)) console.log(`  left alone: ${line}`);
    console.log("  take the settings back with: kv-cache-guard undo");
    for (const line of tune.oldValues()) console.log(`  note: ${line}`);
    await offerChoices(advice);
  },

  /** Does Claude Code still have the plugin, so that its hooks run? A damaged file can tell as well. */
  hasPlugin() {
    return [this.marketplaces, this.installed].some((file) => {
      try {
        return fs.readFileSync(file, "utf8").includes(NAME);
      } catch (err) {
        return err.code !== "ENOENT";
      }
    });
  },

  uninstall(plan, recorded) {
    new JsonFile(this.settings);
    if (DRY_RUN) for (const line of tune.currentChanges()) console.log(`[${this.name}] would take back ${line}`);
    else for (const line of tune.undo().lines) console.log(`[${this.name}] ${line}`);
    // Claude Code's own commands, below, take care of its plugin files.
    for (const change of recorded) change.file === this.settings && change.keys[0] !== "enabledPlugins" ? plan.undo(change) : plan.undone.push(change);
    // Version 1 added a status line without recording it.
    if (lstatOrNull(this.settings) && isOurCommand(plan.json(this.settings).get(["statusLine", "command"]))) {
      plan.undo({ file: this.settings, keys: ["statusLine"], owned: true });
    }
    const known = new JsonFile(this.marketplaces);
    const names = [NAME, "local"].filter((name) => known.get([name]) && (name === NAME || isOurMarketplace(known.get([name]))));
    const program = findClaude();
    for (const name of names) {
      if (program) plan.action(`run: claude plugin marketplace remove ${name}`, () => runClaude(program, ["marketplace", "remove", name]));
      else plan.notes.push(`the \`claude\` command was not found. Run this inside Claude Code: /plugin marketplace remove ${name}`);
    }
  },
};

const antigravity = {
  name: "Antigravity",
  dir: path.join(HOME, ".gemini", "config"),
  config: path.join(HOME, ".gemini", "config", "config.json"),
  link: path.join(HOME, ".gemini", "config", "plugins", NAME),

  install(plan) {
    if (!WITH_ANTIGRAVITY && !lstatOrNull(this.link)) {
      plan.notes.push("left alone. It has no setting worth changing; --with-antigravity adds a small helper for large logs.");
      return;
    }
    plan.set(this.config, ["plugins", NAME], { enabled: true }, { owned: true });
    planLink(plan, this.link);
  },

  uninstall(plan, recorded) {
    for (const change of recorded) plan.undo(change);
    plan.undo({ file: this.config, keys: ["plugins", NAME], owned: true });
    planUnlink(plan, this.link);
  },
};

const pi = {
  name: "Pi",
  dir: path.join(HOME, ".pi", "agent"),
  settings: path.join(HOME, ".pi", "agent", "settings.json"),

  install(plan) {
    const packages = plan.json(this.settings).get(["packages"]);
    const isOurs = (entry) => [PLUGIN_SLASH, PLUGIN_ROOT].includes(entry) || String(entry).includes(REPO);
    if (!Array.isArray(packages) || !packages.some((entry) => isOurs(entry?.source ?? entry))) plan.addItem(this.settings, ["packages"], PLUGIN_SLASH);
  },

  uninstall(plan, recorded) {
    for (const change of recorded) plan.undo(change);
    plan.undo({ file: this.settings, keys: ["packages"], item: PLUGIN_SLASH });
  },
};

/** The `kv-cache-guard` command for the terminal. */
const command = {
  name: "kv-cache-guard command",
  dir: HOME,

  files() {
    if (process.platform !== "win32") {
      return [{ file: path.join(HOME, ".local", "bin", "kv-cache-guard"), text: `#!/bin/sh\nexec node ${shellQuote(`${PLUGIN_SLASH}/adapters/cli.mjs`)} "$@"\n` }];
    }
    const bin = path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "npm");
    if (!fs.existsSync(bin)) return [];
    return [
      { file: path.join(bin, "kv-cache-guard.cmd"), text: `@ECHO off\r\nnode "${PLUGIN_SLASH}/adapters/cli.mjs" %*\r\n` },
      { file: path.join(bin, "kv-cache-guard"), text: `#!/bin/sh\nexec node "${PLUGIN_SLASH}/adapters/cli.mjs" "$@"\n` },
    ];
  },

  /** Commands written by version 1.3 used a backslash path on Windows. */
  readOurs(file) {
    const entry = lstatOrNull(file);
    if (!entry) return null;
    const text = entry.isFile() ? fs.readFileSync(file, "utf8") : "";
    return isOurCommand(text.split("\\").join("/")) ? text : undefined;
  },

  install(plan) {
    for (const { file, text } of this.files()) {
      plan.clean(file);
      const current = this.readOurs(file);
      if (current === undefined) throw new ConfigError(`${tilde(file)} already exists and is not ours; it was not touched.`);
      if (current !== text) plan.action(`write ${tilde(file)}`, () => writeFileAtomic(file, text, 0o755));
    }
  },

  uninstall(plan) {
    for (const { file } of this.files()) {
      plan.clean(file);
      if (this.readOurs(file)) plan.action(`remove ${tilde(file)}`, () => fs.rmSync(file));
    }
  },
};

/** Apps started from the Dock take PATH from the login shell, so hooks need `node` to be found there. */
function warnIfHooksCannotFindNode() {
  if (process.platform === "win32") return;
  const env = { HOME, USER: process.env.USER || "", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const found = spawnSync(process.env.SHELL || "/bin/sh", ["-lc", "command -v node"], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
  if (found.status === 0 && found.stdout.trim()) return;
  console.log(`\nWarning: your login shell does not find \`node\`, so hooks may not run in apps started from the Dock or a menu.`);
  const folder = (process.env.PATH || "").split(path.delimiter).find((dir) => dir && fs.existsSync(path.join(dir, "node")));
  console.log(`Add this folder to PATH in your shell's login profile (~/.zprofile for zsh): ${folder || path.dirname(process.execPath)}`);
}

let record;
try {
  record = readRecord();
} catch (err) {
  console.error(`Cannot read the record of earlier installs: ${err.message}`);
  process.exit(1);
}

let failed = false;
for (const target of [claude, antigravity, pi, command]) {
  if (!fs.existsSync(target.dir)) {
    console.log(`[${target.name}] ${tilde(target.dir)} not found; skipped.`);
    continue;
  }
  const plan = new Plan(target.name, record);
  try {
    if (UNINSTALL) {
      await target.uninstall(plan, record.changes.filter((c) => c.file.startsWith(target.dir + path.sep)));
    } else {
      await target.install(plan);
    }
    if (target !== claude || UNINSTALL) plan.finish();
  } catch (err) {
    failed = true;
    console.error(`[${target.name}] SKIPPED: ${explain(err)}`);
  }
}

if (!DRY_RUN) dropLeftovers(RECORD_FILE, STATE_FILE);
const finished = UNINSTALL && !failed && record.changes.length === 0;
if (DRY_RUN) {
  console.log("\nDry run: nothing was written.");
} else if (finished) {
  tune.removeOldData();
  for (const file of [RECORD_FILE, path.join(CACHE_DIR, "spill"), path.join(CACHE_DIR, "antigravity")]) fs.rmSync(file, { recursive: true, force: true });
  if (fs.existsSync(CACHE_DIR) && fs.readdirSync(CACHE_DIR).length === 0) fs.rmdirSync(CACHE_DIR);
} else if (record.changes.length > 0 || lstatOrNull(RECORD_FILE)) {
  writeFileAtomic(RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`);
}
if (UNINSTALL && !DRY_RUN) {
  // Until Claude Code has dropped the plugin, its hooks have to find in the record that they are switched off.
  const forgotten = !fs.existsSync(CLAUDE_DIR) || (!claude.hasPlugin() && tune.forget());
  if (finished) console.log(`\nUninstalled.${forgotten ? "" : ` ${tilde(DATA_DIR)} stays, so that the plugin does not start again before Claude Code has removed it.`}`);
}
if (!UNINSTALL) warnIfHooksCannotFindNode();
if (failed) {
  console.error("\nSome parts were skipped; see above.");
  process.exitCode = 1;
}
