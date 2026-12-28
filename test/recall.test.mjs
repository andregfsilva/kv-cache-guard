import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Chat, ROOT, WINDOWS, World } from "./helpers.mjs";
import { LIGHT_AGENT } from "../src/advice.mjs";

const [, front, body] = fs.readFileSync(path.join(ROOT, "claude", "skills", "recall", "SKILL.md"), "utf8").split("---\n");
const fields = Object.fromEntries(front.trim().split("\n").map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]));
const command = body.split("\n").find((line) => line.startsWith("grep "));

test("recall: Claude can start it, it runs apart from the chat, and it asks for no permission", () => {
  // `allowed-tools`, `disallowed-tools` and `hooks` would make Claude Code ask before each run.
  assert.deepEqual(Object.keys(fields), ["name", "description", "argument-hint", "context", "agent", "background"]);
  assert.deepEqual([fields.context, fields.agent, fields.background], ["fork", LIGHT_AGENT, "false"]);
  assert.ok(fields.description.length <= 150, "Claude sees no more than 150 characters");
  assert.ok(!fields.description.includes(": "), "a colon and a space would end the value in YAML");
  // The agent does not see the chat, so the text has to bring the question, the project and the chat to leave out.
  for (const part of ["$ARGUMENTS", "${CLAUDE_PROJECT_DIR}", "${CLAUDE_SESSION_ID}"]) assert.ok(body.includes(part), part);
  assert.ok(!body.includes("!`"), "nothing runs before the agent starts");
});

test("recall: the search prints what was said, and nothing else from the logs", { skip: WINDOWS && "needs grep" }, (t) => {
  const w = new World(t);
  const said = (word) => `the ${word} importer broke`;
  const chat = new Chat({ id: "one" });
  chat.user(said("typed"));
  chat.row("assistant", { message: { role: "assistant", content: [{ type: "text", text: `${"x ".repeat(3000)}${said("answered")} because of "quotes"` }] } });
  chat.attach({ type: "queued_command", prompt: said("queued") });
  chat.row("user", { isCompactSummary: true, message: { role: "user", content: said("summarised") } });
  chat.row("user", { isMeta: true, message: { role: "user", content: said("reminder") } });
  chat.row("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: said("result").repeat(9000) }] } });
  chat.row("assistant", { message: { role: "assistant", content: [{ type: "tool_use", id: "y", name: "Write", input: { content: said("written") } }] } });
  chat.row("api-request-blob", { text: said("copied") });
  chat.user("the importer alone");
  const file = w.log("one.jsonl", chat.rows);
  fs.appendFileSync(file, `\0\0{"type":"user","message":{"content":"${said("damaged")}`); // a crash in the middle of a line
  const before = w.tree();
  const search = (a, b) => spawnSync("sh", ["-c", command.replaceAll("word1", a).replaceAll("word2", b).replace("<folder>", "-work")], { env: w.env, encoding: "utf8" }).stdout;
  const found = search("importer", "broke");
  for (const word of ["typed", "answered", "queued", "summarised", "damaged"]) assert.ok(found.includes(said(word)), word);
  for (const word of ["reminder", "result", "written", "copied", "alone", "x ".repeat(200)]) assert.ok(!found.includes(word), word);
  assert.ok(found.includes(`"timestamp":"${chat.rows[0].timestamp.slice(0, 10)}`), "the date");
  assert.equal(search("importer", "nowhere"), "");
  w.log("long.jsonl", Array.from({ length: 500 }, () => ({ type: "user", message: { content: said("again") } })));
  assert.equal(search("importer", "broke").length, 8000);
  fs.rmSync(path.join(path.dirname(file), "long.jsonl"));
  assert.deepEqual(w.tree(), before);
});
