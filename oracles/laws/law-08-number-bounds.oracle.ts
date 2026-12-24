/**
 * This oracle owns what happens to every numeric parameter: in its documented range it is
 * used as given, and outside it the call is rejected before anything is sent. The table
 * restates each range from the option's documentation. The special floats matter most, since
 * JSON turns NaN and Infinity into `null` and a query string sends them as words.
 *
 *     dql(client, q, { size: -1 })          // → size -1, all results
 *     dql(client, q, { size: NaN })         // → ValidationError, nothing sent
 *     dqlParallel(client, queries, 0)       // → ValidationError, not a hang or an empty list
 */
import {
  account,
  crawl,
  crawlDownload,
  DiffbotClient,
  dql,
  dqlParallel,
  extract,
  KVOntologyStore,
  nlp,
  ValidationError,
  webSearch,
  type DiffbotClientOptions,
  type KVLike,
} from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { outcomeOf } from "../support/calls.js";
import { json, recordingFetch, type Sent } from "../support/transport.js";

type Run = (client: DiffbotClient, value: number) => Promise<unknown>;
interface Parameter {
  min: number;
  max: number;
  whole: boolean;
  /** A documented special value outside the range. */
  special?: number;
  run?: Run;
  /** The client option it configures, for a parameter that no call takes. */
  option?: (value: number) => Partial<DiffbotClientOptions>;
  /** What the request says the value was; absent for one that is not sent. */
  read?: (request: Sent) => string | number | null | undefined;
  /** The special value stands for the server's default, so nothing is sent. */
  specialIsUnsent?: boolean;
}

const MAX_TIMER = 2 ** 31 - 1;
const MAX_WHOLE = Number.MAX_SAFE_INTEGER;
const count = { min: 0, max: MAX_WHOLE, whole: true };
const positive = { ...count, min: 1 };
const milliseconds = { min: 0, max: MAX_TIMER, whole: false };
const query = (name: string) => (request: Sent) => request.query.find(([key]) => key === name)?.[1];
const field = (name: string) => (request: Sent) => (JSON.parse(request.body) as Record<string, number | null>)[name];
const crawlWith =
  (name: string): Run =>
  (client, value) =>
    crawl(client, "https://example.com", { [name]: value }).next();
const extractWith =
  (name: string): Run =>
  (client, value) =>
    extract(client, "https://example.com", "article", "json", { [name]: value });
const anyCall: Run = (client) => account(client);
const noKv: KVLike = { get: () => Promise.resolve(null), put: () => Promise.resolve(), delete: () => Promise.resolve() };
const storeWith =
  (name: string): Run =>
  (client, value) => {
    new KVOntologyStore(client, noKv, { [name]: value });
    return anyCall(client, value);
  };

const parameters: Record<string, Parameter> = {
  "dql size": { ...count, special: -1, run: (c, size) => dql(c, "q", { size }), read: field("size") },
  "dql from": { ...count, run: (c, from) => dql(c, "q", { from }), read: field("from") },
  "dqlParallel size": { ...count, special: -1, run: (c, size) => dqlParallel(c, [{ query: "q", size }]), read: field("size") },
  "dqlParallel workers": { ...positive, run: (c, workers) => dqlParallel(c, [{ query: "q" }], workers) },
  "webSearch numResults": { ...positive, run: (c, numResults) => webSearch(c, "q", { numResults }), read: query("size") },
  "webSearch maxTokens": { ...positive, run: (c, maxTokens) => webSearch(c, "q", { maxTokens }), read: query("maxTokens") },
  "account days": { ...positive, run: (c, days) => account(c, { days }), read: query("days") },
  "crawlDownload num": { ...positive, run: (c, num) => crawlDownload(c, "job", { format: "csv", num }), read: query("num") },
  "crawl hops": { ...count, min: -1, run: crawlWith("hops"), read: query("maxHops") },
  "crawl maxToCrawl": { ...count, run: crawlWith("maxToCrawl"), read: query("maxToCrawl") },
  "crawl maxToProcess": { ...count, run: crawlWith("maxToProcess"), read: query("maxToProcess") },
  "crawl maxToCrawlPerSubdomain": { ...count, min: -1, run: crawlWith("maxToCrawlPerSubdomain"), read: query("maxToCrawlPerSubdomain") },
  "crawl maxToProcessPerSubdomain": { ...count, min: -1, run: crawlWith("maxToProcessPerSubdomain"), read: query("maxToProcessPerSubdomain") },
  "crawl crawlDelay": { min: 0, max: MAX_WHOLE, whole: false, special: -1, specialIsUnsent: true, run: crawlWith("crawlDelay"), read: query("crawlDelay") },
  "crawl pollInterval": { ...milliseconds, run: crawlWith("pollInterval") },
  "extract timeout": { ...positive, max: MAX_TIMER - 10_000, run: extractWith("timeout"), read: query("timeout") },
  "extract maxTags": { ...count, run: extractWith("maxTags"), read: query("maxTags") },
  "extract tagConfidence": { min: 0, max: 1, whole: false, run: extractWith("tagConfidence"), read: query("tagConfidence") },
  "extract categoryConfidence": { min: 0, max: 1, whole: false, run: extractWith("categoryConfidence"), read: query("categoryConfidence") },
  "extract summaryNumSentences": { ...positive, run: extractWith("summaryNumSentences"), read: query("summaryNumSentences") },
  "nlp maxNumberOfSentences": {
    ...positive,
    run: (c, maxNumberOfSentences) => nlp(c, "text", { fields: ["summary"], customSummary: { maxNumberOfSentences } }),
    read: ({ body }) => (JSON.parse(body) as Array<{ customSummary: { maxNumberOfSentences: number } }>)[0]?.customSummary.maxNumberOfSentences,
  },
  "ontology ttlSeconds": { min: 0, max: MAX_WHOLE, whole: false, run: storeWith("ttlSeconds") },
  "ontology staleAfterSeconds": { min: 0, max: MAX_WHOLE, whole: false, run: storeWith("staleAfterSeconds") },
  "ontology lockTtlSeconds": { min: 60, max: MAX_WHOLE, whole: false, run: storeWith("lockTtlSeconds") },
  "client timeout": { ...positive, max: MAX_TIMER, option: (timeout) => ({ timeout }) },
  "retry maxAttempts": { ...positive, option: (maxAttempts) => ({ retry: { maxAttempts } }) },
  "retry baseDelayMs": { ...milliseconds, option: (baseDelayMs) => ({ retry: { baseDelayMs } }) },
  "retry maxDelayMs": { ...milliseconds, option: (maxDelayMs) => ({ retry: { maxDelayMs } }) },
};
const names = Object.keys(parameters);

/** Where a value lies relative to the parameter's range, so that every parameter gets every kind. */
const places = ["inside", "min", "max", "below", "far below", "above", "fraction", "special", "NaN", "Infinity", "-Infinity"] as const;
type Place = (typeof places)[number];

function valueAt({ min, max, whole, special }: Parameter, place: Place, seed: number): number {
  // `seed` is in [0, 1). Stays well under 2^53 so that a step of one is exact.
  const span = Math.min(max - min, 1_000_000);
  switch (place) {
    case "inside":
      return whole ? min + Math.floor(seed * span) : min + seed * span;
    case "min":
      return min;
    case "max":
      return max;
    case "below":
      return whole ? min - 1 : min - Math.max(seed / 2, 0.001);
    case "far below":
      return min - 2 - Math.floor(seed * 1_000_000);
    case "above":
      return max === MAX_WHOLE ? 2 ** 53 : max + 1;
    case "fraction":
      return min + 0.5;
    case "special":
      return special ?? min;
    case "NaN":
      return Number.NaN;
    case "Infinity":
      return Infinity;
    case "-Infinity":
      return -Infinity;
  }
}

interface Owed {
  accepted: boolean;
  /** The text of the value in the request; `null` when it is not sent. */
  text: string | null;
}

oracleProperty<{ name: string; place: Place; seed: number }, Owed, { name: string; value: number }>({
  id: "law-08-numbers-in-range-or-rejected",
  law: {
    statement:
      "For every numeric parameter and every number, a value in the documented range is used unchanged and any other, always including NaN and the infinities, is rejected with a ValidationError and nothing is sent. No value is clamped, dropped or sent as null.",
    authority:
      "LAW-08, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-08; Andrew Wessels (@shixish), 2026-12-24",
    limits:
      "The ranges are the ones the SDK documents for each option; the API may accept less. Does not cover numeric strings.",
  },
  owns: ["../src/validate.ts", "../src/ontology-store.ts", "../src/crawl.ts#checkNumbers", "../src/extract.ts#checkNumbers", "../src/kg.ts#checkDqlOptions"],
  histories: {
    arbitrary: fc.record({
      name: fc.constantFrom(...names),
      place: fc.constantFrom(...places),
      seed: fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
    }),
    runs: 500,
    fixedSeeds: [1],
    bases: 1,
    states: ["accepted", "rejected"],
    constructed: names.flatMap((name) =>
      places
        .filter((place) => place !== "special" || parameters[name]!.special !== undefined)
        .map((place) => {
          const value = valueAt(parameters[name]!, place, 0.5);
          return {
            name: `${name}: ${place}`,
            enters: [inRange(parameters[name]!, value) ? "accepted" : "rejected"],
            build: (h: { seed: number }) => ({ name, place, seed: h.seed }),
          };
        }),
    ),
  },
  resolve: ({ name, place, seed }) => ({ name, value: valueAt(parameters[name]!, place, seed) }),
  model({ name, value }) {
    const parameter = parameters[name]!;
    const accepted = inRange(parameter, value);
    const isSent = accepted && parameter.read !== undefined && !(parameter.specialIsUnsent && value === parameter.special);
    return { accepted, text: isSent ? value.toString() : null };
  },
  reached: (_plan, _trace, { accepted }) => [accepted ? "accepted" : "rejected"],
  async driver({ name, value }, observe) {
    const { run = anyCall, option, read } = parameters[name]!;
    const { fetch, sent } = recordingFetch(() => json({ jobs: [] }));
    const result = await outcomeOf(async () => {
      const client = new DiffbotClient({ token: "test-token", fetch, ...option?.(value) });
      await run(client, value);
    });
    observe("rejected", !result.ok && result.error instanceof ValidationError);
    observe("requests", sent.length);
    const [request] = sent;
    // `null` stays apart from a value that is absent.
    const text = request && read ? read(request) : undefined;
    observe("text", text === undefined ? null : `${text === null ? "sent as null" : text.toString()}`);
  },
  check(_plan, trace, { accepted, text }) {
    return (
      differs("rejected", "in range or rejected", trace[0]?.value, !accepted) ??
      differs("requests", "rejected before sending", trace[1]?.value, accepted ? 1 : 0) ??
      differs("text", "used unchanged", trace[2]?.value, text) ??
      pass
    );
  },
  calibrations: [
    {
      name: "NaN sent as null",
      law: "in range or rejected",
      history: { constructed: "dql size: NaN" },
      corrupt: () => [
        { checkpoint: "rejected", value: false },
        { checkpoint: "requests", value: 1 },
        { checkpoint: "text", value: "sent as null" },
      ],
    },
    {
      name: "a clamped value",
      law: "used unchanged",
      history: { constructed: "dql size: max" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "text" ? { ...entry, value: "50" } : entry)),
    },
  ],
});

function inRange({ min, max, whole, special }: Parameter, value: number): boolean {
  if (special !== undefined && value === special) return true;
  // NaN fails every comparison.
  return value >= min && value <= max && (!whole || value % 1 === 0);
}
