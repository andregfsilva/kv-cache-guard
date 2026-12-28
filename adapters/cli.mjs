#!/usr/bin/env node
// Every command, and the hooks of Claude Code and Antigravity. A hook never fails a session: on any error it stays
// silent (Claude Code) or answers "allow" (Antigravity, where that means: ask for permission as usual).

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { ConfigError, explain } from "../src/config-file.mjs";

const HELP = `kv-cache-guard ${version()}: sets the Claude Code settings that save tokens for you, and shows where tokens go

  audit             where your tokens go, from Claude Code's own logs on this computer
  compare           cost per answer before and after the settings were changed
  apply             measure now and apply the automatic settings (also turns them on again after undo)
  apply <name...>   also let this plugin decide a value that you had set yourself; undo puts yours back:
                      window            autoCompactWindow, the size at which long chats are summarised
                      skills            skillListingMaxDescChars, the length of skill descriptions
                      output-limit      bashOutputMaxChars, the longest command output that Claude sees whole
                      cache             promptCacheTtl, how long the prompt cache of a chat lives
                      agent-cache       subagentPromptCacheTtl, the same for subagents
                    or apply a choice that changes what you get:
                      sonnet-agents     subagents run on Sonnet unless a model is named
                      block-connectors  block connectors that you did not use in the last 30 days
                      effort-high       effort high where you saved xhigh
                      status-line       context size, cache time left and rebuild cost
  undo              take back every setting this plugin changed, and stop changing settings
  status            what is set now
  clip              shorten long text from standard input`;

function version() {
  return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

async function stdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const say = (text) => process.stdout.write(`${text}\n`);

async function antigravity() {
  const pass = { decision: "allow" };
  try {
    const { firstLinesNote, firstLinesOf, firstRequest, locate, FIRST_LINES } = await import("../src/engine.mjs");
    const call = JSON.parse(await stdin());
    const { name, args = {} } = call.toolCall ?? {};
    if (call.hookEventName !== "PreToolUse" || name !== "read_file") return pass;
    if (args.StartLine !== undefined || args.EndLine !== undefined || args.ByteOffset !== undefined) return pass;
    const place = locate(args.Path, call.workspacePaths?.[0] ?? call.cwd);
    if (!place || firstLinesOf(place.file) === 0 || !firstRequest(call.conversationId, place.key)) return pass;
    return { ...pass, overwrite: { StartLine: 1, EndLine: FIRST_LINES }, reason: firstLinesNote(place.file, "Repeat the call, or pass StartLine and EndLine, for more.") };
  } catch {
    return pass;
  }
}

async function run([command = "help", ...names]) {
  switch (command) {
    case "session-start": {
      const { sessionStart } = await import("../src/tune.mjs");
      const answer = sessionStart();
      if (answer) say(JSON.stringify(answer));
      return;
    }
    case "pre-compact": {
      const input = JSON.parse(await stdin());
      if ((await import("../src/tune.mjs")).holdCompaction(input)) {
        say(JSON.stringify({ decision: "block", reason: "kv-cache-guard: going on without a summary is cheaper for now; Claude Code asks again at a later step" }));
      }
      return;
    }
    case "background-run":
      return (await import("../src/tune.mjs")).backgroundRun();
    case "agy-hook":
      return say(JSON.stringify(await antigravity()));
    case "claude-hook": // hooks of version 1 that are still registered somewhere
      return;
    case "claude-status": {
      const { statusText } = await import("../src/status.mjs");
      return say(statusText(JSON.parse(await stdin())));
    }
    case "clip": {
      const { trimOutput } = await import("../src/engine.mjs");
      process.stdout.write(trimOutput(await stdin()));
      return;
    }
    case "audit": {
      const { currentChanges, leftAlone, measure, readState } = await import("../src/tune.mjs");
      const { auditText } = await import("../src/report.mjs");
      const { log, advice } = measure();
      const left = readState().off ? ["every setting, because you ran undo. To let this plugin choose again, run /kv-cache-guard:apply"] : leftAlone(advice);
      return say(auditText(log, advice, currentChanges(), left));
    }
    case "compare": {
      const { readState } = await import("../src/tune.mjs");
      const { compareText } = await import("../src/report.mjs");
      const { ownCalls, readLogs, totalsOf } = await import("../src/usage.mjs");
      const { appliedAt, before } = readState();
      if (!appliedAt) return say("kv-cache-guard has not changed any setting yet, so there is nothing to compare.");
      const calls = ownCalls(readLogs());
      const old = before ?? totalsOf(calls.filter(({ call }) => call.t < appliedAt));
      return say(`Settings changed on ${new Date(appliedAt).toLocaleDateString()}\n\n${compareText(old, totalsOf(calls.filter(({ call }) => call.t >= appliedAt)))}`);
    }
    case "apply": {
      const tune = await import("../src/tune.mjs");
      const known = [...tune.HAND_OVER, ...tune.OPTIONAL];
      const unknown = names.filter((name) => !known.includes(name));
      if (unknown.length > 0) throw new ConfigError(`unknown choice: ${unknown.join(", ")}. Choose from: ${known.join(", ")}.`);
      tune.switchOn();
      const { lines, advice } = tune.runAutomatic(names);
      const optional = names.filter((name) => tune.OPTIONAL.includes(name));
      if (optional.length > 0) lines.push(...tune.applyOptional(optional, advice).lines);
      const left = tune.leftAlone(advice);
      if (lines.length > 0) say([...lines.map((line) => `- ${line}`), "", "New chats use these settings. Take them back with: undo"].join("\n"));
      else say(left.length > 0 ? "Nothing was changed." : "Nothing to change: the automatic settings are already right.");
      if (left.length > 0) say(["Left alone:", ...left.map((line) => `- ${line}`)].join("\n"));
      const offer = names.length === 0 && tune.optionalText(advice);
      if (offer) say(offer);
      return;
    }
    case "undo": {
      const { lines } = (await import("../src/tune.mjs")).undo();
      return say([...(lines.length > 0 ? lines : ["Nothing to undo."]), "kv-cache-guard will not change settings again until you run apply. Its light agent stays until you remove the plugin."].join("\n"));
    }
    case "status":
    case "doctor":
    case "report": {
      const { currentChanges, oldValues, readState } = await import("../src/tune.mjs");
      const state = readState();
      const changes = currentChanges();
      return say(
        [
          `kv-cache-guard ${version()}`,
          `Automatic settings: ${state.off ? "off (turn on with apply)" : "on"}`,
          `Last measured: ${state.lastRun ? new Date(state.lastRun).toLocaleString() : "not yet"}`,
          ...(changes.length > 0 ? ["Set by this plugin:", ...changes.map((line) => `- ${line}`)] : ["Set by this plugin: nothing"]),
          ...oldValues(),
        ].join("\n")
      );
    }
    case "help":
    case "--help":
    case "-h":
      return say(HELP);
    case "--version":
      return say(version());
    default:
      throw new ConfigError(`unknown command: ${command}\n\n${HELP}`);
  }
}

const QUIET = new Set(["session-start", "pre-compact", "background-run", "claude-status", "claude-hook"]);
try {
  await run(process.argv.slice(2));
} catch (err) {
  if (!QUIET.has(process.argv[2])) {
    process.stderr.write(`kv-cache-guard: ${explain(err)}\n`);
    process.exitCode = 1;
  }
}
