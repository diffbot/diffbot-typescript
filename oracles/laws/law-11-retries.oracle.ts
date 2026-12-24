/**
 * This oracle owns what a read does with a sequence of answers: how many requests it sends,
 * how long it waits in between, and which error it ends with. The model is a small state
 * machine over the answers. A controlled clock makes the waits exact.
 *
 *     503, 200                    // → 2 requests, success
 *     408                         // → 1 request, APIError
 *     429 with Retry-After: 60    // → 1 request, RateLimitError with retryAfter "60"
 */
import {
  APIError,
  AuthError,
  DiffbotClient,
  InvalidResponseError,
  NotFoundError,
  RateLimitError,
  type RetryPolicy,
} from "@diffbot/typescript";
import { differs, oracleProperty, pass, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { calls, outcomeOf, reads, validAnswer, type CallName } from "../support/calls.js";
import { advanceUntil } from "../support/clock.js";
import { recordingFetch } from "../support/transport.js";

type RetryAfter =
  | { form: "none" }
  | { form: "junk"; text: string }
  /** Seconds from now, as a number or as an HTTP date; a date can be in the past. */
  | { form: "seconds" | "date"; seconds: number };
type Step = { status: number; retryAfter: RetryAfter } | { transport: "TypeError" | "TimeoutError" };

interface History {
  call: CallName;
  /** 0 stands for retries turned off. */
  maxAttempts: number;
  maxDelaySeconds: number;
  steps: Step[];
}

interface Owed {
  requests: number;
  /** The least and most each wait may take, in ms. */
  waits: Array<[number, number]>;
  end: { kind: "success" } | { kind: "transport"; name: string } | { kind: string; status: number };
}

const JUNK = ["soon", "-5", "", "NaN", "Infinity", "0x10", "try 5"];
const START = Date.UTC(2026, 0, 1);

/** The header text for a response sent at `now`. */
function headerOf(retryAfter: RetryAfter, now: number): string | undefined {
  if (retryAfter.form === "none") return undefined;
  if (retryAfter.form === "junk") return retryAfter.text;
  if (retryAfter.form === "seconds") return retryAfter.seconds.toString();
  return new Date(now + retryAfter.seconds * 1000).toUTCString();
}

function errorKind(status: number): string {
  if (status === 401 || status === 403) return "AuthError";
  if (status === 404) return "NotFoundError";
  return status === 429 ? "RateLimitError" : "APIError";
}

const retryAfter = fc.oneof(
  fc.record({ form: fc.constant("none" as const) }),
  fc.record({ form: fc.constant("junk" as const), text: fc.constantFrom(...JUNK) }),
  fc.record({ form: fc.constantFrom("seconds" as const, "date" as const), seconds: fc.integer({ min: 0, max: 12 }) }),
  fc.record({ form: fc.constant("date" as const), seconds: fc.integer({ min: -100, max: -1 }) }),
);
const step = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ status: fc.constantFrom(429, 500, 502, 503, 504, 599), retryAfter }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      status: fc.oneof(fc.constantFrom(400, 401, 403, 404, 408, 409, 422), fc.integer({ min: 400, max: 499 })),
      retryAfter,
    }),
  },
  { weight: 1, arbitrary: fc.record({ transport: fc.constantFrom("TypeError" as const, "TimeoutError" as const) }) },
);

oracleProperty<History, Owed>({
  id: "law-11-retry-state-machine",
  law: {
    statement:
      "For every sequence of answers to one read, only a 429, a 5xx and a transport failure are retried, with identical requests and at most the configured number of them. A retry waits at least Retry-After, or at most the maximum delay when there is no usable one; a Retry-After above the maximum delay ends the call. The last answer alone decides the error: 401 and 403 AuthError, 404 NotFoundError, 429 RateLimitError with the Retry-After value, any other 4xx or 5xx APIError, all with the status, and a transport failure keeps its name.",
    authority:
      "LAW-11, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-11; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "Exact backoff delays and jitter are not promised. Does not cover state-changing calls (LAW-12), or a connection that fails while the body is read.",
  },
  owns: ["../src/http.ts"],
  histories: {
    arbitrary: fc.record({
      call: fc.constantFrom(...reads),
      maxAttempts: fc.integer({ min: 0, max: 5 }),
      maxDelaySeconds: fc.integer({ min: 0, max: 10 }),
      steps: fc.array(step, { maxLength: 6 }),
    }),
    runs: 400,
    fixedSeeds: [1],
    bases: 2,
    states: ["retried to success", "attempts used up", "not retryable", "Retry-After too long", "ended by transport"],
    constructed: [
      {
        name: "503 then success",
        enters: ["retried to success"],
        build: (h) => ({ ...h, maxAttempts: 3, steps: [{ status: 503, retryAfter: { form: "none" } }] }),
      },
      {
        name: "attempts used up",
        enters: ["attempts used up"],
        build: (h) => ({ ...h, maxAttempts: 2, steps: Array.from({ length: 6 }, () => ({ status: 500, retryAfter: { form: "none" as const } })) }),
      },
      {
        name: "408",
        enters: ["not retryable"],
        build: (h) => ({ ...h, maxAttempts: 3, steps: [{ status: 408, retryAfter: { form: "seconds", seconds: 0 } }] }),
      },
      ...(["seconds", "date"] as const).map((form) => ({
        name: `Retry-After above the maximum, as ${form}`,
        enters: ["Retry-After too long"],
        build: (h: History): History => ({ ...h, maxAttempts: 3, maxDelaySeconds: 5, steps: [{ status: 429, retryAfter: { form, seconds: 6 } }] }),
      })),
      {
        name: "transport failures only",
        enters: ["ended by transport"],
        build: (h) => ({ ...h, maxAttempts: 2, steps: [{ transport: "TypeError" }, { transport: "TimeoutError" }] }),
      },
    ],
  },
  model({ maxAttempts, maxDelaySeconds, steps }) {
    const limit = maxAttempts === 0 ? 1 : maxAttempts;
    const maxDelay = maxDelaySeconds * 1000;
    const waits: Owed["waits"] = [];
    for (let request = 1; ; request++) {
      const answer = steps[request - 1];
      if (!answer) return { requests: request, waits, end: { kind: "success" } };
      if ("transport" in answer) {
        if (request === limit) return { requests: request, waits, end: { kind: "transport", name: answer.transport } };
        waits.push([0, maxDelay]);
        continue;
      }
      const { status, retryAfter: after } = answer;
      // A date in the past asks for no wait.
      const usable = after.form === "seconds" || after.form === "date" ? Math.max(0, after.seconds * 1000) : undefined;
      const tooLong = usable !== undefined && usable > maxDelay;
      if ((status !== 429 && status < 500) || request === limit || tooLong) {
        return { requests: request, waits, end: { kind: errorKind(status), status } };
      }
      waits.push(usable === undefined ? [0, maxDelay] : [usable, Math.max(usable, maxDelay)]);
    }
  },
  reached({ maxAttempts, maxDelaySeconds, steps }, _trace, { requests, end }) {
    if (end.kind === "success") return requests > 1 ? ["retried to success"] : [];
    if (end.kind === "transport") return ["ended by transport"];
    const last = steps[requests - 1]!;
    if ("transport" in last) return [];
    if (last.status !== 429 && last.status < 500) return ["not retryable"];
    if (requests === Math.max(1, maxAttempts)) return ["attempts used up"];
    return "seconds" in last.retryAfter && last.retryAfter.seconds > maxDelaySeconds ? ["Retry-After too long"] : [];
  },
  async driver({ call, maxAttempts, maxDelaySeconds, steps }, observe) {
    const clock = useOracleClock();
    try {
      const times: number[] = [];
      let lastHeader: string | undefined;
      vi.setSystemTime(START);
      const { fetch, sent } = recordingFetch((_request, index) => {
        // Each answer comes on a whole second, so that an HTTP date in it is exact.
        vi.setSystemTime(Math.ceil(Date.now() / 1000) * 1000);
        times.push(Date.now());
        const answer = steps[index];
        if (!answer) return validAnswer[call]();
        if ("transport" in answer) {
          throw answer.transport === "TypeError" ? new TypeError("fetch failed") : new DOMException("slow", "TimeoutError");
        }
        lastHeader = headerOf(answer.retryAfter, Date.now());
        return new Response('{"message":"no"}', {
          status: answer.status,
          headers: lastHeader === undefined ? {} : { "retry-after": lastHeader },
        });
      });
      const retry: RetryPolicy | false =
        maxAttempts === 0 ? false : { maxAttempts, maxDelayMs: maxDelaySeconds * 1000, jitter: false };
      const pending = outcomeOf(() => calls[call](new DiffbotClient({ token: "test-token", retry, fetch })));
      const took = await advanceUntil(pending, 600_000);
      if (took === undefined) return observe("end", { kind: "never settled" });
      const result = await pending;
      observe("requests", sent.length);
      observe("identical", sent.every((request) => JSON.stringify(request) === JSON.stringify(sent[0])));
      observe("waits", times.slice(1).map((time, i) => time - times[i]!));
      observe("end", describe(result));
      observe("header kept", !result.ok && result.error instanceof RateLimitError ? (result.error.retryAfter ?? null) === (lastHeader ?? null) : true);
    } finally {
      clock.release();
    }
  },
  check(_plan, trace, owed) {
    const seen = Object.fromEntries(trace.map(({ checkpoint, value }) => [checkpoint, value]));
    const waits = (seen.waits ?? []) as number[];
    const outside = waits.filter((wait, i) => {
      const [least, most] = owed.waits[i] ?? [0, -1];
      // The driver rounds each answer's time up to a whole second.
      return wait < least || wait > most + 1000;
    });
    return (
      differs("end", "last answer decides", seen.end, owed.end) ??
      differs("requests", "bounded retries", seen.requests, owed.requests) ??
      differs("identical", "identical requests", seen.identical, true) ??
      differs("waits", "wait bounds", outside, []) ??
      differs("header kept", "Retry-After value", seen["header kept"], true) ??
      pass
    );
  },
  calibrations: [
    {
      name: "one request too many",
      law: "bounded retries",
      history: { constructed: "attempts used up" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "requests" ? { ...entry, value: 3 } : entry)),
    },
  ],
});

/** The class of an error by its most specific SDK type, with its status. */
function describe(result: Awaited<ReturnType<typeof outcomeOf>>): Owed["end"] | { kind: "other" } {
  if (result.ok) return { kind: "success" };
  const { error } = result;
  if (error instanceof InvalidResponseError) return { kind: "other" };
  if (error instanceof APIError) {
    const kind =
      error instanceof AuthError
        ? "AuthError"
        : error instanceof NotFoundError
          ? "NotFoundError"
          : error instanceof RateLimitError
            ? "RateLimitError"
            : "APIError";
    return { kind, status: error.statusCode };
  }
  return error instanceof Error ? { kind: "transport", name: error.name } : { kind: "other" };
}
