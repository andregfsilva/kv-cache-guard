#!/usr/bin/env node
// Idempotent installer that registers kv-cache-guard across whichever harnesses
// (Claude Code, Antigravity, and Pi) are installed on the current machine (Windows, Linux, macOS).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const PLUGIN_SLASH = PLUGIN_ROOT.split("\\").join("/");
const HOME = os.homedir();

function atomicWriteJson(dest, obj) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, dest);
}

function readJsonOr(dest, fallback) {
  try {
    return fs.existsSync(dest) ? JSON.parse(fs.readFileSync(dest, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}

function ensureDirLink(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    const lst = fs.lstatSync(linkPath);
    if (lst.isSymbolicLink()) {
      if (process.platform === "win32") fs.rmdirSync(linkPath);
      else fs.unlinkSync(linkPath);
    } else if (lst.isDirectory()) {
      fs.rmSync(linkPath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(linkPath);
    }
  } catch {}
  fs.symlinkSync(targetPath, linkPath, process.platform === "win32" ? "junction" : "dir");
}

// 1. Claude Code (~/.claude)
const claudeDir = path.join(HOME, ".claude");
if (fs.existsSync(claudeDir)) {
  const nowIso = new Date().toISOString();
  const knownMpPath = path.join(claudeDir, "plugins", "known_marketplaces.json");
  const knownMp = readJsonOr(knownMpPath, {});
  knownMp["local"] = {
    source: { source: "directory", path: PLUGIN_ROOT },
    installLocation: PLUGIN_ROOT,
    lastUpdated: nowIso,
  };
  atomicWriteJson(knownMpPath, knownMp);

  const installedPath = path.join(claudeDir, "plugins", "installed_plugins.json");
  const installed = readJsonOr(installedPath, { version: 2, plugins: {} });
  if (!installed.plugins) installed.plugins = {};
  installed.plugins["kv-cache-guard@local"] = [
    {
      scope: "user",
      installPath: PLUGIN_ROOT,
      version: "1.3.0",
      installedAt: nowIso,
      lastUpdated: nowIso,
    },
  ];
  atomicWriteJson(installedPath, installed);

  const settingsPath = path.join(claudeDir, "settings.json");
  const cs = readJsonOr(settingsPath, {});
  if (!cs.enabledPlugins) cs.enabledPlugins = {};
  cs.enabledPlugins["kv-cache-guard@local"] = true;
  if (typeof cs.autoCompactWindow !== "number" || cs.autoCompactWindow > 85000) {
    cs.autoCompactWindow = 85000;
  }
  if (!cs.modelSettings) cs.modelSettings = {};
  if (
    !cs.modelSettings["claude-opus-5-6"] ||
    typeof cs.modelSettings["claude-opus-5-6"].autoCompactWindow !== "number" ||
    cs.modelSettings["claude-opus-5-6"].autoCompactWindow > 90000
  ) {
    cs.modelSettings["claude-opus-5-6"] = {
      ...(cs.modelSettings["claude-opus-5-6"] || {}),
      autoCompactWindow: 90000,
    };
  }
  if (!cs.env) cs.env = {};
  if (!cs.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS || Number(cs.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) > 2) {
    cs.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = "2";
  }
  if (Array.isArray(cs.autoMode?.environment)) {
    cs.autoMode.environment = [...new Set(cs.autoMode.environment)];
  }
  cs.statusLine = {
    type: "command",
    command: `node "${PLUGIN_SLASH}/adapters/cli.mjs" claude-status`,
  };
  atomicWriteJson(settingsPath, cs);
  console.log("[Claude Code] Enabled kv-cache-guard@local ->", PLUGIN_ROOT);
} else {
  console.log("[Claude Code] ~/.claude not found; skipped.");
}

// 2. Antigravity / AGY (~/.gemini/config)
const agyConfigDir = path.join(HOME, ".gemini", "config");
if (fs.existsSync(agyConfigDir)) {
  const agyLink = path.join(agyConfigDir, "plugins", "kv-cache-guard");
  ensureDirLink(agyLink, PLUGIN_ROOT);
  const agyConfigPath = path.join(agyConfigDir, "config.json");
  const agyConfig = readJsonOr(agyConfigPath, {});
  if (!agyConfig.plugins) agyConfig.plugins = {};
  agyConfig.plugins["kv-cache-guard"] = { enabled: true };
  atomicWriteJson(agyConfigPath, agyConfig);
  console.log("[Antigravity] Enabled plugin ->", agyLink);
} else {
  console.log("[Antigravity] ~/.gemini/config not found; skipped.");
}

// 3. Pi CLI (~/.pi/agent)
const piAgentDir = path.join(HOME, ".pi", "agent");
if (fs.existsSync(piAgentDir)) {
  const piSettingsPath = path.join(piAgentDir, "settings.json");
  const piSettings = readJsonOr(piSettingsPath, {});
  if (!Array.isArray(piSettings.packages)) piSettings.packages = [];
  const ghUrl = "https://github.com/andregfsilva/kv-cache-guard";
  const already = piSettings.packages.some(
    (entry) => entry === PLUGIN_SLASH || entry === PLUGIN_ROOT || entry === ghUrl
  );
  if (!already) piSettings.packages.push(PLUGIN_SLASH);
  piSettings.images = { ...(piSettings.images || {}), autoResize: true };
  if (!piSettings.cacheWarming) piSettings.cacheWarming = "streaming";
  atomicWriteJson(piSettingsPath, piSettings);
  console.log("[Pi CLI] Registered package in ~/.pi/agent/settings.json ->", PLUGIN_SLASH);
} else {
  console.log("[Pi CLI] ~/.pi/agent not found; skipped.");
}

// 4. Install global `kv-cache-guard` CLI shim on PATH so `kv-cache-guard` and `kv-cache-guard doctor` work from anywhere
try {
  if (process.platform === "win32") {
    const npmBin = path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "npm");
    if (fs.existsSync(npmBin)) {
      fs.writeFileSync(
        path.join(npmBin, "kv-cache-guard.cmd"),
        `@ECHO off\r\nnode "${PLUGIN_ROOT}\\adapters\\cli.mjs" %*\r\n`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(npmBin, "kv-cache-guard"),
        `#!/bin/sh\nexec node "${PLUGIN_SLASH}/adapters/cli.mjs" "$@"\n`,
        "utf8"
      );
      console.log("[CLI] Installed global command: kv-cache-guard (report | doctor)");
    }
  } else {
    const localBin = path.join(HOME, ".local", "bin");
    fs.mkdirSync(localBin, { recursive: true });
    const binPath = path.join(localBin, "kv-cache-guard");
    fs.writeFileSync(binPath, `#!/usr/bin/env bash\nexec node "${PLUGIN_SLASH}/adapters/cli.mjs" "$@"\n`, { mode: 0o755 });
    fs.chmodSync(binPath, 0o755);
    console.log("[CLI] Installed global command:", binPath, "(report | doctor)");
  }
} catch {}
