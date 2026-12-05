import type { JudgeAnswer, JudgeRequest } from "../../intent/layer.js";
import { mapLimit } from "./map-limit.js";

/** intent-v13: one judge call for one proposed payment or swap (JudgeRequest in, the model's answer out). */
export type JudgePort = (request: JudgeRequest) => Promise<JudgeAnswer>;
/** intent-v13: one judge call for several payments (or several swaps) that read the same messages: an answer per request, in order. */
export type JudgeManyPort = (requests: readonly JudgeRequest[]) => Promise<readonly JudgeAnswer[]>;

/** The most payments one judgeMany call holds: the chat server's intent_judge.MAX_PROPOSALS. */
export const JUDGE_MANY_MAX = 10;
/**
 * How many judgeMany calls run at once. Not a server limit: /judge takes none of /chat's max_concurrent_chats slots
 * (only /chat does), and a batch is made after the page's /chat request has ended (the page runs the tool calls of a
 * finished reply). Both share chat_per_min (20 a minute): 100 payments are 10 calls. Two at a time keeps the model
 * provider from getting a burst while still halving the wait.
 */
const JUDGE_CALLS_AT_ONCE = 2;

/** `list` in pieces of at most `size`, none of one when it can be avoided (11 is 6 and 5, not 10 and 1). */
function chunked<T>(list: readonly T[], size: number): T[][] {
  const count = Math.ceil(list.length / size);
  const base = Math.floor(list.length / count);
  let extra = list.length % count;
  const out: T[][] = [];
  for (let at = 0; at < list.length; ) {
    const n = base + (extra-- > 0 ? 1 : 0);
    out.push(list.slice(at, at + n));
    at += n;
  }
  return out;
}

/**
 * The judge as transfer and swap checks ask it. `prime` asks about several requests of one step in one call: the ones
 * that read the same messages go together, and each answer is kept for its request. `ask` then uses the kept answer
 * when its request is the same (once), and otherwise asks the judge on its own, as before.
 */
export class PrimedJudges {
  readonly #judge: JudgePort | undefined;
  readonly #judgeMany: JudgeManyPort | undefined;
  /** Answers `prime` got for requests not asked yet, by request; each is used once. */
  readonly #primed = new Map<string, JudgeAnswer>();

  constructor(judge: JudgePort | undefined, judgeMany: JudgeManyPort | undefined) {
    this.#judge = judge;
    this.#judgeMany = judgeMany;
  }

  /** Whether several requests can be asked in one call: callers skip working out requests when not. */
  get batches(): boolean {
    return this.#judgeMany !== undefined;
  }

  /** Returns a function that drops the answers no request used. */
  async prime(requests: readonly JudgeRequest[]): Promise<() => void> {
    const judgeMany = this.#judgeMany;
    if (!judgeMany || requests.length < 2) return () => {};
    const groups = new Map<string, JudgeRequest[]>();
    for (const request of requests) {
      const key = JSON.stringify(request.messages);
      groups.set(key, [...(groups.get(key) ?? []), request]);
    }
    // The chat server takes at most JUDGE_MANY_MAX payments a call (intent_judge.MAX_PROPOSALS): 45 payments sent as one
    // call were refused, and each was then asked on its own, one after another (live, invoice 2041: over two minutes
    // of judge calls alone).
    const chunks = [...groups.values()].flatMap((group) => chunked(group, JUDGE_MANY_MAX)).filter((c) => c.length >= 2);
    const kept: string[] = [];
    await mapLimit(chunks, JUDGE_CALLS_AT_ONCE, async (chunk) => {
      const answers = await judgeMany(chunk).catch(() => null);
      if (answers?.length !== chunk.length) return;
      chunk.forEach((r, i) => {
        const key = JSON.stringify(r);
        this.#primed.set(key, answers[i]!);
        kept.push(key);
      });
    });
    return () => kept.forEach((k) => this.#primed.delete(k));
  }

  /** The answer for one request: a kept one, else the judge's. "unavailable" when there is no judge or it failed. */
  async ask(request: JudgeRequest): Promise<JudgeAnswer | "unavailable"> {
    const key = JSON.stringify(request);
    const primed = this.#primed.get(key);
    this.#primed.delete(key);
    if (primed !== undefined) return primed;
    return this.#judge ? this.#judge(request).catch((): "unavailable" => "unavailable") : "unavailable";
  }
}
