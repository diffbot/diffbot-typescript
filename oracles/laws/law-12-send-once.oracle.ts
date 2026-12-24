/**
 * This oracle owns the promise that a crawl create or delete is never sent twice. Both are
 * GET requests, so a retry layer that trusts the method would repeat them, and so would a
 * followed redirect. The polls of a watched crawl are reads and are retried as usual.
 *
 *     crawl(client, url) → 503              // → 1 create request, APIError
 *     crawlDeleteJob(client, "j") → timeout // → 1 delete request
 */
import { crawl, DiffbotClient, type RetryPolicy } from "@diffbot/typescript";
import { differs, oracleProperty, pass, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { calls, drain, outcomeOf } from "../support/calls.js";
import { advanceUntil } from "../support/clock.js";
import { json, recordingFetch, type Sent } from "../support/transport.js";

const AUTHORITY =
  "LAW-12, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-12; Andrew Wessels (@shixish), 2026-12-24";

type Outcome = { status: number; retryAfter: string } | { failure: "error" | "hang" | "body hang" | "malformed" | "errorCode" };
interface History {
  call: "crawlCreate" | "crawlDelete";
  outcome: Outcome;
  /** 0 stands for retries turned off. */
  maxAttempts: number;
}

/** Create carries the seeds and delete a flag; a status request has neither. */
const isChange = ({ query }: Sent) => query.some(([name]) => name === "seeds" || name === "delete");

const respond = (outcome: Outcome): Response | Promise<Response> => {
  if ("status" in outcome) {
    const { status, retryAfter } = outcome;
    const location = "https://api.diffbot.com/v3/crawl?seeds=again&delete=1";
    return new Response(null, { status, headers: { "retry-after": retryAfter, location } });
  }
  switch (outcome.failure) {
    case "error":
      throw new TypeError("fetch failed");
    case "hang":
      return new Promise(() => undefined);
    case "body hang":
      return new Response(new ReadableStream({ start: () => undefined }));
    case "malformed":
      return new Response("<html>");
    case "errorCode":
      return json({ errorCode: 500, error: "no" });
  }
};

oracleProperty<History, number>({
  id: "law-12-change-sent-once",
  law: {
    statement:
      "For every outcome of a crawl create or delete, including a timeout, a transport failure, a redirect, a 429 and a 5xx, and for every retry policy, exactly one request that changes something is sent.",
    authority: AUTHORITY,
    limits: "Does not say whether the change took effect. The driver's fetch does not follow redirects by itself, so it records what the SDK asked for.",
  },
  owns: ["../src/crawl.ts#crawlEvents", "../src/crawl.ts#crawlDeleteJob", "../src/http.ts#HttpClient.send"],
  histories: {
    arbitrary: fc.record({
      call: fc.constantFrom("crawlCreate", "crawlDelete"),
      outcome: fc.oneof(
        fc.record({
          status: fc.oneof(fc.constantFrom(200, 301, 302, 303, 307, 308, 408, 429, 500, 503), fc.integer({ min: 400, max: 599 })),
          retryAfter: fc.constantFrom("0", "1", "soon"),
        }),
        fc.record({ failure: fc.constantFrom("error", "hang", "body hang", "malformed", "errorCode") }),
      ),
      maxAttempts: fc.integer({ min: 0, max: 6 }),
    }),
    runs: 300,
    fixedSeeds: [1],
    bases: 1,
    states: ["retryable", "redirected", "silent"],
    constructed: (["crawlCreate", "crawlDelete"] as const).flatMap((call) => [
      ...[429, 503, 307].map((status) => ({
        name: `${call}: ${status.toString()}`,
        enters: [status === 307 ? "redirected" : "retryable"],
        build: (): History => ({ call, outcome: { status, retryAfter: "0" }, maxAttempts: 5 }),
      })),
      ...(["hang", "body hang"] as const).map((failure) => ({
        name: `${call}: ${failure}`,
        enters: ["silent"],
        build: (): History => ({ call, outcome: { failure }, maxAttempts: 5 }),
      })),
    ]),
  },
  model: () => 1,
  reached: ({ outcome }) =>
    "failure" in outcome
      ? outcome.failure.endsWith("hang")
        ? ["silent"]
        : []
      : outcome.status === 429 || outcome.status >= 500
        ? ["retryable"]
        : outcome.status >= 300 && outcome.status < 400
          ? ["redirected"]
          : [],
  async driver({ call, outcome, maxAttempts }, observe) {
    const clock = useOracleClock();
    try {
      const modes: Array<string | undefined> = [];
      const { fetch, sent } = recordingFetch((_request, _index, init) => {
        modes.push(init.redirect);
        return respond(outcome);
      });
      const retry: RetryPolicy | false = maxAttempts === 0 ? false : { maxAttempts };
      const client = new DiffbotClient({ token: "test-token", retry, fetch });
      const pending = outcomeOf(() => calls[call](client));
      await advanceUntil(pending, 600_000);
      observe("changes", sent.filter(isChange).length);
      // Left to `fetch`, a redirect would send the change again.
      observe("left to fetch", modes.filter((mode) => mode !== "manual" && mode !== "error").length);
    } finally {
      clock.release();
    }
  },
  check: (_plan, trace, expected) =>
    differs("changes", "sent once", trace[0]?.value, expected) ??
    differs("left to fetch", "redirect not followed", trace[1]?.value, 0) ??
    pass,
  calibrations: [
    {
      name: "a retried create",
      law: "sent once",
      history: { constructed: "crawlCreate: 503" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "changes" ? { ...entry, value: 3 } : entry)),
    },
  ],
});

oracleProperty<{ failures: Array<{ status: number }> }, { changes: number; polls: number }>({
  id: "law-12-watch-polls-are-reads",
  law: {
    statement:
      "For every run of up to two transient failures of a watched crawl's status request, the create request is still sent once, the status request is retried, and the watch ends normally.",
    authority: AUTHORITY,
    limits: "The delays between retries are LAW-11.",
  },
  owns: ["../src/crawl.ts#crawlEvents"],
  histories: {
    arbitrary: fc.record({
      failures: fc.array(fc.record({ status: fc.constantFrom(429, 500, 503) }), { maxLength: 2 }),
    }),
    runs: 30,
    fixedSeeds: [1],
    fixed: [{ name: "one 503", history: { failures: [{ status: 503 }] } }],
  },
  model: ({ failures }) => ({ changes: 1, polls: failures.length + 1 }),
  async driver({ failures }, observe) {
    const clock = useOracleClock();
    try {
      let polls = 0;
      const { fetch, sent } = recordingFetch((request) => {
        if (isChange(request)) return json({ jobs: [{ name: "j" }] });
        if (request.target.endsWith("/data")) return new Response("");
        const failure = failures[polls++];
        return failure ? new Response("", failure) : json({ jobs: [{ jobStatus: { status: 9, message: "done" } }] });
      });
      const client = new DiffbotClient({ token: "test-token", retry: { maxAttempts: 3 }, fetch });
      const pending = outcomeOf(() => drain(crawl(client, "https://example.com", { watch: true })));
      await advanceUntil(pending, 600_000);
      observe("counts", { changes: sent.filter(isChange).length, polls });
      observe("ended normally", (await pending).ok);
    } finally {
      clock.release();
    }
  },
  check: (_plan, trace, expected) =>
    differs("counts", "polls are reads", trace[0]?.value, expected) ??
    differs("ended normally", "polls are reads", trace[1]?.value, true) ??
    pass,
  calibrations: [
    {
      name: "a poll that is not retried",
      law: "polls are reads",
      history: { fixed: "one 503" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "counts" ? { ...entry, value: { changes: 1, polls: 1 } } : entry)),
    },
  ],
});
