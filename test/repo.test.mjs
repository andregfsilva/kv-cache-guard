import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ROOT, World } from "./helpers.mjs";
import { LIGHT_AGENT, LIGHT_TOOLS } from "../src/advice.mjs";
import { HAND_OVER, OPTIONAL } from "../src/tune.mjs";
import { PRICES } from "../src/usage.mjs";

const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const json = (...parts) => JSON.parse(read(...parts));

test("one version and one name everywhere, and nothing to download", () => {
  const { version, name, dependencies, devDependencies, files } = json("package.json");
  const market = json(".claude-plugin", "marketplace.json");
  assert.deepEqual([json(".claude-plugin", "plugin.json").version, market.plugins[0].version, json("package-lock.json").version], [version, version, version]);
  assert.deepEqual([market.name, market.plugins[0].name, json("plugin.json").name], [name, name, name]);
  assert.deepEqual([dependencies, devDependencies], [undefined, undefined]);
  for (const file of files) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
  assert.ok(read("README.md").includes(`**${version}**`), "the README's changelog names this version");
});

test("the README's install commands match the names in the manifests", () => {
  const { name } = json(".claude-plugin", "marketplace.json");
  assert.ok(read("README.md").includes(`claude plugin install kv-cache-guard@${name}`));
  assert.ok(read("README.md").includes("claude plugin marketplace add andregfsilva/kv-cache-guard"));
});

test("slash commands cost no context and run the command of the same name", (t) => {
  const w = new World(t);
  const help = w.cli(["help"]);
  for (const name of fs.readdirSync(path.join(ROOT, "claude", "skills")).filter((name) => name !== "recall")) { // Claude starts that one
    const text = read("claude", "skills", name, "SKILL.md");
    assert.match(text, /disable-model-invocation: true/, name);
    assert.ok(text.includes(`!\`node "\${CLAUDE_PLUGIN_ROOT}/adapters/cli.mjs" ${name}`), name);
    assert.ok(help.includes(`\n  ${name} `), name);
  }
});

test("every name that apply knows is in its help, its slash command and the README", (t) => {
  const help = new World(t).cli(["help"]);
  const hint = read("claude", "skills", "apply", "SKILL.md").split("\n").find((line) => line.startsWith("argument-hint: "));
  for (const name of [...HAND_OVER, ...OPTIONAL]) {
    assert.match(help, new RegExp(`\\n {10,}${name} `));
    assert.match(hint, new RegExp(`[[|] ?${name} ?[\\]|]`));
    assert.ok(read("README.md").includes(`\`${name}\``), name);
  }
});

test("the light agent is valid, is found by Claude Code, and has no tool that brings long lists along", () => {
  const manifest = json(".claude-plugin", "plugin.json");
  assert.deepEqual([manifest.agents, manifest.skills], [["./claude/agents/light.md"], ["./claude/skills/"]]);
  const [, front, body] = read("claude", "agents", "light.md").split("---\n");
  const fields = Object.fromEntries(front.trim().split("\n").map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]));
  assert.deepEqual(Object.keys(fields), ["name", "description", "tools"]);
  assert.equal(`${manifest.name}:${fields.name}`, LIGHT_AGENT);
  assert.match(fields.description, /general-purpose/);
  assert.ok(!fields.description.includes(": "), "a colon and a space would end the value in YAML");
  assert.deepEqual(fields.tools.split(", "), LIGHT_TOOLS);
  for (const tool of LIGHT_TOOLS) assert.ok(!tool.startsWith("mcp__") && !["Skill", "ToolSearch", "Agent"].includes(tool), tool);
  assert.ok(body.trim().length > 100);
});

test("Antigravity loads agents/ and skills/ from the plugin's root, so Claude Code's files are elsewhere", () => {
  for (const folder of ["agents", "skills"]) assert.equal(fs.existsSync(path.join(ROOT, folder)), false, folder);
});

test("Claude Code hooks: one at the start and one before automatic compaction, none per tool", () => {
  const { hooks } = json("hooks", "hooks.json");
  assert.deepEqual(Object.entries(hooks).map(([event, [entry, ...more]]) => [event, entry.matcher, entry.hooks.length + more.length]), [["SessionStart", "startup|resume", 1], ["PreCompact", "auto", 1]]);
  for (const [entry] of Object.values(hooks)) assert.ok(entry.hooks[0].command.endsWith("; exit 0"), "a missing Node must not show as an error");
});

test("prices are complete and dated", () => {
  assert.match(PRICES.checked, /^\d{4}-\d{2}-\d{2}$/);
  for (const [model, rates] of Object.entries(PRICES)) {
    if (!Array.isArray(rates)) continue;
    const [input, w5, w1, cached, out] = rates;
    assert.ok(cached < input && input < w5 && w5 < w1 && w1 < out, model);
  }
});

test("the engine uses no regular expressions", () => {
  const code = read("src", "engine.mjs");
  for (const use of ["RegExp", ".match(", ".matchAll(", ".test(", ".exec(", "replace(/", "split(/", "search(/"]) assert.ok(!code.includes(use), use);
});
