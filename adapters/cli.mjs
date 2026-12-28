#!/usr/bin/env node
// Protocol adapter for command-hook harnesses (Claude Code & Antigravity) + telemetry CLI.
// Speaks each harness's native JSON hook contract silently (zero prose advisories).

import fs from "node:fs";
import process from "node:process";
import {
  buildCompactionBrief,
  evaluatePreTool,
  loadSessionState,
  printDoctor,
  printReport,
  projectOutputText,
  recordPostTool,
  recordTurnUsage,
  recordUserPrompt,
  resetEpoch,
  saveWorkingSetMarkdown,
} from "../src/engine.mjs";

function readTailUsageFromClaudeTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const st = fs.statSync(transcriptPath);
    const chunkBytes = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(chunkBytes);
    try {
      fs.readSync(fd, buf, 0, chunkBytes, st.size - chunkBytes);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      try {
        const row = JSON.parse(l);
        if (row.type === "assistant" && row.isSidechain !== true && row.message?.usage) {
          const u = row.message.usage;
          return {
            model: row.message.model || "",
            inputTokens: Number(u.input_tokens) || 0,
            cacheWriteTokens: Number(u.cache_creation_input_tokens) || 0,
            cacheReadTokens: Number(u.cache_read_input_tokens) || 0,
            outputTokens: Number(u.output_tokens) || 0,
          };
        }
      } catch {}
    }
  } catch {}
  return null;
}

function handleClaudeHook(call) {
  const event = call.hook_event_name;
  const sessionId = call.session_id || "default";
  const cwd = call.cwd || process.cwd();
  const transcriptPath = String(call.transcript_path || "");
  const isSubagent = transcriptPath.split("\\").join("/").includes("/subagents/");

  if (event === "SessionStart") {
    if (call.source === "compact" || call.source === "clear") {
      const brief = call.source === "compact" ? buildCompactionBrief("claude", sessionId, cwd) : "";
      resetEpoch("claude", sessionId, cwd);
      if (call.source === "compact" && brief.trim()) {
        return {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: brief,
          },
        };
      }
    } else if (call.source === "resume") {
      saveWorkingSetMarkdown("claude", sessionId, cwd);
    }
    return null;
  }

  if (event === "PreCompact") {
    saveWorkingSetMarkdown("claude", sessionId, cwd);
    return null;
  }

  if (event === "UserPromptSubmit") {
    if (call.prompt) recordUserPrompt("claude", sessionId, cwd, call.prompt);
    return null;
  }

  if (event === "PreToolUse") {
    const toolName = call.tool_name || "";
    const input = call.tool_input || {};
    const filePath = input.file_path || input.path || input.notebook_path;
    const offset = Number(input.offset) || 1;
    const limit = Number(input.limit) || 0;
    const startLine = offset;
    const endLine = limit > 0 ? offset + limit - 1 : 0;

    const decision = evaluatePreTool({
      harness: "claude",
      sessionId,
      cwd,
      toolName,
      filePath,
      startLine,
      endLine,
      command: input.command,
      rawInput: input,
    });

    if (!decision.allow) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: decision.reason,
        },
      };
    }

    if (decision.rewrite) {
      const updatedInput = decision.rewrite.fullInput ? decision.rewrite.fullInput : { ...input };
      if (decision.rewrite.command !== undefined) {
        updatedInput.command = decision.rewrite.command;
      }
      if (decision.rewrite.startLine !== undefined && decision.rewrite.endLine !== undefined) {
        updatedInput.offset = decision.rewrite.startLine;
        updatedInput.limit = decision.rewrite.endLine - decision.rewrite.startLine + 1;
      }
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput,
        },
      };
    }
    return null;
  }

  if (event === "PostToolUse" || event === "PostToolUseFailure") {
    const toolName = call.tool_name || "";
    const input = call.tool_input || {};
    const filePath = input.file_path || input.path || input.notebook_path;
    const respStr = typeof call.tool_response === "string" ? call.tool_response : JSON.stringify(call.tool_response || call.error || "");
    const isError =
      event === "PostToolUseFailure" ||
      Boolean(call.tool_response?.is_error) ||
      respStr.includes('"is_error":true');

    recordPostTool({
      harness: "claude",
      sessionId,
      cwd,
      toolName,
      filePath,
      isError,
      errorMessage: isError ? respStr.slice(0, 240) : "",
    });

    if (!isSubagent && transcriptPath) {
      const usage = readTailUsageFromClaudeTranscript(transcriptPath);
      if (usage) {
        recordTurnUsage({
          harness: "claude",
          sessionId,
          cwd,
          autoCompactCapable: false,
          ...usage,
        });
      }
    }
    return null;
  }

  return null;
}

function handleClaudeStatus(call) {
  const sessionId = call.session_id || "default";
  const cwd = call.cwd || process.cwd();
  const usage = readTailUsageFromClaudeTranscript(call.transcript_path);
  const state = loadSessionState("claude", sessionId, cwd);
  const ctx = usage
    ? usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens
    : state.contextTokens;
  const live = Math.min(ctx, Math.max(18_000, state.liveWorkingSetTokens));
  const dead = Math.max(0, ctx - live);
  const savedK = Math.round((state.stats.tokensSavedEst || 0) / 1000);
  const hits = state.stats.duplicateReadsShortCircuited || 0;
  process.stdout.write(
    `KV ${Math.round(ctx / 1000)}k (live ${Math.round(live / 1000)}k · dead ${Math.round(dead / 1000)}k) | cas ${hits} (-${savedK}k)\n`
  );
}

function handleAgyHook(call) {
  const event = call.hookEventName;
  const sessionId = call.conversationId || "default";
  const cwd = call.cwd || (Array.isArray(call.workspacePaths) && call.workspacePaths[0]) || process.cwd();

  if (call.lastUserInput) {
    recordUserPrompt("agy", sessionId, cwd, call.lastUserInput);
  }

  if (event === "PreToolUse") {
    const tc = call.toolCall || {};
    const toolName = tc.name || "";
    const args = tc.args || {};
    const filePath = args.Path || args.AbsolutePath || args.file_path || args.path;
    const startLine = Number(args.StartLine || args.StartLineNumber || args.offset) || 1;
    const endLine = Number(args.EndLine || args.EndLineNumber) || 0;
    const command = args.CommandLine || args.command;

    const decision = evaluatePreTool({
      harness: "agy",
      sessionId,
      cwd,
      toolName,
      filePath,
      startLine,
      endLine,
      command,
      rawInput: args,
    });

    if (!decision.allow) {
      return { decision: "deny", reason: decision.reason };
    }

    if (decision.rewrite) {
      const overwrite = {};
      if (decision.rewrite.command !== undefined) {
        overwrite[args.CommandLine !== undefined ? "CommandLine" : "command"] = decision.rewrite.command;
      }
      if (decision.rewrite.startLine !== undefined && decision.rewrite.endLine !== undefined) {
        overwrite.StartLine = decision.rewrite.startLine;
        overwrite.EndLine = decision.rewrite.endLine;
      }
      if (decision.rewrite.agyImageMedium) {
        overwrite.ImageOptions = { MediaResolution: "medium" };
      }
      if (decision.rewrite.agyDocLow) {
        overwrite.DocumentOptions = { MediaResolution: "low" };
      }
      return { decision: "allow", overwrite };
    }
    return { decision: "allow" };
  }

  if (event === "PostToolUse") {
    const tc = call.toolCall || {};
    const args = tc.args || {};
    const filePath = args.Path || args.AbsolutePath || args.file_path || args.path;
    recordPostTool({
      harness: "agy",
      sessionId,
      cwd,
      toolName: tc.name || "",
      filePath,
      isError: Boolean(call.error),
      errorMessage: call.error || "",
    });
    return {};
  }

  return {};
}

async function readStdinText() {
  let out = "";
  for await (const chunk of process.stdin) out += chunk;
  return out;
}

const cmd = process.argv[2] || "report";
try {
  if (cmd === "report" || cmd === "status") {
    printReport();
  } else if (cmd === "doctor") {
    printDoctor();
  } else if (cmd === "clip") {
    const raw = await readStdinText();
    process.stdout.write(projectOutputText(raw).text);
  } else if (cmd === "claude-status") {
    const raw = await readStdinText();
    if (raw.trim()) handleClaudeStatus(JSON.parse(raw));
  } else if (cmd === "claude-hook") {
    const raw = await readStdinText();
    if (raw.trim()) {
      const res = handleClaudeHook(JSON.parse(raw));
      if (res !== null && res !== undefined) process.stdout.write(JSON.stringify(res));
    }
  } else if (cmd === "agy-hook") {
    const raw = await readStdinText();
    const res = raw.trim() ? handleAgyHook(JSON.parse(raw)) : {};
    process.stdout.write(JSON.stringify(res ?? {}));
  }
} catch {
  if (cmd === "agy-hook") process.stdout.write("{}");
}
