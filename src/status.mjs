// The optional Claude Code status line: context size, time left before the cache expires, cost of a rebuild.

import fs from "node:fs";
import { modelName, ratesOf } from "./usage.mjs";

const TAIL_BYTES = 512 * 1024;

/** The last answer in a transcript, and whether its cache was written for an hour. */
function lastAnswer(file) {
  let handle;
  try {
    handle = fs.openSync(file, "r");
    const { size } = fs.fstatSync(handle);
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(handle, tail, 0, tail.length, size - tail.length);
    let answer = null;
    for (const line of tail.toString("utf8").split("\n").reverse()) {
      if (!line.includes('"type":"assistant"')) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // the first line of the tail is usually cut
      }
      const usage = row.message?.usage;
      if (!usage || row.isSidechain || row.message.model === "<synthetic>") continue;
      answer ??= { at: Date.parse(row.timestamp) || 0, model: row.message.model, usage, hour: null };
      const written = Number(usage.cache_creation_input_tokens) || 0;
      if (written > 0) {
        answer.hour = 2 * (Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0) >= written;
        break;
      }
    }
    return answer;
  } catch {
    return null;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

export function statusText(call, now = Date.now()) {
  const answer = lastAnswer(call.transcript_path);
  if (!answer) return "cache: no answer yet";
  const { usage } = answer;
  const tokens = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].reduce((sum, key) => sum + (Number(usage[key]) || 0), 0);
  const rates = ratesOf(modelName(answer.model), tokens, usage.speed === "fast");
  const parts = [`context ${Math.round(tokens / 1000)}k`];
  if (answer.hour !== null && answer.at) {
    const left = Math.floor((Math.min(answer.at, now) + (answer.hour ? 3600_000 : 300_000) - now) / 60_000);
    parts.push(left >= 1 ? `cache ${left} min left` : left === 0 ? "cache under 1 min left" : "cache expired");
    if (rates) parts.push(`rebuild ~$${((tokens * rates[answer.hour ? 2 : 1]) / 1e6).toFixed(2)} at list price`);
  }
  return parts.join(" · ");
}
