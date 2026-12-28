// Sets the Claude Code settings that save tokens for this user, and takes them back.
//
// - A value the user or an administrator set is never touched, unless the user hands over their own by name. A value
//   this plugin set and the user then changed or removed belongs to the user from then on.
// - Every change is recorded before it is made, so `undo` restores exactly those changes and nothing else. Until the
//   settings are saved, the record holds both sides, because the computer can be switched off in between.
// - The automatic run is started by the SessionStart hook in a separate process. It never delays a session, runs once
//   at a time and about once a week, and says nothing when it fails.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CACHE_DIR, CLAUDE_DIR, ConfigError, DATA_DIR, JsonFile, STATE_FILE, dropLeftovers, explain, isLocked, keepNewest, label, shellQuote, sleep, tilde, withLock, writeFileAtomic } from "./config-file.mjs";
import { LIGHT_AGENT, forSubagents, recommend } from "./advice.mjs";
import { HEADROOM, holdBack } from "./compaction.mjs";
import { stepFor } from "./outputs.mjs";
import { ownCalls, readLogs, snapshot } from "./usage.mjs";

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(PLUGIN_ROOT, "adapters", "cli.mjs");
const SETTINGS = path.join(CLAUDE_DIR, "settings.json");
const HELD_DIR = path.join(DATA_DIR, "held");
const WEEK = 7 * 86_400_000;
const DAY = 86_400_000;
const TIME_LIMIT = 60_000;
const SHORT_WAIT = 200; // for a lock, at the start of a session: Claude Code waits for the hook

const percent = (share) => `${(100 * share).toFixed(share < 0.1 ? 1 : 0)}%`;
const saving = (gain) => (gain >= 0.001 ? ` (about ${percent(gain)} of your cost, estimated from your logs)` : "");
const isOurStatusLine = (value) => String(value?.command || "").includes("adapters/cli.mjs") || String(value?.command || "").includes("adapters\\cli.mjs");

/** Variables that switch the prompt cache off or choose its lifetime for every kind of chat at once. */
const CACHE_VARIABLES = ["DISABLE_PROMPT_CACHING", ...["FABLE", "HAIKU", "OPUS", "SONNET"].map((model) => `DISABLE_PROMPT_CACHING_${model}`), "FORCE_PROMPT_CACHING_5M", "ENABLE_PROMPT_CACHING_1H", "ENABLE_PROMPT_CACHING_1H_BEDROCK"];
/** Variables that send requests through a gateway or a cloud provider. Not each of them has both lifetimes. */
const PROVIDERS = ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", ...["BEDROCK", "MANTLE", "VERTEX", "FOUNDRY", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD"].map((name) => `CLAUDE_CODE_USE_${name}`)];

/**
 * `also` lists other places where the same choice can be made. `off` tells what else decides about it, and what to do
 * `first` before handing it over, or `how` to go on without this plugin; `quiet` when that matters only if there is
 * something to gain. `fromLogs` says that the value depends on the logs. `name` is what the user calls it, where that is
 * not the id.
 */
const CHOICES = {
  window: {
    keys: ["autoCompactWindow"],
    automatic: true,
    fromLogs: true,
    also: (get) => [["env", "CLAUDE_CODE_AUTO_COMPACT_WINDOW"], ["env", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"], ...Object.keys(get(["modelSettings"]) || {}).map((model) => ["modelSettings", model, "autoCompactWindow"])],
    off: (get) => compactionOff(get),
    want: (advice) => advice.window.value ?? undefined,
    text: (value, advice) =>
      `long chats are summarised from about ${thousands(value - HEADROOM)} tokens${advice.window.adaptive ? ", as soon as that is cheaper than going on," : ""} instead of Claude Code's own 367k${saving(advice.window.gain)}`,
  },
  skills: {
    keys: ["skillListingMaxDescChars"],
    automatic: true,
    want: (advice) => advice.skills.value,
    text: (value, advice) => `skill descriptions are cut to ${value} characters in the list Claude sees at the start${saving(advice.gains?.skills)}`,
  },
  output: {
    name: "output-limit",
    keys: ["bashOutputMaxChars"],
    automatic: true,
    fromLogs: true,
    also: () => [["env", "BASH_MAX_OUTPUT_LENGTH"]],
    want: (advice) => advice.output.value ?? undefined,
    text: (value, advice) => `command output over ${thousands(value)} characters goes to a file, of which Claude sees the start${saving(advice.gains?.output)}`,
  },
  cache: {
    keys: ["promptCacheTtl"],
    automatic: true,
    fromLogs: true,
    also: () => [["env", "CLAUDE_CODE_PROMPT_CACHE_TTL"]],
    off: cacheIsDecided,
    want: ({ lifetimes }, current, asked) => lifetimeFor(lifetimes.main, current, asked),
    text: (value, { lifetimes }) =>
      `the prompt cache of a chat lives ${value === "1h" ? "an hour, because you often come back after more than five minutes" : "five minutes, which is cheaper to write and long enough for most of your pauses"}${saving(lifetimes.main.gains[value])}`,
  },
  "agent-cache": {
    keys: ["subagentPromptCacheTtl"],
    automatic: true,
    fromLogs: true,
    also: () => [["env", "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL"]],
    off: cacheIsDecided,
    want: ({ lifetimes }, current, asked) => forSubagents(lifetimeFor(lifetimes.sub, current, asked)),
    text: (value, { lifetimes }) => `the prompt cache of subagents lives an hour, because they often wait more than five minutes for a tool or a message${saving(lifetimes.sub.gains[value])}`,
  },
  "sonnet-agents": {
    keys: ["env", "CLAUDE_CODE_SUBAGENT_MODEL"],
    also: () => [["env", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE"]],
    want: () => "sonnet",
    text: (_value, advice) => `subagents run on Sonnet unless Claude or their definition names a model${saving(advice.sonnetAgents.gain)}`,
    tradeOff: "Sonnet is cheaper but weaker than Opus on hard tasks. Explore and Plan keep their own model; this setting does not reach them.",
  },
  "block-connectors": {
    keys: ["deniedMcpServers"],
    list: true,
    want: (advice) => advice.connectors.filter((c) => c.blockable).map((c) => ({ serverName: c.name })),
    text: (value) => `connectors you did not use in the last 30 days stay off: ${value.map((v) => v.serverName).join(", ")}`,
    tradeOff: "Claude cannot use a blocked connector until you take it off this list.",
  },
  "effort-high": {
    replaces: "xhigh",
    want: () => "high",
    text: () => "effort high instead of xhigh",
    tradeOff: "On SWE-bench Pro, Anthropic measured Claude Opus 5.5 at xhigh about 1.4 points above high, for 2.5 times the cost.",
  },
  "status-line": {
    keys: ["statusLine"],
    want: () => ({ type: "command", command: `node ${shellQuote(CLI.split("\\").join("/"))} claude-status`, refreshInterval: 30 }),
    text: () => "status line with context size, time left before the cache expires, and what a rebuild costs",
    tradeOff: "It uses no tokens. An existing status line is never replaced.",
  },
};
/** Not a setting: Claude Code finds it because the plugin is enabled. */
const LIGHT_TEXT = `Claude can now also pick the agent ${LIGHT_AGENT}, for work that needs only files, commands and the web. It starts with far less text than general-purpose, which stays available.`;
export const OPTIONAL = Object.keys(CHOICES).filter((id) => !CHOICES[id].automatic);
const AUTOMATIC = Object.keys(CHOICES).filter((id) => CHOICES[id].automatic);
const nameOf = (id) => CHOICES[id].name ?? id;
/** The automatic settings, by the names with which the user hands over a value of their own. */
export const HAND_OVER = AUTOMATIC.map(nameOf);

function thousands(tokens) {
  return `${Math.round(tokens / 1000)}k`;
}

function compactionOff(get) {
  const isOff = get(["autoCompactEnabled"]) === false || get(["env", "DISABLE_AUTO_COMPACT"]) || get(["env", "DISABLE_COMPACT"]);
  return isOff ? { what: "switched automatic compaction off", first: "turn that on again, then " } : null;
}

function cacheIsDecided(get) {
  const isSet = (name) => get(["env", name]);
  const variable = CACHE_VARIABLES.find(isSet);
  if (variable) return { what: `set ${variable}`, first: "remove that variable, then ", quiet: true };
  const provider = PROVIDERS.find(isSet) ?? (get(["forceLoginMethod"]) === "gateway" ? "forceLoginMethod" : get(["forceLoginGatewayUrl"]) && "forceLoginGatewayUrl");
  return provider ? { what: `set ${provider}, and not every gateway or cloud provider has both lifetimes`, how: `If yours has, you can set it in ${tilde(SETTINGS)} yourself`, quiet: true } : null;
}

/** The present lifetime stays until the other one is clearly cheaper. When there is none and we are asked to decide: the cheaper one. */
const lifetimeFor = ({ value, best, gains }, current, asked) => value ?? (current in gains ? current : asked ? best : undefined);

const TEST_DIR = process.env.KV_CACHE_GUARD_MANAGED_DIR;

function managedDir() {
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode";
  return process.platform === "win32" ? "C:\\Program Files\\ClaudeCode" : "/etc/claude-code";
}

/** What a company's device management delivers: a profile on macOS, a value in the registry on Windows. */
function devicePolicies() {
  const run = (program, ...args) => spawnSync(program, args, { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).stdout || "";
  let texts = [];
  if (process.platform === "darwin") {
    const dir = TEST_DIR || "/Library/Managed Preferences";
    const files = [dir, path.join(dir, os.userInfo().username)].map((folder) => path.join(folder, "com.anthropic.claudecode.plist"));
    texts = files.filter((file) => fs.existsSync(file)).map((file) => run("/usr/bin/plutil", "-convert", "json", "-o", "-", file));
  } else if (process.platform === "win32" && !TEST_DIR) {
    const values = ["HKLM", "HKCU"].map((root) => run("reg", "query", `${root}\\SOFTWARE\\Policies\\ClaudeCode`, "/v", "Settings"));
    texts = values.filter((text) => text.includes("{")).map((text) => text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  }
  return texts.map((text) => {
    const data = JSON.parse(text);
    return { get: (keys) => keys.reduce((value, key) => value?.[key], data) };
  });
}

/** Agents that come with Claude Code or with this plugin. Any other can have a compaction window in its definition. */
const KNOWN_AGENTS = ["general-purpose", "Explore", "Plan", "claude", "fork", LIGHT_AGENT];

/** Settings of the project that Claude Code was started in. They win from the user's own. */
function projectSettings(cwd) {
  const dir = process.env.CLAUDE_PROJECT_DIR || cwd;
  const files = dir ? ["settings.json", "settings.local.json"].map((name) => new JsonFile(path.join(dir, ".claude", name))) : [];
  return files.filter(({ real }) => real !== new JsonFile(SETTINGS).real); // the same file, in a session started in the home folder
}

/**
 * Settings of an administrator: those on this computer, and Claude Code's copy of those that come from claude.ai. What
 * we cannot read counts as unknown, so nothing is changed.
 */
function managedSettings() {
  const dir = TEST_DIR || managedDir();
  const files = [path.join(CLAUDE_DIR, "remote-settings.json"), path.join(dir, "managed-settings.json")];
  try {
    for (const name of fs.readdirSync(path.join(dir, "managed-settings.d")).sort()) if (name.endsWith(".json") && !name.startsWith(".")) files.push(path.join(dir, "managed-settings.d", name));
  } catch {}
  try {
    return [...files.map((file) => new JsonFile(file)), ...devicePolicies()];
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError("the settings of your administrator cannot be read, so everything was left alone.");
  }
}

/** The user's settings, or null when they cannot be read. */
function settingsOrNull() {
  try {
    return new JsonFile(SETTINGS);
  } catch {
    return null;
  }
}

export function readState() {
  try {
    const state = settled({ changes: [], theirs: [], off: false, ...new JsonFile(STATE_FILE).data });
    if (state.appliedAt > Date.now()) state.appliedAt = Date.now(); // the clock was wrong then, so count from now on
    return state;
  } catch {
    return { changes: [], theirs: [], off: false, damaged: true };
  }
}

/**
 * A run that was killed while saving leaves two records: its own, and in `rollback` the one from before. The settings
 * are replaced in one step, so what they hold tells which of the two is true: a change that never reached them was not
 * made, and one that was about to be taken back still stands.
 */
function settled(state) {
  const { rollback, ...saved } = state;
  const doc = rollback ? settingsOrNull() : null;
  if (!doc) return state; // nothing to settle, or nobody can tell yet
  const only = (a, b) => a.changes.filter((c) => !b.changes.some((d) => isDeepStrictEqual(c, d)));
  const visible = (c) => c.item !== undefined || !isDeepStrictEqual(c.value, c.previous);
  const [made, gone] = [only(saved, rollback).filter(visible), only(rollback, saved).filter(visible)];
  const reached = made.length > 0 ? made.some((c) => stillOurs(doc, c)) : !gone.some((c) => stillOurs(doc, c));
  return reached ? saved : rollback;
}

function writeState(state) {
  writeFileAtomic(STATE_FILE, `${JSON.stringify({ ...state, version: 1 }, null, 2)}\n`);
}

/** Our record of a setting. One without a value means that we took out what the user had there. */
const recordOf = (state, id, keys = CHOICES[id].keys) => state.changes.find((c) => c.id === id && isDeepStrictEqual(c.keys, keys));
const stillOurs = (doc, change) => {
  const now = doc.get(change.keys);
  return change.item === undefined ? isDeepStrictEqual(now, change.value) : Array.isArray(now) && now.some((v) => isDeepStrictEqual(v, change.item));
};

/** Values that the user changed since: forget our record, and remember that they are the user's. */
function releaseChanged(state, doc) {
  const [kept, released] = [[], []];
  for (const change of state.changes) (stillOurs(doc, change) ? kept : released).push(change);
  state.changes = kept;
  for (const change of released) {
    const mark = change.item ? `${change.id}:${change.item.serverName}` : change.id;
    if (!state.theirs.includes(mark)) state.theirs.push(mark);
  }
}

const handOverText = (id, first = "") => `To hand it over, ${first}run /kv-cache-guard:apply ${nameOf(id)}`;

/**
 * Why a setting is left alone and what would change that, or null when this plugin may set it. With `places`, these are
 * values that the user can hand over by name; `quiet` means that it is worth telling only if there is something to gain.
 * `winners` are settings that win from the user's own: the administrator's, and in a running chat also the project's.
 */
function reasonToLeave(id, choice, state, doc, winners) {
  const placesIn = (get) => (choice.list ? [] : [choice.keys, ...(choice.also?.(get) ?? [])].filter((keys) => get(keys) !== undefined));
  const named = (keys, value) => `${choice.automatic && isDeepStrictEqual(keys, choice.keys) ? "it" : label(keys)}${typeof value === "object" ? "" : ` to ${JSON.stringify(value).slice(0, 40)}`}`;
  for (const layer of winners) {
    const get = (keys) => layer.get(keys);
    const [keys] = placesIn(get);
    const how = "Only your administrator can change that";
    const off = choice.off?.(get);
    if (off) return { why: `your administrator ${off.what}`, how, quiet: off.quiet };
    if (keys) return { why: `your administrator set ${named(keys, get(keys))}`, how };
  }
  // Claude Code copies `env` from the settings into the environment, so what is or was in the settings shows up there too.
  const outside = (keys) => {
    const value = keys[0] === "env" ? process.env[keys[1]] : undefined;
    const ours = [...state.changes, ...(state.undone || [])].filter((c) => isDeepStrictEqual(c.keys, keys)).flatMap((c) => [c.value, c.previous, ...(c.past || [])]);
    return [doc.get(keys), ...ours].some((known) => String(known) === value) ? undefined : value;
  };
  const off = choice.off?.((keys) => outside(keys) ?? doc.get(keys));
  if (off) return { why: `you ${off.what}`, how: off.how ?? handOverText(id, off.first), quiet: off.quiet };
  const [variable] = placesIn(outside);
  if (variable) return { why: `the environment variable ${variable[1]} is set outside your settings`, how: handOverText(id, "remove that variable, then ") };
  const places = placesIn((keys) => doc.get(keys)).filter((keys) => !recordOf(state, id, keys));
  const more = places.length > 1 ? ` (and ${places.length - 1} more like it)` : "";
  if (places.length > 0) return { why: `you set ${named(places[0], doc.get(places[0]))}${more}`, how: handOverText(id), places };
  return state.theirs.includes(id) ? { why: "you took out the value that this plugin had set", how: handOverText(id), places } : null;
}

/** Sets a value, or takes the user's out when `value` is undefined. */
function change(doc, state, id, keys, value) {
  const mine = recordOf(state, id, keys);
  const previous = doc.get(keys);
  const createdFile = doc.raw === null;
  const at = value === undefined ? doc.remove(keys) : mine?.at;
  const createdParents = value === undefined ? [] : doc.set(keys, value, at);
  if (mine) Object.assign(mine, { past: [...(mine.past || []), mine.value].filter((v) => v !== undefined).slice(-5), value, at });
  else state.changes.push({ id, keys, value, at, createdParents, createdFile, ...(previous === undefined ? {} : { previous }) });
}

function addItems(doc, state, id, keys, items) {
  const list = doc.get(keys);
  if (list !== undefined && !Array.isArray(list)) throw new ConfigError(`${tilde(SETTINGS)}: "${label(keys)}" is not a list.`);
  const fresh = items.filter((item) => !(list || []).some((v) => isDeepStrictEqual(v, item)) && !state.theirs.includes(`${id}:${item.serverName}`));
  if (fresh.length === 0) return fresh;
  const createdFile = doc.raw === null;
  const createdParents = [...doc.set(keys, [...(list || []), ...fresh]), ...(list === undefined ? [keys] : [])];
  for (const item of fresh) state.changes.push({ id, keys, item, createdParents, createdFile });
  return fresh;
}

function takeBack(doc, entry) {
  doc.dropIfEmpty ||= Boolean(entry.createdFile);
  if (entry.item !== undefined) doc.set(entry.keys, doc.get(entry.keys).filter((v) => !isDeepStrictEqual(v, entry.item)));
  else if (entry.previous === undefined) doc.remove(entry.keys);
  else if (!isDeepStrictEqual(doc.get(entry.keys), entry.previous)) doc.set(entry.keys, entry.previous, entry.at);
  doc.removeEmptyParents(entry.createdParents);
}

/** Runs `edit(doc, state)` and saves both files. Another program saving settings at the same moment makes it start over. */
function editSettings(edit, waitMs = 10_000) {
  const result = withLock("settings", waitMs, () => {
    for (let attempt = 0; ; attempt++) {
      const before = readState();
      if (before.damaged) throw new ConfigError(`${tilde(STATE_FILE)} cannot be read, so it is unclear which settings are ours. Nothing was changed.`);
      const state = structuredClone(before);
      const doc = new JsonFile(SETTINGS);
      if (attempt === 0) dropLeftovers(doc.base, STATE_FILE);
      const outcome = edit(doc, state);
      // The record goes first, with both sides: after a crash in between, `settled` finds out which one is true.
      writeState(doc.changes.length > 0 ? { ...state, rollback: before } : state);
      let backup;
      try {
        backup = doc.commit();
      } catch (err) {
        writeState(before);
        if (!err.changedMeanwhile || attempt >= 5) throw err;
        continue;
      }
      if (doc.changes.length > 0) writeState(state);
      return { ...outcome, backup, state };
    }
  });
  if (result === undefined) throw new ConfigError("another kv-cache-guard run is busy; try again in a moment. If that run was cut off, this works again after ten minutes.");
  return result;
}

/** Applies the automatic settings, also those in `handOver` that the user had set. Returns lines that tell what changed. */
export function applyAutomatic(advice, before = null, handOver = []) {
  return editSettings(automaticEdit(advice, before, handOver));
}

/** What applyAutomatic would do, without a lock or a write. */
export function previewAutomatic(advice) {
  return automaticEdit(advice, null)(new JsonFile(SETTINGS), { ...readState(), off: false }).lines;
}

function automaticEdit(advice, before, handOver = []) {
  return (doc, state) => {
    if (state.off || doc.readOnly) return { lines: [] }; // off: undo ran while this was measuring
    const managed = managedSettings();
    releaseChanged(state, doc);
    const lines = [];
    for (const id of AUTOMATIC) {
      const choice = CHOICES[id];
      const name = label(choice.keys);
      const asked = handOver.includes(nameOf(id));
      const reason = reasonToLeave(id, choice, state, doc, managed);
      if (reason && !(asked && reason.places)) continue;
      if (asked) {
        // From now on these are ours, and the record holds what the user had.
        for (const keys of reason?.places ?? []) state.changes.push({ id, keys, value: doc.get(keys), previous: doc.get(keys) });
        state.theirs = state.theirs.filter((mark) => mark !== id);
      }
      const mine = recordOf(state, id);
      if (choice.fromLogs && !advice.enough) { // not enough to judge the present value by
        if (asked) lines.push(`${name}: this plugin decides it from now on. It stays as it is until your logs can tell what suits you`);
        continue;
      }
      const value = chosen(id, advice, mine?.value, asked);
      const had = mine?.previous === undefined ? "" : ` (you had ${JSON.stringify(mine.previous)})`;
      if (!isDeepStrictEqual(value, mine?.value)) {
        if (value === undefined && !had) {
          takeBack(doc, mine);
          state.changes = state.changes.filter((c) => c !== mine);
          lines.push(`${name}: back to the default, which now suits your logs better`);
        } else {
          change(doc, state, id, choice.keys, value);
          lines.push(value === undefined ? `${name}: taken out${had}, because Claude Code's own value suits your logs better` : `${name} = ${value}${had}: ${choice.text(value, advice)}`);
        }
        // The next step is judged by what happens from now on.
        if (id === "output") state.output = { since: Date.now(), avoid: advice.output.avoid };
      } else if (asked) {
        lines.push(`${name}: this plugin decides it from now on. ${value === undefined ? "Claude Code's own value suits your logs" : `It stays ${value}: ${choice.text(value, advice)}`}`);
      }
      // The same choice made elsewhere would win from this one.
      for (const { keys, previous } of state.changes.filter((c) => c.id === id && c.value !== undefined && !isDeepStrictEqual(c.keys, choice.keys))) {
        change(doc, state, id, keys, undefined);
        lines.push(`${label(keys)}: taken out (you had ${JSON.stringify(previous)}), because it wins from ${name}`);
      }
    }
    // Compactions are held back only at a size this plugin set, and only if that pays on this user's logs.
    const window = recordOf(state, "window")?.value !== undefined;
    if (advice.enough || !window) state.hold = window && advice.window.adaptive ? { ...advice.window.restarts.held, ahead: advice.window.restarts.ahead } : null;
    if (doc.changes.length > 0 && !state.appliedAt) Object.assign(state, { appliedAt: Date.now(), before });
    return { lines };
  };
}

/**
 * What this plugin chooses, given the `current` value, and whether the user `asked` it to. It does not hop between sizes
 * that save about the same.
 */
function chosen(id, advice, current, asked) {
  const value = CHOICES[id].want(advice, current, asked);
  return id === "window" && value !== undefined && current in advice.window.all && !betterBy(advice.window, value, current, 0.01) ? current : value;
}

/** For each automatic setting that is left alone: why, what this plugin would choose, and how to hand it over. */
export function leftAlone(advice) {
  let doc, managed;
  try {
    [doc, managed] = [new JsonFile(SETTINGS), managedSettings()];
  } catch (err) {
    return [`every setting. ${explain(err)}`];
  }
  const state = readState();
  releaseChanged(state, doc); // in memory only
  return AUTOMATIC.flatMap((id) => {
    const choice = CHOICES[id];
    const judged = !choice.fromLogs || advice.enough;
    const now = doc.get(choice.keys);
    let reason = reasonToLeave(id, choice, state, doc, managed);
    const value = chosen(id, advice, now, Boolean(reason?.places));
    if (doc.readOnly && (reason ? reason.places : judged && !isDeepStrictEqual(value, now))) {
      reason = { why: `${tilde(SETTINGS)} is read-only`, how: handOverText(id, "make that file writable, then ") };
    }
    if (!reason || (reason.quiet && (!judged || value === undefined))) return [];
    const timed = id === "window" && advice.window.adaptive ? " and hold each compaction back until it pays" : "";
    const would = !judged ? "Your logs cannot tell yet what this plugin would choose"
      : value === undefined ? "This plugin would leave it to Claude Code, whose own value suits your logs"
      : `This plugin would choose ${value}${isDeepStrictEqual(value, now) ? " too" : ""}${timed}`;
    return `${label(choice.keys)}: ${reason.why}. ${would}. ${reason.how}`;
  });
}

function betterBy(advice, value, than, margin) {
  const gain = (window) => advice.all[window]?.[advice.adaptive ? "adaptive" : "fixed"] ?? 0;
  return gain(value) - gain(than) >= margin;
}

/** Applies choices the user asked for by name. */
export function applyOptional(ids, advice) {
  return editSettings((doc, state) => {
    if (doc.readOnly) return { lines: ids.map((id) => `${id}: not changed, because ${tilde(SETTINGS)} is read-only. Make it writable and run this again`) };
    const managed = managedSettings();
    releaseChanged(state, doc);
    const lines = [];
    for (const id of ids) {
      const choice = CHOICES[id];
      state.theirs = state.theirs.filter((mark) => mark !== id && !mark.startsWith(`${id}:`)); // asked for again
      if (choice.replaces) {
        const places = [["effortLevel"], ...Object.keys(doc.get(["modelSettings"]) || {}).map((model) => ["modelSettings", model, "effortLevel"])].filter((keys) => doc.get(keys) === choice.replaces);
        for (const keys of places) change(doc, state, id, keys, choice.want(advice));
        lines.push(places.length > 0 ? `${places.map(label).join(", ")} = high: ${choice.text()}. ${choice.tradeOff}` : `${id}: you have no saved xhigh effort, so there is nothing to change.`);
        continue;
      }
      const reason = id === "status-line" && isOurStatusLine(doc.get(choice.keys)) ? null : reasonToLeave(id, choice, state, doc, managed);
      let value = choice.want(advice);
      if (choice.list && !reason) value = addItems(doc, state, id, choice.keys, value);
      if (reason) lines.push(`${id}: not changed, because ${reason.why}.`);
      else if (choice.list && value.length === 0) lines.push(`${id}: nothing to add.`);
      else {
        if (!choice.list && !isDeepStrictEqual(doc.get(choice.keys), value)) change(doc, state, id, choice.keys, value);
        lines.push(`${label(choice.keys)}: ${choice.text(value, advice)}. ${choice.tradeOff}`);
      }
    }
    if (doc.changes.length > 0) state.appliedAt ||= Date.now();
    return { lines };
  });
}

/** Restores what this plugin changed, leaves what the user changed since, and stops the automatic runs. */
export function undo() {
  return editSettings((doc, state) => {
    const lines = [];
    for (const entry of [...state.changes].reverse()) {
      const name = label(entry.keys) + (entry.item ? ` (${entry.item.serverName})` : "");
      if (stillOurs(doc, entry)) {
        const same = isDeepStrictEqual(entry.value, entry.previous); // handed over, but not changed yet
        takeBack(doc, entry);
        lines.push(`${name}: ${entry.previous === undefined ? "removed" : `${same ? "stays" : "back to"} ${JSON.stringify(entry.previous)}`}`);
      } else {
        lines.push(`${name}: you changed it since, so it stays as it is`);
      }
    }
    // The running session still has the variables that were set, so what they were is kept.
    const undone = state.changes.filter(({ keys }) => keys[0] === "env");
    Object.assign(state, { changes: [], undone, off: true, hold: null, output: null, message: null, appliedAt: null, before: null });
    return { lines };
  });
}

function updateState(edit) {
  withLock("settings", 10_000, () => {
    const state = readState();
    if (!state.damaged) writeState(edit(state));
  });
}

/**
 * Forgets everything after an uninstall. False when settings of ours were not taken back, or when a background run is
 * still measuring: that run must find `off` in the record, or it would apply its settings again.
 */
export function forget() {
  const { changes, off, rollback } = readState(); // with `rollback`, nobody can tell yet what the settings hold
  try {
    if (isLocked("measure") || (fs.existsSync(STATE_FILE) && (!off || rollback || changes.length > 0))) return false;
    for (const file of [STATE_FILE, HELD_DIR]) fs.rmSync(file, { recursive: true, force: true });
    fs.rmdirSync(DATA_DIR);
  } catch {} // it is read-only, or something else is in it
  return !fs.existsSync(STATE_FILE);
}

export const switchOn = () => updateState((state) => ({ ...state, off: false }));
export const markAsked = () => updateState((state) => ({ ...state, asked: true }));

/** Version 1 kept prompts, file names and counters here. Nothing reads them any more. */
export function removeOldData() {
  for (const name of ["sessions", "metrics.json", "metrics.json.lock", "interceptions.jsonl", "interceptions.jsonl.lock"]) {
    fs.rmSync(path.join(CACHE_DIR, name), { recursive: true, force: true });
  }
}

export function currentChanges() {
  const doc = settingsOrNull();
  if (!doc) return [];
  return readState().changes.filter((c) => stillOurs(doc, c)).map((c) => {
    const now = c.item ?? c.value;
    return `${label(c.keys)}${now === undefined ? " taken out" : ` = ${JSON.stringify(now)}`}${c.previous === undefined ? "" : ` (you had ${JSON.stringify(c.previous)})`}`;
  });
}

export function measure(timeLimit = Infinity) {
  const log = readLogs({ deadline: Date.now() + timeLimit });
  const doc = settingsOrNull();
  const limit = stepFor(doc?.get(["bashOutputMaxChars"]) ?? doc?.get(["env", "BASH_MAX_OUTPUT_LENGTH"]));
  const { output, hold } = readState();
  return { log, advice: recommend(log, { output: { limit, ...output }, ahead: hold?.ahead }), before: snapshot(ownCalls(log)) };
}

/** The optional choices that are still open for this user. */
export function openChoices(advice) {
  const state = readState();
  const doc = new JsonFile(SETTINGS);
  const managed = managedSettings();
  const free = (id) => !reasonToLeave(id, CHOICES[id], state, doc, managed) && !state.changes.some((c) => c.id === id);
  const denied = new Set([doc, ...managed].flatMap((layer) => layer.get(["deniedMcpServers"]) ?? []).map((entry) => entry?.serverName));
  if (doc.readOnly) return { sonnet: false, connectors: [] };
  return {
    sonnet: free("sonnet-agents"),
    connectors: advice.connectors.filter((c) => c.blockable && !denied.has(c.name) && !state.theirs.includes(`block-connectors:${c.name}`)).map((c) => c.name),
  };
}

/** What can be had on request, in one line, or "" when there is nothing to offer. */
export function optionalText(advice) {
  const open = openChoices(advice);
  const offers = [
    ...(open.sonnet ? [`sonnet-agents${saving(advice.sonnetAgents.gain)}`] : []),
    ...(open.connectors.length > 0 ? [`block-connectors (${open.connectors.length} not used in the last 30 days)`] : []),
  ];
  return offers.length > 0 ? `Off unless you ask, because they change what you get: ${offers.join(", ")}. Use /kv-cache-guard:apply with that name.` : "";
}

export function changeMessage(lines, advice) {
  const what = [`kv-cache-guard changed ${lines.length === 1 ? "a Claude Code setting" : `${lines.length} Claude Code settings`} to save tokens:`, ...lines.map((line) => `- ${line}`)];
  const offer = optionalText(advice);
  return [...what, "Take it all back: /kv-cache-guard:undo (also do this before you remove the plugin).", LIGHT_TEXT, ...(offer ? [offer] : []), ...oldValues()].join("\n");
}

/** Measures and applies. Used by the background run, the installer and `apply`. */
export function runAutomatic(handOver = []) {
  const { advice, before } = measure(TIME_LIMIT);
  const { lines, backup } = applyAutomatic(advice, advice.enough ? before : null, handOver);
  updateState((state) => ({ ...state, lastTry: Date.now(), lastRun: Date.now() }));
  return { lines, advice, backup };
}

/** The background run. One at a time; a failure leaves everything as it was and is tried again a day later. */
export function backgroundRun() {
  withLock("measure", 0, () => {
    const state = readState();
    if (!isDue(state)) return;
    updateState((now) => ({ ...now, lastTry: Date.now() }));
    removeOldData();
    const { lines, advice } = runAutomatic();
    const quiet = state.lastTry || settingsOrNull()?.readOnly;
    const message = lines.length > 0 ? changeMessage(lines, advice) : quiet ? null : oldValues().join("\n") || null;
    updateState((now) => ({ ...now, message: now.off ? null : message ?? now.message ?? null }));
  });
}

/** Claude Code puts this in the folder of a plugin that was removed or updated. Sessions that are open keep its hooks. */
const isReplaced = () => fs.existsSync(path.join(PLUGIN_ROOT, ".orphaned_at"));

function isDue(state, now = Date.now()) {
  if (state.off || state.damaged || isReplaced()) return false;
  const since = (time) => (time <= now ? now - time : Infinity); // a time in the future comes from a wrong clock
  return since(state.lastRun) > WEEK && since(state.lastTry) > DAY;
}

/** An update of the plugin moves its folder, and with it the script behind the status line. */
function repairStatusLine(state) {
  const wanted = CHOICES["status-line"].want();
  const outdated = (s) => s.changes.some((c) => c.id === "status-line" && !isDeepStrictEqual(c.value, wanted));
  if (!outdated(state)) return;
  editSettings((doc, now) => {
    releaseChanged(now, doc);
    if (outdated(now) && !doc.readOnly) change(doc, now, "status-line", ["statusLine"], wanted);
    return {};
  }, SHORT_WAIT);
}

const ANNOUNCEMENT = "kv-cache-guard is reading your Claude Code logs in the background, on this computer only, and will adjust a few Claude Code settings to save tokens. It lists each change when you next start a session. To stop it: /kv-cache-guard:undo";

/** The SessionStart hook: tells the user about finished changes and starts a background run when one is due. */
export function sessionStart() {
  const state = readState();
  const due = isDue(state);
  let message = null;
  try {
    // Nobody reads what a run of `claude -p` or the SDK prints, so there a message waits for the next session.
    if (!(process.env.CLAUDE_CODE_ENTRYPOINT || "").startsWith("sdk")) message = takeMessage(state, due);
    repairStatusLine(state);
  } catch {} // the record or the settings cannot be written
  if (due) spawn(process.execPath, [CLI, "background-run"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  return message ? { systemMessage: message } : null;
}

/** Each message is shown once: it is taken under the lock, and only when the record of that can be written. */
function takeMessage(state, due) {
  const first = due && !state.lastTry && !settingsOrNull()?.readOnly;
  if (state.off || !(state.message || first)) return null;
  return withLock("settings", SHORT_WAIT, () => {
    const now = readState();
    const message = now.message || (first && !now.announced && !now.damaged ? ANNOUNCEMENT : null);
    if (message) writeState({ ...now, message: null, announced: true });
    return message;
  });
}

/**
 * The PreCompact hook: true to hold back the automatic compaction that Claude Code is about to make. Claude Code asks
 * again at the next step. Whenever this is not sure, the compaction goes ahead at the size in the settings.
 */
export function holdCompaction(input) {
  const state = readState();
  if (state.off || !state.hold || input.trigger !== "auto" || (input.agent_type && !KNOWN_AGENTS.includes(input.agent_type))) return false;
  const doc = new JsonFile(SETTINGS);
  releaseChanged(state, doc); // in memory only
  const ours = recordOf(state, "window");
  const winners = [...managedSettings(), ...projectSettings(input.cwd)];
  if (!ours || reasonToLeave("window", CHOICES.window, state, doc, winners)) return false;
  const inAdvance = [doc, ...winners].some((layer) => layer.get(["precomputeCompactionEnabled"]) === true);

  fs.mkdirSync(HELD_DIR, { recursive: true, mode: 0o700 });
  const chat = crypto.createHash("sha256").update(`${input.session_id}\n${input.agent_id ?? ""}`).digest("hex").slice(0, 32);
  const mark = path.join(HELD_DIR, chat);
  const lastHeld = fs.existsSync(mark) ? fs.readFileSync(mark, "utf8") : null;
  // The same last answer as before means that the log is a moment behind, or that the request failed. A request that
  // failed because the chat is too long must not be held back again.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) sleep(150);
    const { hold, answer } = holdBack(input, { window: ours.value, restarts: state.hold, inAdvance });
    if (!hold) return false;
    if (answer === lastHeld) continue;
    fs.writeFileSync(mark, answer, { mode: 0o600 });
    keepNewest(HELD_DIR, 256);
    return true;
  }
  return false;
}

/** Leftovers of version 1, which set these for everyone. They look like the user's own choice, so they are only named. */
export function oldValues() {
  try {
    const doc = new JsonFile(SETTINGS);
    const window = doc.get(["autoCompactWindow"]);
    const perModel = Object.entries(doc.get(["modelSettings"]) || {}).filter(([, m]) => typeof m?.autoCompactWindow === "number" && m.autoCompactWindow < 100_000);
    const agents = doc.get(["env", "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS"]);
    return [
      ...(typeof window === "number" && window < 100_000 ? [`autoCompactWindow is ${window}. kv-cache-guard 1 set that; it makes long chats dearer. Remove it from ${tilde(SETTINGS)} unless you chose it.`] : []),
      ...perModel.map(([model, m]) => `modelSettings.${model}.autoCompactWindow is ${m.autoCompactWindow}. kv-cache-guard 1 set that too; the same advice applies.`),
      ...(agents === "2" ? [`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS is 2. kv-cache-guard 1 set that; it saves nothing. Remove it from ${tilde(SETTINGS)} unless you chose it.`] : []),
    ];
  } catch {
    return [];
  }
}
