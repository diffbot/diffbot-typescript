/**
 * This oracle owns the shape of the requests: whatever text a caller supplies, the method,
 * origin and path stay those of the operation, and each value arrives under its own name.
 * The expected request is written out by hand here and the real one is decoded by a parser
 * of the oracle's own, so the SDK's encoder never judges itself.
 *
 *     crawlGetJob(client, "x&delete=1")                 // → one parameter, name = "x&delete=1"
 *     extract(client, url, "../v3/crawl?delete=1")      // → ValidationError, nothing sent
 *     extract(client, url, "article", "json", { extra: { token: "t" } })   // → ValidationError
 */
import {
  crawl,
  crawlDeleteJob,
  crawlGetJob,
  DiffbotClient,
  dql,
  entities,
  extract,
  ValidationError,
  webSearch,
} from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { drain, outcomeOf } from "../support/calls.js";
import { delta, json, recordingFetch, type Sent } from "../support/transport.js";

const TOKEN = "the-real-token";
const AUTHORITY =
  "LAW-06, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-06; Andrew Wessels (@shixish), 2026-12-24";

/** Text that would change a request if any part of it were left unencoded. */
const hostile = fc.oneof(
  fc.string({ unit: fc.constantFrom(..."&=#?/%+\;:@ \r\n\0'\"<>.ab1é😀"), minLength: 1, maxLength: 12 }),
  fc.constantFrom("x&token=other", "x&delete=1", "../v4/account", "a#b", "%26delete%3D1", "x\r\nHost: evil", "?token=t"),
);

type Pair = [string, string];
interface Expected {
  method: string;
  target: string;
  query: Pair[];
  body?: unknown;
}

const byName = (pairs: Pair[]) => [...pairs].sort((a, b) => (a.join("\0") < b.join("\0") ? -1 : 1));

/** Runs one call and records each request it sent, or that it was rejected. */
async function record(
  run: (client: DiffbotClient) => Promise<unknown>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { fetch, sent } = recordingFetch((request) =>
    request.target.includes("/rag/") ? new Response(delta("x")) : json({ jobs: [] }),
  );
  const client = new DiffbotClient({ token: TOKEN, retry: false, fetch });
  const result = await outcomeOf(() => run(client));
  observe("rejected", !result.ok && result.error instanceof ValidationError);
  observe("requests", sent.map(shapeOf));
}

function shapeOf({ method, target, query, body }: Sent) {
  return { method, target, query: byName(query), ...(body ? { body: JSON.parse(body) as unknown } : {}) };
}

const CRAWL = "https://api.diffbot.com/v3/crawl";
interface Values {
  operation: "crawlGet" | "crawlDelete" | "crawlCreate" | "dql" | "webSearch" | "entities";
  a: string;
  b: string;
}

oracleProperty<Values, Expected>({
  id: "law-06-values-stay-in-their-parameter",
  law: {
    statement:
      "For every caller-supplied text, the request has exactly the method, origin and path documented for the operation, and exactly its own parameters: the text arrives decoded, unchanged and only under its own name, so it cannot add, remove or repeat a parameter.",
    authority: AUTHORITY,
    limits:
      "Compares parameters as a set of pairs, not their order. Does not generate unpaired surrogates or empty text. The low-level client.http methods are exempt.",
  },
  owns: ["../src/http.ts#buildUrl", "../src/crawl.ts", "../src/kg.ts#buildDqlBody", "../src/web-search.ts", "../src/nlp.ts"],
  histories: {
    arbitrary: fc.record({
      operation: fc.constantFrom("crawlGet", "crawlDelete", "crawlCreate", "dql", "webSearch", "entities"),
      a: hostile,
      b: hostile,
    }),
    runs: 600,
    fixedSeeds: [1],
    fixed: [
      { name: "a job name that looks like a delete", history: { operation: "crawlGet", a: "x&delete=1", b: "b" } },
    ],
  },
  model({ operation, a, b }) {
    const token: Pair = ["token", TOKEN];
    switch (operation) {
      case "crawlGet":
        return { method: "GET", target: CRAWL, query: [token, ["name", a]] };
      case "crawlDelete":
        return { method: "GET", target: CRAWL, query: [token, ["name", a], ["delete", "1"]] };
      case "crawlCreate":
        return {
          method: "GET",
          target: CRAWL,
          query: [
            token,
            ["name", a],
            ["seeds", "https://example.com"],
            ["maxToCrawl", "100"],
            ["maxToProcess", "100"],
            ["maxHops", "2"],
            ["restrictDomain", "1"],
            ["urlCrawlPattern", b],
            ["apiUrl", a],
            ["customHeaders", a],
            ["customHeaders", b],
          ],
        };
      case "dql":
        return {
          method: "POST",
          target: "https://kg.diffbot.com/kg/v3/dql",
          query: [token],
          body: { query: a, size: 10, filter: b, report: a },
        };
      case "webSearch":
        return { method: "GET", target: "https://llm.diffbot.com/api/v1/web_search", query: [["text", a], ["text", b]] };
      case "entities":
        return {
          method: "POST",
          target: "https://nl.diffbot.com/v1/",
          query: [token, ["fields", "entities,sentiment"]],
          body: [{ lang: b, format: "plain text", content: a }],
        };
    }
  },
  driver: ({ operation, a, b }, observe) =>
    record((client) => {
      switch (operation) {
        case "crawlGet":
          return crawlGetJob(client, a);
        case "crawlDelete":
          return crawlDeleteJob(client, a);
        case "crawlCreate":
          return drain(
            crawl(client, "https://example.com", { jobName: a, urlCrawlPattern: b, apiUrl: a, customHeaders: [a, b] }),
          );
        case "dql":
          return dql(client, a, { filter: b, extra: { report: a } });
        case "webSearch":
          return webSearch(client, [a, b]);
        case "entities":
          return entities(client, a, b);
      }
    }, observe),
  check(_plan, trace, expected) {
    const want = [{ ...expected, query: byName(expected.query) }];
    return differs("requests", "request shape", trace.find((entry) => entry.checkpoint === "requests")?.value, want) ?? pass;
  },
  calibrations: [
    {
      name: "a value that adds a parameter",
      history: { fixed: "a job name that looks like a delete" },
      law: "request shape",
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== "requests") return entry;
          const [request] = entry.value as [ReturnType<typeof shapeOf>];
          return { ...entry, value: [{ ...request, query: [...request.query, ["delete", "1"]] }] };
        }),
    },
  ],
});

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const REFUSED_NAMES = [
  "../v4/account",
  "../v3/crawl?name=x&delete=1",
  "article/",
  "article?x=1",
  "..",
  ".",
  "",
  "a\n",
  "é",
  "CRAWL",
  "a".repeat(101),
];
const ACCEPTED_NAMES = ["article", "my_api-2", "crawler", "a".repeat(100)];
const OTHER_ENDPOINTS = ["crawl", "bulk", "custom", "account", "search"];

oracleProperty<{ api: string }, boolean>({
  id: "law-06-extract-api-name",
  law: {
    statement:
      "For every extract API name, the request goes to that one path segment if the name is 1 to 100 letters, digits, underscores or hyphens and is not crawl, bulk, custom, account or search in any case; any other name is rejected with a ValidationError and nothing is sent.",
    authority: AUTHORITY,
    limits: "Does not say whether an API of that name exists.",
  },
  owns: ["../src/extract.ts#checkApiName", "../src/extract.ts#extract"],
  histories: {
    arbitrary: fc.record({
      api: fc.oneof(
        fc.string({ unit: fc.constantFrom(...LETTERS), maxLength: 110 }),
        fc.constantFrom(...OTHER_ENDPOINTS, ...OTHER_ENDPOINTS.map((name) => name.toUpperCase()), "Crawl", "BuLk"),
        fc.constantFrom(...REFUSED_NAMES, ...ACCEPTED_NAMES),
        hostile,
      ),
    }),
    runs: 400,
    fixedSeeds: [1],
    bases: 1,
    states: ["accepted", "refused"],
    constructed: [
      ...REFUSED_NAMES.map((api) => ({
        name: `refuses ${JSON.stringify(api).slice(0, 40)}`,
        enters: ["refused"],
        build: () => ({ api }),
      })),
      ...ACCEPTED_NAMES.map((api) => ({
        name: `accepts ${api.slice(0, 40)}`,
        enters: ["accepted"],
        build: () => ({ api }),
      })),
    ],
  },
  model: ({ api }) =>
    api.length >= 1 &&
    api.length <= 100 &&
    [...api].every((character) => LETTERS.includes(character)) &&
    !OTHER_ENDPOINTS.includes(api.toLowerCase()),
  reached: (_plan, _trace, accepted) => [accepted ? "accepted" : "refused"],
  driver: ({ api }, observe) => record((client) => extract(client, "https://example.com", api, "json"), observe),
  check({ api }, trace, accepted) {
    const [rejected, requests] = trace;
    const targets = (requests?.value as Array<{ target: string }>).map(({ target }) => target);
    return (
      differs("rejected", "API name", rejected?.value, !accepted) ??
      differs("requests", "API name", targets, accepted ? [`https://api.diffbot.com/v3/${api}`] : []) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a name that reaches another endpoint",
      history: { constructed: 'refuses "../v4/account"' },
      law: "API name",
      corrupt: () => [
        { checkpoint: "rejected", value: false },
        { checkpoint: "requests", value: [{ target: "https://api.diffbot.com/v4/account" }] },
      ],
    },
  ],
});

/** Parameters `extract` sets itself or has an option for, on the article API. */
const reserved = ["token", "url", "timeout", "useProxy", "fields", "maxTags", "paging"];

oracleProperty<{ key: string; value: string; through: "extra" | "option"; markdown: boolean }, "rejected" | "sent">({
  id: "law-06-extra-cannot-overwrite",
  law: {
    statement:
      "For every key given to extract at run time, a key that names the token, the page URL or, through extra, a parameter with its own option or one the SDK has already set is rejected with a ValidationError and nothing is sent; any other extra key arrives as one more parameter and leaves the rest as they were.",
    authority: AUTHORITY,
    limits: "Types forbid most of these keys; the calls here bypass them, as JavaScript callers and agents do.",
  },
  owns: ["../src/extract.ts#buildParams"],
  histories: {
    arbitrary: fc.record({
      key: fc.oneof(fc.constantFrom(...reserved, "mode", "proxy", "proxyAuth", "callback", "Token", "__proto__"), hostile),
      value: hostile,
      through: fc.constantFrom("extra", "option"),
      markdown: fc.boolean(),
    }),
    runs: 400,
    fixedSeeds: [1],
    bases: 2,
    states: ["rejected", "sent"],
    constructed: [
      ...reserved.map((key) => ({
        name: `extra ${key}`,
        enters: ["rejected"],
        build: (h: { value: string; markdown: boolean }) => ({ ...h, key, through: "extra" as const }),
      })),
      ...["token", "url"].map((key) => ({
        name: `option ${key}`,
        enters: ["rejected"],
        build: (h: { value: string; markdown: boolean }) => ({ ...h, key, through: "option" as const }),
      })),
      { name: "extra mode under markdown", enters: ["rejected"], build: (h) => ({ ...h, key: "mode", through: "extra", markdown: true }) },
      { name: "extra __proto__", enters: ["sent"], build: (h) => ({ ...h, key: "__proto__", through: "extra" }) },
    ],
  },
  // A documented option is legal as an option, so only the two that never are stay in play there.
  resolve: (h) =>
    h.through === "option" && reserved.includes(h.key) && h.key !== "token" && h.key !== "url" ? { ...h, through: "extra" } : h,
  model: ({ key, markdown }) => (reserved.includes(key) || (key === "mode" && markdown) ? "rejected" : "sent"),
  reached: (_plan, _trace, expected) => [expected],
  driver({ key, value, through, markdown }, observe) {
    const bag = Object.defineProperty({}, key, { value, enumerable: true });
    const options = (through === "extra" ? { extra: bag } : bag) as object;
    return record(
      (client) => extract(client, "https://example.com", "article", markdown ? "markdown" : "json", options),
      observe,
    );
  },
  check({ key, value, markdown }, trace, expected) {
    const [rejected, requests] = trace;
    const query: Pair[] = [
      ["token", TOKEN],
      ["url", "https://example.com"],
      ["timeout", "30000"],
      ...(markdown ? ([["mode", "llm"]] as Pair[]) : []),
      [key, value],
    ];
    const want = { method: "GET", target: "https://api.diffbot.com/v3/article", query: byName(query) };
    return (
      differs("rejected", "no overwriting", rejected?.value, expected === "rejected") ??
      differs("requests", "no overwriting", requests?.value, expected === "rejected" ? [] : [want]) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a request without a rejection",
      history: { constructed: "extra token" },
      law: "no overwriting",
      corrupt: () => [
        { checkpoint: "rejected", value: false },
        { checkpoint: "requests", value: [] },
      ],
    },
  ],
});
