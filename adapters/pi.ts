// Pi native package extension adapter for kv-cache-guard.
// Uses relative import into ../src/engine.mjs so the plugin folder is 100% portable.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildCompactionBrief,
  evaluateCacheWarm,
  evaluatePreTool,
  loadSessionState,
  projectOutputText,
  recordPostTool,
  recordTurnUsage,
  recordUserPrompt,
  resetEpoch,
} from "../src/engine.mjs";

function sessionKey(ctx: { sessionManager?: { getSessionFile?: () => string | undefined }; cwd: string }): string {
  const file = ctx.sessionManager?.getSessionFile?.() || "";
  if (file) {
    const slash = file.split("\\").join("/");
    const base = slash.split("/").at(-1) || "pi-session";
    return base.endsWith(".jsonl") ? base.slice(0, -6) : base;
  }
  return `pi-${ctx.cwd.split("\\").join("/").split("/").at(-1) || "default"}`;
}

export default function (pi: ExtensionAPI) {
  let compactInFlight = false;

  pi.registerCommand("kv", {
    description: "Show live KV-cache working-set vs dead-prefix metrics",
    handler: async (_args, ctx) => {
      const sid = sessionKey(ctx);
      const st = loadSessionState("pi", sid, ctx.cwd);
      ctx.ui.notify(
        `KV epoch #${st.epochId}: ctx=${Math.round(st.contextTokens / 1000)}k ` +
          `(live=${Math.round(st.liveWorkingSetTokens / 1000)}k, dead=${Math.round(st.deadPrefixTokens / 1000)}k) | ` +
          `casHits=${st.stats.duplicateReadsShortCircuited}, rewritten=${st.stats.inputsRewritten}, ` +
          `projected=${st.stats.projectedOutputs}, saved=~${Math.round(st.stats.tokensSavedEst / 1000)}k`,
        "info"
      );
    },
  });

  // Never mutate systemPrompt (preserves token-0 KV prefix stability)
  pi.on("before_agent_start", (event, ctx) => {
    try {
      recordUserPrompt("pi", sessionKey(ctx), ctx.cwd, event.prompt);
    } catch {}
  });

  // Automatic argument rewriting + unchanged-file KV-CAS short-circuit
  pi.on("tool_call", (event, ctx) => {
    try {
      const sid = sessionKey(ctx);
      const input = (event.input || {}) as Record<string, unknown>;
      const filePath = typeof input.path === "string" ? input.path : undefined;
      const offset = Number(input.offset) || 1;
      const limit = Number(input.limit) || 0;
      const startLine = offset;
      const endLine = limit > 0 ? offset + limit - 1 : 0;
      const command = typeof input.command === "string" ? input.command : undefined;

      const decision = evaluatePreTool({
        harness: "pi",
        sessionId: sid,
        cwd: ctx.cwd,
        toolName: event.toolName,
        filePath,
        startLine,
        endLine,
        command,
        rawInput: input,
      });

      if (!decision.allow) {
        return { block: true, reason: decision.reason };
      }

      if (decision.rewrite) {
        if (decision.rewrite.command !== undefined) {
          input.command = decision.rewrite.command;
        }
        if (decision.rewrite.startLine !== undefined && decision.rewrite.endLine !== undefined) {
          input.offset = decision.rewrite.startLine;
          input.limit = decision.rewrite.endLine - decision.rewrite.startLine + 1;
        }
      }
    } catch {}
  });

  // In-flight deterministic output projection before tool output enters the KV prefix
  pi.on("tool_result", (event, ctx) => {
    try {
      const sid = sessionKey(ctx);
      const input = (event.input || {}) as Record<string, unknown>;
      const filePath = typeof input.path === "string" ? input.path : undefined;

      let errText = "";
      if (event.isError && Array.isArray(event.content)) {
        const firstText = event.content.find((c): c is { type: "text"; text: string } => c.type === "text");
        if (firstText) errText = firstText.text.slice(0, 240);
      }

      recordPostTool({
        harness: "pi",
        sessionId: sid,
        cwd: ctx.cwd,
        toolName: event.toolName,
        filePath,
        isError: event.isError,
        errorMessage: errText,
      });

      const projectable = new Set(["bash", "powershell", "grep", "find", "ls"]);
      if (!projectable.has(event.toolName) || !Array.isArray(event.content)) return;

      let anyChanged = false;
      const nextContent = event.content.map((part) => {
        if (part.type !== "text" || typeof part.text !== "string") return part;
        const proj = projectOutputText(part.text, { harness: "pi", sessionId: sid, cwd: ctx.cwd });
        if (proj.changed) {
          anyChanged = true;
          return { ...part, text: proj.text };
        }
        return part;
      });

      if (anyChanged) {
        return event.structuredContent !== undefined
          ? { content: nextContent, structuredContent: event.structuredContent }
          : { content: nextContent };
      }
    } catch {}
  });

  // Stop background CacheWarmer pings on dead-weight prefixes
  pi.on("cache_warming_decision", (_event, ctx) => {
    try {
      if (evaluateCacheWarm("pi", sessionKey(ctx), ctx.cwd) === "stop") {
        return { action: "stop" };
      }
    } catch {}
  });

  // Automatically preserve Working-Set Ledger across in-session compactions
  pi.on("session_before_compact", (event, ctx) => {
    try {
      const brief = buildCompactionBrief("pi", sessionKey(ctx), ctx.cwd);
      if (brief.trim()) {
        const extra = `Preserve every exact file path, edit, error trap, and user request from this Working-Set State:\n\n${brief}`;
        event.customInstructions = event.customInstructions
          ? `${event.customInstructions}\n\n${extra}`
          : extra;
      }
    } catch {}
  });

  pi.on("session_compact", (_event, ctx) => {
    compactInFlight = false;
    try {
      resetEpoch("pi", sessionKey(ctx), ctx.cwd);
    } catch {}
  });

  // Automatic ski-rental programmatic compaction via Pi harness API
  pi.on("turn_end", (event, ctx) => {
    try {
      const sid = sessionKey(ctx);
      const msg = event.message as {
        model?: string;
        usage?: {
          input?: number;
          input_tokens?: number;
          cacheWrite?: number;
          cache_creation_input_tokens?: number;
          cacheRead?: number;
          cache_read_input_tokens?: number;
          output?: number;
          output_tokens?: number;
        };
      };
      const u = msg?.usage;
      if (!u) return;

      const turn = recordTurnUsage({
        harness: "pi",
        sessionId: sid,
        cwd: ctx.cwd,
        autoCompactCapable: true,
        model: msg.model || ctx.model?.id || "",
        inputTokens: u.input ?? u.input_tokens ?? 0,
        cacheWriteTokens: u.cacheWrite ?? u.cache_creation_input_tokens ?? 0,
        cacheReadTokens: u.cacheRead ?? u.cache_read_input_tokens ?? 0,
        outputTokens: u.output ?? u.output_tokens ?? 0,
      });

      const savedK = Math.round((turn.state.stats.tokensSavedEst || 0) / 1000);
      ctx.ui.setStatus(
        "kv-cache-guard",
        `KV ${Math.round(turn.state.contextTokens / 1000)}k (live ${Math.round(turn.liveTokens / 1000)}k · dead ${Math.round(turn.deadTokens / 1000)}k · -${savedK}k)`
      );

      if (turn.shouldAutoCompact && !compactInFlight && ctx.isIdle()) {
        compactInFlight = true;
        const brief = buildCompactionBrief("pi", sid, ctx.cwd);
        ctx.compact({
          customInstructions: `Preserve 100% of this Working-Set State verbatim:\n\n${brief}`,
          onComplete: () => { compactInFlight = false; },
          onError: () => { compactInFlight = false; },
        });
      }
    } catch {}
  });
}
