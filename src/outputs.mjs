// Should long command output go to a file sooner? Claude Code shows Claude up to 30,000 characters of a command's
// output. Above that limit (setting `bashOutputMaxChars`) Claude gets a short preview and the path of a file with the
// rest. A lower limit keeps text out of the chat, but costs extra steps whenever Claude opens that file or runs the
// command again. How often that happens differs per user and is visible in the logs. So the limit goes down one step at
// a time, only on evidence from the step before, and up again when a step does not pay.

import { draws, extraStep, sum } from "./compaction.mjs";

const STEPS = [30_000, 20_000, 15_000, 12_000, 10_000, 8_000]; // the first is Claude Code's own limit
const PREVIEW = 2_200; // characters Claude still gets
const CHARS_PER_TOKEN = 2.274; // measured on command output
export const ENOUGH = 40; // cut outputs needed to judge the next step by
const A_FEW = 10; // cut outputs needed to take a step back
const CAUTION = 1.5; // a step must still pay if Claude needs the text this much more often than seen so far
const RETRY_MS = 8 * 7 * 86_400_000;

/** Every long command output in the logs, with what sending it to a file saves and what going back to it costs. */
export function longOutputs(log) {
  return log.threads.flatMap((thread) =>
    thread.outputs.list.flatMap((o) => {
      const next = thread.calls[o.at]; // the request that Claude first saw it in
      if (!next?.own || !next.rates) return [];
      return {
        thread, at: o.at, time: o.time, size: o.size, cut: o.file !== null,
        steps: o.steps.size, back: Math.min(1.5, o.back / o.size),
        saves: ((o.size - PREVIEW) / CHARS_PER_TOKEN) * thread.lifetime[o.at],
        step: extraStep(next),
        reread: (o.size / CHARS_PER_TOKEN) * thread.lifetime[Math.min(o.at + 1, thread.calls.length - 1)],
      };
    })
  );
}

/** The step to go on from when the user hands over a limit: the next one up, or null, Claude Code's own, above the first. */
export const stepFor = (limit) => (limit > 0 && STEPS.slice(1).findLast((step) => step >= limit)) || null;

const mean = (list, key) => (list.length > 0 ? sum(list.map((o) => o[key])) / list.length : 0);
/** Net saving of sending `outputs` to files when Claude goes back as often as it did after those in `seen`. */
const net = (outputs, seen, times = 1) =>
  sum(outputs.map((o) => o.saves)) - times * (mean(seen, "steps") * sum(outputs.map((o) => o.step)) + mean(seen, "back") * sum(outputs.map((o) => o.reread)));

/**
 * The limit to use from now on; null is Claude Code's own. `limit` is what this plugin set, `since` when, and `avoid`
 * maps limits that did not pay to the time until which they are not tried again. Times that only a wrong clock can have
 * written are ignored.
 */
export function chooseLimit(outputs, { limit = null, since = 0, avoid = {} } = {}, now = Date.now()) {
  const i = STEPS.indexOf(limit ?? STEPS[0]);
  const stay = { value: limit, avoid };
  if (i < 0) return stay;
  // Outputs that only this limit sends to a file, or for the first step those over Claude Code's own limit.
  const from = since <= now ? since : 0;
  const seen = outputs.filter((o) => o.cut && o.time >= from && o.size > STEPS[i] && (i === 0 || o.size <= STEPS[i - 1]));
  if (i > 0 && seen.length >= A_FEW) {
    const real = seen.map((o) => o.saves - o.steps * o.step - o.back * o.reread);
    if (draws(real.length, (pick) => sum(pick(real)), 0.5) < 0) return { value: i === 1 ? null : STEPS[i - 1], avoid: { ...avoid, [limit]: now + RETRY_MS } };
  }
  const next = STEPS[i + 1];
  if (!next || (avoid[next] > now && avoid[next] <= now + RETRY_MS) || seen.length < ENOUGH) return stay;
  const more = outputs.filter((o) => !o.cut && o.size > next && o.size <= STEPS[i]);
  return draws(seen.length, (pick) => net(more, pick(seen), CAUTION), 0.05) > 0 ? { value: next, avoid } : stay;
}

/**
 * What `limit` would do to the outputs that Claude got in full: its net saving, and per chat what changes, for the
 * replay in compaction.mjs. `seen` are the cut outputs that tell how often Claude goes back.
 */
export function limitEffect(outputs, limit, seen) {
  const sent = outputs.filter((o) => !o.cut && limit !== null && o.size > limit);
  const chats = new Map();
  const add = (map, at, amount) => map.set(at, (map.get(at) || 0) + amount);
  for (const { thread, at, size } of sent) {
    if (!chats.has(thread)) chats.set(thread, { once: new Map(), steps: new Map() });
    const { once, steps } = chats.get(thread);
    add(once, at, (size - PREVIEW) / CHARS_PER_TOKEN);
    add(once, Math.min(at + 1, thread.calls.length - 1), (-mean(seen, "back") * size) / CHARS_PER_TOKEN);
    add(steps, at, mean(seen, "steps"));
  }
  return { gain: net(sent, seen), chats };
}
