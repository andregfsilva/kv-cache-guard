// Pi native package extension adapter for kv-cache-guard.
// Uses a relative import into ../src/engine.mjs so the plugin folder remains portable.

import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildCompactionBrief,
  evaluateCacheWarm,
  evaluatePreTool,
  loadSessionState,
  markCompactionComplete,
  projectOutputText,
  recordPostTool,
  recordTurnUsage,
  recordUserPrompt,
  resetEpoch,
} from "../src/engine.mjs";

const fallbackSessionKeys = new WeakMap<object, string>();
const adapterInstanceNonce = randomUUID();
let nextFallbackSessionId = 1;

function sessionKey(ctx: { sessionManager?: { getSessionFile?: () => string | undefined }; cwd: string }): string {
  const file = ctx.sessionManager?.getSessionFile?.() || "";
  if (file) {
    const slash = file.split("\\").join("/");
    const base = slash.split("/").at(-1) || "pi-session";
    return base.endsWith(".jsonl") ? base.slice(0, -6) : base;
  }
  // Assumption: without a session file, Pi keeps one sessionManager object for that session lifetime;
  // if it has no manager, Pi keeps the same context object for that lifetime. The process nonce prevents
  // a later process from reopening this process's persisted ledger.
  const owner = ctx.sessionManager || ctx;
  const previous = fallbackSessionKeys.get(owner);
  if (previous) return previous;
  const key = `pi-${adapterInstanceNonce}-${nextFallbackSessionId}`;
  nextFallbackSessionId += 1;
  fallbackSessionKeys.set(owner, key);
  return key;
}

function replaceInputInPlace(target: Record<string, unknown>, replacement: Record<string, unknown>) {
  for (const key of Object.keys(target)) delete target[key];
  for (const key of Object.keys(replacement)) {
    Object.defineProperty(target, key, {
      value: replacement[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

export default function (pi: ExtensionAPI) {
  const compactInFlight = new Set<string>();
  const pendingAutoCompactEpoch = new Map<string, number>();
  const clearCompactionState = (sid: string) => {
    compactInFlight.delete(sid);
    pendingAutoCompactEpoch.delete(sid);
  };
  // Auto-compaction success is one session-owned fact: either success signal may arrive first,
  // but only the first signal consumes the pending epoch. Manual compaction has no pending epoch.
  const acknowledgeAutoCompaction = (sid: string, cwd: string) => {
    const epoch = pendingAutoCompactEpoch.get(sid);
    if (epoch === undefined) return false;
    pendingAutoCompactEpoch.delete(sid);
    markCompactionComplete("pi", sid, cwd, epoch);
    return true;
  };

  pi.registerCommand("kv", {
    description: "Show live KV-cache working-set vs dead-prefix metrics",
    handler: async (_args, ctx) => {
      const sid = sessionKey(ctx);
      const st = loadSessionState("pi", sid, ctx.cwd);
      ctx.ui.notify(
        `KV epoch #${st.epochId}: ctx=${Math.round(st.contextTokens / 1000)}k ` +
          `(live=${Math.round(st.liveWorkingSetTokens / 1000)}k, dead=${Math.round(st.deadPrefixTokens / 1000)}k) | ` +
          `casHits=${st.stats.duplicateReadsShortCircuited}, rewritten=${st.stats.inputsRewritten}, ` +
          `projected=${st.stats.projectedOutputs}, estimated tokens saved=${Math.round(st.stats.tokensSavedEst / 1000)}k, ` +
          `observed cost=${typeof st.stats.observedCost === "number" ? st.stats.observedCost.toFixed(4) : "unavailable"}`,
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
        if (decision.rewrite.fullInput && !Array.isArray(decision.rewrite.fullInput)) {
          replaceInputInPlace(input, decision.rewrite.fullInput as Record<string, unknown>);
        }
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

      const projectable = new Set(["bash", "powershell", "grep", "find", "ls", "codemode", "read"]);
      if (!projectable.has(event.toolName) || !Array.isArray(event.content)) return;

      let anyChanged = false;
      const nextContent = event.content.map((part) => {
        if (part.type !== "text" || typeof part.text !== "string") return part;
        if (event.toolName === "read" && part.text.length <= 24 * 1024) return part;
        const proj = projectOutputText(part.text, { harness: "pi", sessionId: sid, cwd: ctx.cwd, toolName: event.toolName });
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
        const extra = `Preserve the supplied working-set metadata, including file paths, edits, error traps, and user requests:\n\n${brief}`;
        event.customInstructions = event.customInstructions
          ? `${event.customInstructions}\n\n${extra}`
          : extra;
      }
    } catch {}
  });

  pi.on("session_compact", (_event, ctx) => {
    const sid = sessionKey(ctx);
    try {
      acknowledgeAutoCompaction(sid, ctx.cwd);
      resetEpoch("pi", sid, ctx.cwd);
    } finally {
      clearCompactionState(sid);
    }
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    clearCompactionState(sessionKey(ctx));
  });

  pi.on("session_shutdown", (_event, ctx) => {
    clearCompactionState(sessionKey(ctx));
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
          cost?: {
            total?: number;
          };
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
        observedCost: typeof u.cost?.total === "number" && Number.isFinite(u.cost.total)
          ? u.cost.total
          : null,
      });

      const savedK = Math.round((turn.state.stats.tokensSavedEst || 0) / 1000);
      const costText = typeof turn.state.stats.observedCost === "number"
        ? ` · cost ${turn.state.stats.observedCost.toFixed(4)}`
        : "";
      ctx.ui.setStatus(
        "kv-cache-guard",
        `KV ${Math.round(turn.state.contextTokens / 1000)}k (live ${Math.round(turn.liveTokens / 1000)}k · dead ${Math.round(turn.deadTokens / 1000)}k · estimated -${savedK}k${costText})`
      );

      if (turn.shouldAutoCompact && !compactInFlight.has(sid) && ctx.isIdle()) {
        compactInFlight.add(sid);
        try {
          const brief = buildCompactionBrief("pi", sid, ctx.cwd);
          pendingAutoCompactEpoch.set(sid, turn.state.epochId);
          ctx.compact({
            customInstructions: `Preserve the supplied working-set metadata:\n\n${brief}`,
            onComplete: () => {
              acknowledgeAutoCompaction(sid, ctx.cwd);
              clearCompactionState(sid);
            },
            onError: () => {
              clearCompactionState(sid);
            },
          });
        } catch {
          clearCompactionState(sid);
        }
      }
    } catch {}
  });
}
