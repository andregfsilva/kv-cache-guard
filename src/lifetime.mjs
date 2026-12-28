// How long should the prompt cache live, five minutes or an hour? Text costs 1.6 times as much to write for an hour.
// After a pause that outlives the cache, the whole chat has to be written again. The logs hold every pause, so each chat
// can be priced both ways.

import { WORTH_IT, holds, sum } from "./compaction.mjs";
import { price } from "./usage.mjs";

const [FIVE_MINUTES, HOUR] = [300, 3600]; // in seconds
const isPriced = (call) => call.own && call.rates;

/** Was most of this chat written for an hour? */
const hadHour = ({ calls }) => sum(calls.map((call) => (call.own ? call.w1 - call.w5 : 0))) > 0;

/**
 * The requests of a chat as they would have been with a cache that lives an hour (`hour`), or five minutes. What the
 * logs cannot tell counts against five minutes. The start that a chat shares with others is then written again. So is a
 * chat that was summarised after a pause: Claude Code does that by itself only while the cache lives an hour.
 */
export function withLifetime(thread, hour) {
  if (hour === hadHour(thread)) return thread.calls;
  let prev = null;
  return thread.calls.map((call) => {
    const before = prev;
    prev = call;
    if (!isPriced(call)) return call;
    const paused = call.gap > FIVE_MINUTES;
    const goesOn = before?.epoch === call.epoch;
    let again = 0; // tokens that are written instead of read; negative: read instead of written
    if (!hour && (!before || (goesOn && paused))) again = call.read;
    if (hour && goesOn && paused && call.gap <= HOUR && call.cause !== "model") again = -Math.min(call.lost, call.w5);
    const summarised = !hour && before && !goesOn && paused ? before.size : 0;
    const written = call.w5 + call.w1 + again + summarised;
    const next = { ...call, read: call.read - again, w5: hour ? 0 : written, w1: hour ? written : 0, lost: call.lost + again };
    return { ...next, ...price(next, call.model, !hour), size: call.size };
  });
}

/**
 * The lifetime that suits the pauses in main chats, or in subagents. `gains` holds what each would have saved compared
 * with what was at work, as a share of all cost. `value` is the better one, but only when it saves more than 2%, on the
 * older 60% of the chats and on the newest 40%, and in 95% of random draws.
 *
 * By itself, Claude Code asks for an hour on a subscription only, and how a plan counts the higher price is not
 * documented. So five minutes must pay even if only half of that price counts.
 */
export function chooseLifetime(log, total, sub) {
  const threads = log.threads.filter((thread) => thread.sub === sub && thread.calls.some(isPriced)).sort((a, b) => a.calls[0].t - b.calls[0].t);
  const perChat = (of, callsOf = ({ calls }) => calls) => threads.map((thread) => sum(callsOf(thread).filter(isPriced).map(of)));
  const share = (list) => (total > 0 ? sum(list) / total : 0);
  const now = perChat((call) => call.cost);
  const saved = (hour) => perChat((call) => call.cost, (thread) => withLifetime(thread, hour)).map((cost, i) => now[i] - cost);
  const [short, long] = [saved(false), saved(true)];
  const gains = { "5m": share(short), "1h": share(long) };
  const best = gains["5m"] > gains["1h"] ? "5m" : "1h";
  const halfOfIt = perChat((call) => (call.w1 * (call.rates[2] - call.rates[1])) / 2e6);
  const careful = best === "1h" ? long : short.map((gain, i) => gain - halfOfIt[i]);
  return {
    chats: threads.length,
    now: sum(perChat((call) => call.w1 - call.w5)) > 0 ? "1h" : "5m",
    gains, best,
    value: share(careful) > WORTH_IT && holds(careful) ? best : null,
  };
}
