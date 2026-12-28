// Pi extension. Imports the engine by relative path, so the plugin folder can stand anywhere.
// Written against Pi 1.12. Nobody measured what these features save in Pi.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FIRST_LINES, Ledger, firstLinesNote, firstLinesOf, locate, trimOutput } from "../src/engine.mjs";

// Pi compacts by itself when the model's window is nearly full. With a very large window that is late and expensive.
const COMPACT_AT = 250_000;
const TRIMMED_TOOLS = new Set(["bash", "powershell", "grep", "find", "ls", "codemode"]);

export default function (pi: ExtensionAPI) {
  const ledgers = new Map<string, Ledger>();
  const notes = new Map<string, string>(); // call id -> what a shortened read left out
  const compacting = new Set<string>();
  let trimmed = 0;

  const sessionOf = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const ledgerOf = (ctx: ExtensionContext) => {
    const id = sessionOf(ctx);
    let ledger = ledgers.get(id);
    if (!ledger) ledgers.set(id, (ledger = new Ledger()));
    return ledger;
  };
  // Results on the active branch, after compaction: only those are what the model still sees.
  const inContext = (ctx: ExtensionContext) => {
    let ids: Set<string> | undefined;
    return (callId: string) => {
      ids ??= new Set(
        ctx.sessionManager.buildContextEntries().flatMap((entry) =>
          entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.toolCallId] : []
        )
      );
      return ids.has(callId);
    };
  };

  pi.registerCommand("kv", {
    description: "Show what kv-cache-guard did in this session",
    handler: async (_args, ctx) => {
      const tokens = ctx.getContextUsage()?.tokens;
      ctx.ui.notify(
        `kv-cache-guard: context ${tokens ? `${Math.round(tokens / 1000)}k tokens` : "unknown"}, ` +
          `${ledgerOf(ctx).skipped} repeated reads skipped, ${trimmed} characters of output trimmed`,
        "info"
      );
    },
  });

  pi.on("tool_call", (event, ctx) => {
    try {
      // A result inside another tool's script does not reach the chat by itself.
      if (event.toolName !== "read" || event.parentToolCallId) return;
      const input = event.input as { path?: string; offset?: number; limit?: number };
      const place = locate(input.path, ctx.cwd);
      if (!place) return;
      const ledger = ledgerOf(ctx);
      if (ledger.isRepeat(place, Number(input.offset) || 1, Number(input.limit) || 0, inContext(ctx))) {
        return {
          block: true,
          reason: "kv-cache-guard: these lines are already in this chat and the file has not changed. Use them; if you cannot find them, repeat this call and it will run.",
        };
      }
      if (input.offset === undefined && input.limit === undefined && !ledger.narrowed.has(place.key) && firstLinesOf(place.file) > 0) {
        ledger.narrowed.add(place.key);
        input.limit = FIRST_LINES;
        notes.set(event.toolCallId, firstLinesNote(place.file, "Repeat the call, or pass offset and limit, for more."));
      }
    } catch {}
  });

  pi.on("tool_result", (event, ctx) => {
    try {
      if (event.parentToolCallId) return;
      const note = notes.get(event.toolCallId);
      notes.delete(event.toolCallId);
      const place = locate((event.input as { path?: string }).path, ctx.cwd);

      if (event.toolName === "read") {
        if (event.isError) return;
        const first = event.content.find((part) => part.type === "text");
        if (place && first?.type === "text") {
          ledgerOf(ctx).delivered(place, Number(event.input.offset) || 1, first.text, event.toolCallId);
        }
        if (!note) return;
        return withStructured(event, [...event.content, { type: "text" as const, text: note }]);
      }
      if ((event.toolName === "edit" || event.toolName === "write") && !event.isError && place) {
        ledgerOf(ctx).edited(place);
        return;
      }
      if (!TRIMMED_TOOLS.has(event.toolName)) return;
      let changed = false;
      const content = event.content.map((part) => {
        if (part.type !== "text") return part;
        const text = trimOutput(part.text);
        if (text === part.text) return part;
        changed = true;
        trimmed += part.text.length - text.length;
        return { ...part, text };
      });
      if (changed) return withStructured(event, content);
    } catch {}
  });

  pi.on("session_compact", (_event, ctx) => {
    compacting.delete(sessionOf(ctx));
    ledgerOf(ctx).forgetReads();
  });
  pi.on("session_tree", (_event, ctx) => ledgerOf(ctx).forgetReads());
  pi.on("session_compact_failed", (_event, ctx) => {
    compacting.delete(sessionOf(ctx));
  });
  pi.on("session_shutdown", (_event, ctx) => {
    ledgers.delete(sessionOf(ctx));
    compacting.delete(sessionOf(ctx));
    notes.clear();
  });

  // Not on turn_end: Pi still counts as busy there.
  pi.on("agent_settled", (event, ctx) => {
    try {
      const id = sessionOf(ctx);
      const tokens = ctx.getContextUsage()?.tokens ?? 0;
      if (event.aborted || tokens < COMPACT_AT || compacting.has(id) || !ctx.isIdle()) return;
      compacting.add(id);
      const done = () => {
        compacting.delete(id);
      };
      ctx.compact({ customInstructions: ledgerOf(ctx).brief() || undefined, onComplete: done, onError: done });
    } catch {
      compacting.delete(sessionOf(ctx));
    }
  });
}

/** Pi drops structuredContent when a handler replaces content without it. */
function withStructured<T>(event: { structuredContent?: unknown }, content: T) {
  return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent as never };
}
