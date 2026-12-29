/**
 * This oracle owns how a call ends when the server goes silent. Wherever that happens, the
 * call settles once: at its timeout, or at the moment the caller cancels. After that nothing
 * is left over: no timer, no further request, no open connection. A controlled clock shows
 * both the settling time and what a real clock would hide, the timers still pending.
 *
 *     dql(client, q, { signal })  then abort       // → rejects at once with signal.reason
 *     const it = ask(client, m); it.return()       // → settles at once, connection closed
 *     dqlParallel(client, [bad, b, c], 1)          // → b and c are never sent
 */
import { ask, crawl, DiffbotClient, dql, dqlParallel } from "@diffbot/typescript";
import { differs, oracleProperty, pass, useOracleClock, withinTurns } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { callNames, calls, outcomeOf, sentOnce, validAnswer, type CallName } from "../support/calls.js";
import { advanceUntil, settle } from "../support/clock.js";
import { delta, json, recordingFetch, type Answer } from "../support/transport.js";

const AUTHORITY =
  "LAW-13, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-13; Andrew Wessels (@shixish), 2026-12-24";

type Stall = "before headers" | "before body" | "mid body";
const stalls: readonly Stall[] = ["before headers", "before body", "mid body"];

/** Counts the connections a stand-in server holds open: a request until its answer ends or is given up. */
function silentServer(stall: Stall, valid: () => Response) {
  const state = { open: 0 };
  const answer: Answer = async (_request, _index, init) => {
    state.open++;
    let isOpen = true;
    const close = () => {
      if (isOpen) state.open--;
      isOpen = false;
    };
    init.signal?.addEventListener("abort", close);
    if (stall === "before headers") return new Promise<Response>(() => undefined);
    const start = stall === "mid body" ? new Uint8Array(await valid().arrayBuffer()).slice(0, 5) : undefined;
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          if (start) controller.enqueue(start);
        },
        cancel: close,
      }),
    );
  };
  return { answer, state };
}

const REASON = "stopped by the caller";

interface Silent {
  call: CallName;
  stall: Stall;
  end: "timeout" | "signal";
  /** When the caller aborts, in ms; below the timeout. */
  abortAt: number;
  timeout: number;
  maxAttempts: number;
}

/** The documented floors: extract waits its server-side timeout and 10 s, ask at least 120 s, research 600 s. */
const timeoutFloors: Partial<Record<CallName, number>> = { extract: 40_000, ask: 120_000, research: 600_000 };
const effectiveTimeout = (call: CallName, timeout: number) => Math.max(timeout, timeoutFloors[call] ?? 0);

oracleProperty<Silent, { least: number; most: number; error: string }>({
  id: "law-13-silent-server",
  law: {
    statement:
      "For every call and every point at which the server goes silent, the call rejects within the allowed attempts times its timeout plus the retry waits, with an error named TimeoutError, or, if the caller aborts its signal, at once with the signal's reason. After that it sends no request, leaves no timer and holds no connection.",
    authority: AUTHORITY,
    limits:
      "The timeout is the documented one, longer than the client's for extract, ask and research. Does not cover a server that keeps sending slowly, whether Diffbot stops working on the request, or the overall time of a watched crawl.",
  },
  owns: ["../src/exchange.ts", "../src/http.ts", "../src/response.ts"],
  histories: {
    arbitrary: fc.record({
      call: fc.constantFrom(...callNames),
      stall: fc.constantFrom(...stalls),
      end: fc.constantFrom("timeout", "signal"),
      abortAt: fc.integer({ min: 0, max: 999 }),
      timeout: fc.integer({ min: 1_000, max: 200_000 }),
      maxAttempts: fc.integer({ min: 1, max: 4 }),
    }),
    runs: 300,
    fixedSeeds: [1],
    bases: 1,
    states: stalls.flatMap((stall) => [`timeout ${stall}`, `signal ${stall}`]),
    constructed: callNames.flatMap((call) =>
      stalls.flatMap((stall) =>
        (["timeout", "signal"] as const).map((end) => ({
          name: `${call}: ${end} ${stall}`,
          enters: [`${end} ${stall}`],
          build: (h: Silent) => ({ ...h, call, stall, end }),
        })),
      ),
    ),
  },
  model({ call, stall, end, abortAt, timeout, maxAttempts }) {
    if (end === "signal") return { least: abortAt, most: abortAt, error: REASON };
    // Only a request that got no answer is retried; a change and research never are.
    const attempts = stall === "before headers" && !sentOnce.includes(call) ? maxAttempts : 1;
    const least = attempts * effectiveTimeout(call, timeout);
    return { least, most: least + (attempts - 1) * 5_000, error: "TimeoutError" };
  },
  reached: ({ stall, end }) => [`${end} ${stall}`],
  async driver({ call, stall, end, abortAt, timeout, maxAttempts }, observe) {
    const clock = useOracleClock();
    try {
      const { answer, state } = silentServer(stall, validAnswer[call]);
      const { fetch, sent } = recordingFetch(answer);
      const client = new DiffbotClient({ token: "test-token", timeout, retry: { maxAttempts, jitter: false }, fetch });
      const controller = new AbortController();
      if (end === "signal") setTimeout(() => controller.abort(new Error(REASON)), abortAt);
      const pending = outcomeOf(() => calls[call](client, { signal: controller.signal }));
      const took = await advanceUntil(pending, 2_000_000);
      if (took === undefined) return observe("settled", null);
      const result = await pending;
      observe("settled", took);
      const { error } = result.ok ? { error: "no error" } : result;
      observe("error", error instanceof Error ? (end === "signal" ? error.message : error.name) : String(error));
      const before = sent.length;
      observe("timers", vi.getTimerCount());
      observe("open connections", state.open);
      await vi.advanceTimersByTimeAsync(600_000);
      await settle();
      observe("later requests", sent.length - before);
    } finally {
      clock.release();
    }
  },
  check(_plan, trace, { least, most, error }) {
    const seen = Object.fromEntries(trace.map(({ checkpoint, value }) => [checkpoint, value]));
    const took = seen.settled as number | null;
    return (
      differs("settled", "settles in time", took !== null && took >= least && took <= most, true) ??
      differs("error", "recognizable end", seen.error, error) ??
      differs("timers", "nothing left over", seen.timers, 0) ??
      differs("open connections", "nothing left over", seen["open connections"], 0) ??
      differs("later requests", "nothing left over", seen["later requests"], 0) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a call that never settles",
      law: "settles in time",
      history: { constructed: "dql: timeout mid body" },
      corrupt: () => [{ checkpoint: "settled", value: null }],
    },
    {
      name: "a timer that is left running",
      law: "nothing left over",
      history: { constructed: "dql: signal mid body" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "timers" ? { ...entry, value: 1 } : entry)),
    },
  ],
});

type Stream = "ask" | "jsonl" | "crawl";
interface EarlyClose {
  stream: Stream;
  /** Items read before closing. */
  read: number;
  /** Close while a read is waiting for the server, instead of between two reads. */
  whilePending: boolean;
}

const ITEMS = 3;

oracleProperty<EarlyClose, null>({
  id: "law-13-stream-closed-early",
  law: {
    statement:
      "For every stream closed before its end, between two reads or while one waits, closing settles without waiting for the server, the waiting read ends, and no timer, open connection or later request remains.",
    authority: AUTHORITY,
    limits: "Items that arrived but were not read are dropped.",
  },
  owns: ["../src/exchange.ts#closable", "../src/ask.ts#ask", "../src/crawl.ts#crawl", "../src/response.ts#readNdjson"],
  histories: {
    arbitrary: fc.record({
      stream: fc.constantFrom("ask", "jsonl", "crawl"),
      read: fc.integer({ min: 0, max: ITEMS }),
      whilePending: fc.boolean(),
    }),
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: ["ask", "jsonl", "crawl", "while pending"],
    constructed: (["ask", "jsonl", "crawl"] as const).flatMap((stream) => [
      { name: `${stream}: never read`, enters: [stream], build: () => ({ stream, read: 0, whilePending: false }) },
      { name: `${stream}: between reads`, enters: [stream], build: () => ({ stream, read: 1, whilePending: false }) },
      { name: `${stream}: while pending`, enters: [stream, "while pending"], build: () => ({ stream, read: ITEMS, whilePending: true }) },
    ]),
  },
  // Only after the last item does a read wait for the server.
  resolve: (h) => (h.whilePending ? { ...h, read: h.stream === "crawl" ? 1 : ITEMS } : h.stream === "crawl" ? { ...h, read: Math.min(h.read, 1) } : h),
  model: () => null,
  reached: ({ stream, whilePending }) => [stream, ...(whilePending ? ["while pending"] : [])],
  async driver({ stream, read, whilePending }, observe) {
    const clock = useOracleClock();
    try {
      let open = 0;
      const items = Array.from({ length: ITEMS }, (_, i) => (stream === "ask" ? delta(`t${i.toString()}`) : `{"id":${i.toString()}}\n`));
      const { fetch, sent } = recordingFetch((request, _index, init) => {
        if (stream === "crawl" && request.query.some(([name]) => name === "seeds")) return json({ jobs: [{ name: "j" }] });
        open++;
        let isOpen = true;
        const close = () => {
          if (isOpen) open--;
          isOpen = false;
        };
        init.signal?.addEventListener("abort", close);
        if (stream === "crawl") return new Promise<Response>(() => undefined);
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(new TextEncoder().encode(items.join(""))),
            cancel: close,
          }),
        );
      });
      const client = new DiffbotClient({ token: "test-token", fetch });
      const iterator: AsyncGenerator<unknown> =
        stream === "ask"
          ? ask(client, [{ role: "user", content: "q" }])
          : stream === "jsonl"
            ? await dql(client, "q", { format: "jsonl" })
            : crawl(client, "https://example.com", { watch: true });
      for (let i = 0; i < read; i++) await iterator.next();
      const waiting = whilePending ? iterator.next() : undefined;
      await settle();
      const closing = iterator.return(undefined);
      // No timer runs meanwhile, so neither can be waiting for a timeout.
      observe("closing settles", await withinTurns(closing, 50));
      observe("waiting read ends", waiting === undefined || ((await withinTurns(waiting, 50)) && (await waiting).done === true));
      await settle();
      observe("timers", vi.getTimerCount());
      observe("open connections", open);
      const before = sent.length;
      await vi.advanceTimersByTimeAsync(600_000);
      observe("later requests", sent.length - before);
    } finally {
      clock.release();
    }
  },
  check(_plan, trace) {
    const owed: Record<string, unknown> = {
      "closing settles": true,
      "waiting read ends": true,
      timers: 0,
      "open connections": 0,
      "later requests": 0,
    };
    return differs("closed", "closed at once", Object.fromEntries(trace.map(({ checkpoint, value }) => [checkpoint, value])), owed) ?? pass;
  },
  calibrations: [
    {
      name: "a connection that stays open",
      law: "closed at once",
      history: { constructed: "ask: between reads" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "open connections" ? { ...entry, value: 1 } : entry)),
    },
  ],
});

interface Batch {
  size: number;
  workers: number;
  failing: number;
  /** Fail with an HTTP status, or by the caller's abort. */
  by: "status" | "signal";
}

oracleProperty<Batch, number>({
  id: "law-13-parallel-batch-stops",
  law: {
    statement:
      "For every batch in which one query fails while the others wait, dqlParallel rejects with that failure, starts none of the queries that were not yet sent, and gives up the ones that were, leaving no timer.",
    authority: AUTHORITY,
    limits: "Does not cover the order in which queries are sent, except that a worker takes the next one in the list.",
  },
  owns: ["../src/kg.ts#dqlParallel"],
  histories: {
    arbitrary: fc.record({
      size: fc.integer({ min: 1, max: 10 }),
      workers: fc.integer({ min: 1, max: 12 }),
      failing: fc.nat(9),
      by: fc.constantFrom("status", "signal"),
    }),
    runs: 200,
    fixedSeeds: [1],
    fixed: [{ name: "first of ten, two workers", history: { size: 10, workers: 2, failing: 0, by: "status" } }],
  },
  resolve: (h) => ({ ...h, failing: h.failing % h.size }),
  // The queries before the failing one succeed at once, and the workers' other queries wait.
  model: ({ size, workers, failing }) => Math.min(size, failing + Math.min(workers, size)),
  async driver({ size, workers, failing, by }, observe) {
    const clock = useOracleClock();
    try {
      const controller = new AbortController();
      let givenUp = 0;
      const queries = Array.from({ length: size }, (_, i) => ({ query: i.toString() }));
      const { fetch, sent } = recordingFetch(({ body }, _index, init) => {
        const index = Number((JSON.parse(body) as { query: string }).query);
        if (index < failing) return json({ data: [] });
        init.signal?.addEventListener("abort", () => givenUp++);
        return new Promise<Response>((resolve) => {
          if (index !== failing) return;
          setTimeout(() => {
            if (by === "signal") controller.abort(new Error(REASON));
            else resolve(json({ message: REASON }, 400));
          }, 10);
        });
      });
      const client = new DiffbotClient({ token: "test-token", fetch });
      const pending = outcomeOf(() => dqlParallel(client, queries, workers, { signal: controller.signal }));
      await advanceUntil(pending, 1_000);
      const settled = await withinTurns(pending, 50);
      observe("settled", settled);
      if (!settled) return;
      const result = await pending;
      observe("failed with it", !result.ok && String(result.error).includes(REASON));
      observe("timers", vi.getTimerCount());
      await vi.advanceTimersByTimeAsync(600_000);
      observe("sent", sent.length);
      observe("waiting queries given up", givenUp);
    } finally {
      clock.release();
    }
  },
  check({ failing, by }, trace, sent) {
    const seen = Object.fromEntries(trace.map(({ checkpoint, value }) => [checkpoint, value]));
    // Every query that was sent and still waits; a status answers the failing one.
    const waiting = sent - failing - (by === "status" ? 1 : 0);
    return (
      differs("settled", "batch stops", seen.settled, true) ??
      differs("failed with it", "batch stops", seen["failed with it"], true) ??
      differs("sent", "rest not sent", seen.sent, sent) ??
      differs("waiting queries given up", "batch stops", seen["waiting queries given up"], waiting) ??
      differs("timers", "batch stops", seen.timers, 0) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the rest is sent anyway",
      law: "rest not sent",
      history: { fixed: "first of ten, two workers" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "sent" ? { ...entry, value: 10 } : entry)),
    },
  ],
});
