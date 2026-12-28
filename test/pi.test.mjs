// Pi itself is not run here: a stand-in calls the handlers with the event shapes of Pi 1.12.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT, World } from "./helpers.mjs";

function runPi(t, prepare, body) {
  const w = new World(t);
  prepare(w);
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const { default: extension } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "adapters", "pi.ts")).href)});
    const on = {}, commands = {}, out = {};
    extension({ on: (name, fn) => (on[name] = fn), registerCommand: (name, c) => (commands[name] = c) });
    let entries = [], tokens = 0, idle = true, compactions = [], notes = [];
    const ctx = {
      cwd: ${JSON.stringify(w.work)}, isIdle: () => idle, getContextUsage: () => ({ tokens, contextWindow: 1e6, percent: null }),
      compact: (options) => compactions.push(options), ui: { notify: (text) => notes.push(text) },
      sessionManager: { getSessionId: () => "one", buildContextEntries: () => entries },
    };
    let n = 0;
    const text = (name) => fs.readFileSync(path.join(ctx.cwd, name), "utf8");
    const run = (toolName, input, result, extra = {}) => {
      const toolCallId = "t" + ++n;
      const refused = on.tool_call({ type: "tool_call", toolName, toolCallId, input, ...extra }, ctx);
      if (refused?.block) return "refused";
      const event = { type: "tool_result", toolName, toolCallId, input, isError: false, content: [{ type: "text", text: result }], ...extra };
      const res = on.tool_result(event, ctx);
      if (!extra.parentToolCallId) entries.push({ type: "message", message: { role: "toolResult", toolCallId } });
      return { input, ...(res ?? {}) };
    };
    ${body}
    console.log(JSON.stringify(out));`;
  const res = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { env: w.env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test("Pi: a repeated read is refused once, and only while its result is in the chat", (t) => {
  const out = runPi(t, (w) => w.file("a.txt", "line of text\n".repeat(20)), `
    const read = () => run("read", { path: "a.txt" }, text("a.txt")) === "refused";
    out.nested = [run("read", { path: "a.txt" }, text("a.txt"), { parentToolCallId: "p" }) === "refused", read()];
    out.repeat = [read(), read(), read()];
    entries = [];
    out.rewound = read();
    on.session_compact({}, ctx);
    out.compacted = read();
    out.again = read();
    on.session_tree({}, ctx);
    out.tree = read();`);
  assert.deepEqual(out, { nested: [false, false], repeat: [true, false, true], rewound: false, compacted: false, again: true, tree: false });
});

test("Pi: a large log starts with 200 lines; an explicit range is never changed", (t) => {
  const out = runPi(t, (w) => w.file("big.log", `${"x".repeat(100)}\n`.repeat(2000)), `
    const part = text("big.log").split("\\n").slice(0, 200).join("\\n");
    out.limit = run("read", { path: "big.log", limit: 1500 }, part).input;
    out.offset = run("read", { path: "big.log", offset: 300 }, part).input;
    const first = run("read", { path: "big.log" }, part, { structuredContent: { a: 1 } });
    out.first = [first.input, first.content.at(-1).text, first.structuredContent];
    out.second = run("read", { path: "big.log" }, part).input;`);
  assert.deepEqual([out.limit, out.offset], [{ path: "big.log", limit: 1500 }, { path: "big.log", offset: 300 }]);
  assert.deepEqual(out.first[0], { path: "big.log", limit: 200 });
  assert.match(out.first[1], /first 200 lines/);
  assert.deepEqual(out.first[2], { a: 1 });
  assert.deepEqual(out.second, { path: "big.log" }, "asked again, so all of it");
});

test("Pi: command output is trimmed, file contents are not", (t) => {
  const out = runPi(t, () => {}, `
    const long = Array.from({ length: 4000 }, (_, i) => "row " + i).join("\\n");
    out.bash = run("bash", { command: "x" }, long, { structuredContent: { ok: true } });
    out.read = run("read", { path: "a.txt" }, long);
    out.short = run("bash", { command: "x" }, "fine");`);
  assert.ok(out.bash.content[0].text.length < 13_000);
  assert.deepEqual(out.bash.structuredContent, { ok: true });
  assert.equal(out.read.content, undefined);
  assert.equal(out.short.content, undefined);
});

test("Pi: compacts a very large chat once it is really idle, one at a time", (t) => {
  const out = runPi(t, (w) => w.file("a.txt", "a\n"), `
    run("edit", { path: "a.txt" }, "ok");
    const settle = (aborted = false) => { on.agent_settled({ type: "agent_settled", aborted }, ctx); return compactions.length; };
    tokens = 249_999; out.small = settle();
    tokens = 260_000; out.aborted = settle(true);
    idle = false; out.busy = settle(); idle = true;
    out.large = settle();
    out.running = settle();
    out.text = compactions[0].customInstructions;
    compactions[0].onError(new Error("x"));
    out.afterError = settle();
    await commands.kv.handler("", ctx);
    out.note = notes[0];
    out.events = Object.keys(on);`);
  assert.deepEqual([out.small, out.aborted, out.busy, out.large, out.running, out.afterError], [0, 0, 0, 1, 1, 2]);
  assert.match(out.text, /a\.txt"$/);
  assert.match(out.note, /context 260k tokens/);
  assert.ok(!out.events.includes("cache_warming_decision") && !out.events.includes("turn_end"));
});
