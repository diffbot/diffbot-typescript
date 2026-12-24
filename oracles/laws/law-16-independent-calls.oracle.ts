/**
 * This oracle owns the independence of calls. It runs one list of calls twice, on a shared
 * client and on a new client per call, one after another or all at once, and compares what
 * was sent and returned. State that leaks from one call into the next, or into the caller's
 * own arguments, shows as a difference between the two runs.
 *
 *     crawl(client, url); crawl(client, url)    // → two different default job names
 *     dqlParallel(client, [a, b, c])            // → [result a, result b, result c]
 */
import {
  account,
  ask,
  askJson,
  crawl,
  crawlDownload,
  DiffbotClient,
  dql,
  dqlParallel,
  entities,
  extract,
  webSearch,
} from "@diffbot/typescript";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { drain, outcomeOf } from "../support/calls.js";
import { delta, json, recordingFetch, type Sent } from "../support/transport.js";

const AUTHORITY =
  "LAW-16, diffbot/diffbot-dev-docs docs/conventions/sdk-integration-laws.md#law-16; Andrew Wessels (@shixish), 2026-12-24";

type Kind = "account" | "extract" | "dql" | "parallel" | "webSearch" | "entities" | "ask" | "askJson" | "crawl" | "download" | "failing";
interface Call {
  kind: Kind;
  value: string;
}

/** The arguments of a call, built anew each time, and how to make it. */
function prepare({ kind, value }: Call): { args: unknown; run: (client: DiffbotClient) => Promise<unknown> } {
  switch (kind) {
    case "account":
      return { args: null, run: (client) => account(client) };
    case "extract": {
      const args = { fields: ["links" as const], extra: { callback: value } };
      return { args, run: (client) => extract(client, "https://example.com", "article", "json", args) };
    }
    case "dql": {
      const args = { size: 3, filter: value, extra: { report: value } };
      return { args, run: (client) => dql(client, value, args) };
    }
    case "parallel": {
      const args = [{ query: value, size: 1 }, { query: `${value}2`, filter: "f" }];
      return { args, run: (client) => dqlParallel(client, args, 2) };
    }
    case "webSearch": {
      const args = [value, "second"];
      return { args, run: (client) => webSearch(client, args, { snippetLength: "full" }) };
    }
    case "entities":
      return { args: null, run: (client) => entities(client, value) };
    case "ask": {
      const args = [{ role: "user" as const, content: value }];
      return { args, run: (client) => drain(ask(client, args)) };
    }
    case "askJson": {
      const args = { messages: [{ role: "user" as const, content: value }], schema: { type: "object", title: value } };
      return { args, run: (client) => askJson(client, args.messages, args.schema) };
    }
    case "crawl": {
      const args = { jobName: value, customHeaders: ["A:1", `B:${value}`] };
      return { args, run: async (client) => (await crawl(client, "https://example.com", args).next()).value?.details };
    }
    case "download": {
      const args = { num: 2 };
      return { args, run: (client) => crawlDownload(client, value, args) };
    }
    case "failing":
      return { args: null, run: (client) => dql(client, "fail") };
  }
}

/** Answers with a function of the request alone, and tries to leave a cookie behind. */
function answer(request: Sent): Response {
  const cookie = { "set-cookie": "session=1; Path=/" };
  if (request.body.includes('"query":"fail"')) return json({ message: "no" }, 400, cookie);
  if (request.target.includes("/rag/")) return new Response(delta(JSON.stringify({ echo: request.body })), { headers: cookie });
  if (request.target.endsWith("/data")) return json([{ echo: request.query }], 200, cookie);
  return json({ echo: { query: request.query, body: request.body }, jobs: [] }, 200, cookie);
}

const kinds: readonly Kind[] = ["account", "extract", "dql", "parallel", "webSearch", "entities", "ask", "askJson", "crawl", "download", "failing"];

interface Run {
  sent: Sent[][];
  results: unknown[];
}

/** One recording client; `take` returns what was sent since the last time. */
function client(): { client: DiffbotClient; sent: Sent[] } {
  const { fetch, sent } = recordingFetch(answer);
  return { client: new DiffbotClient({ token: "test-token", retry: false, fetch }), sent };
}

const settledText = async (call: Promise<unknown>): Promise<unknown> => {
  const result = await outcomeOf(call);
  return result.ok ? (result.value ?? null) : { error: String(result.error) };
};
const sorted = (sent: Sent[]) => sent.map((request) => JSON.stringify(request)).sort();

oracleProperty<{ list: Call[]; overlap: boolean }, null>({
  id: "law-16-shared-client",
  law: {
    statement:
      "For every list of calls, one after another or overlapping, on one shared client, each call sends the same requests and gives the same result as on a new client, and no call changes its arguments, the client, or an earlier result.",
    authority: AUTHORITY,
    limits: "Compares overlapping requests as a set, since their order is not promised. Does not cover ontology caches, retries or a client that is closed.",
  },
  owns: ["../src/client.ts", "../src/http.ts", "../src/ask.ts", "../src/crawl.ts", "../src/kg.ts"],
  histories: {
    arbitrary: fc.record({
      list: fc.array(
        fc.record({ kind: fc.constantFrom(...kinds), value: fc.string({ unit: fc.constantFrom(..."abc&= "), minLength: 1, maxLength: 5 }) }),
        { minLength: 1, maxLength: 8 },
      ),
      overlap: fc.boolean(),
    }),
    runs: 200,
    fixedSeeds: [1],
    bases: 1,
    states: ["in turn", "overlapping", "after a failure"],
    constructed: [false, true].map((overlap) => ({
      name: `a mixed list, ${overlap ? "overlapping" : "in turn"}`,
      enters: [overlap ? "overlapping" : "in turn", "after a failure"],
      build: () => ({ overlap, list: (["failing", "dql", "ask", "extract", "crawl", "dql", "webSearch", "parallel"] as const).map((kind) => ({ kind, value: "a" })) }),
    })),
  },
  model: () => null,
  reached: ({ list, overlap }) => [
    overlap ? "overlapping" : "in turn",
    ...(list.slice(0, -1).some(({ kind }) => kind === "failing") ? ["after a failure"] : []),
  ],
  async driver({ list, overlap }, observe) {
    const fresh: Run = { sent: [], results: [] };
    for (const call of list) {
      const own = client();
      fresh.results.push(await settledText(prepare(call).run(own.client)));
      fresh.sent.push(own.sent);
    }

    const shared = client();
    const configuration = JSON.stringify(shared.client);
    const prepared = list.map(prepare);
    const argsBefore = JSON.stringify(prepared.map(({ args }) => args));
    const results: unknown[] = [];
    const early: string[] = [];
    if (overlap) results.push(...(await Promise.all(prepared.map(({ run }) => settledText(run(shared.client))))));
    else {
      for (const { run } of prepared) {
        const result = await settledText(run(shared.client));
        results.push(result);
        early.push(JSON.stringify(result));
      }
    }
    observe("requests", { shared: sorted(shared.sent), fresh: sorted(fresh.sent.flat()) });
    observe("results", { shared: results, fresh: fresh.results });
    observe("arguments unchanged", JSON.stringify(prepared.map(({ args }) => args)) === argsBefore);
    observe("client unchanged", JSON.stringify(shared.client) === configuration);
    observe("earlier results unchanged", early.every((text, i) => JSON.stringify(results[i]) === text));
  },
  check(_plan, trace) {
    for (const { checkpoint, value } of trace) {
      const verdict =
        typeof value === "boolean"
          ? differs(checkpoint, "nothing else changes", value, true)
          : differs(checkpoint, "same as alone", (value as { shared: unknown }).shared, (value as { fresh: unknown }).fresh);
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a call that sees the one before it",
      law: "same as alone",
      history: { constructed: "a mixed list, in turn" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "requests" ? { ...entry, value: { shared: ["cookie: session=1"], fresh: [""] } } : entry,
        ),
    },
  ],
});

oracleProperty<{ count: number; overlap: boolean }, number>({
  id: "law-16-default-job-names",
  law: {
    statement:
      "For every number of crawls started without a job name, on one client or several, in turn or at once, and at the same instant, every crawl gets a name of its own, and the event reports the name that was sent.",
    authority: AUTHORITY,
    limits: "Two processes that start a crawl at the same instant are told apart by chance, not by construction.",
  },
  owns: ["../src/crawl.ts#defaultJobName"],
  histories: {
    arbitrary: fc.record({ count: fc.integer({ min: 2, max: 40 }), overlap: fc.boolean() }),
    runs: 50,
    fixedSeeds: [1],
    fixed: [{ name: "two in turn", history: { count: 2, overlap: false } }],
  },
  model: ({ count }) => count,
  async driver({ count, overlap }, observe) {
    // The worst case: neither the clock nor the random source tells two calls apart.
    const [now, random] = [Date.now, Math.random];
    Date.now = () => 1_800_000_000_000;
    Math.random = () => 0.5;
    try {
      const clients = [client(), client()];
      const start = (i: number) => crawl(clients[i % 2]!.client, "https://example.com").next();
      const events = [];
      if (overlap) events.push(...(await Promise.all(Array.from({ length: count }, (_, i) => start(i)))));
      else for (let i = 0; i < count; i++) events.push(await start(i));
      const names = clients.flatMap(({ sent }) => sent.map(({ query }) => query.find(([key]) => key === "name")?.[1] ?? ""));
      observe("distinct names", new Set(names).size);
      const reported = events.map(({ value }) => (value as { details: { job_name: string } }).details.job_name);
      observe("reported as sent", [...reported].sort().join() === [...names].sort().join());
    } finally {
      Date.now = now;
      Math.random = random;
    }
  },
  check: (_plan, trace, count) =>
    differs("distinct names", "names are unique", trace[0]?.value, count) ??
    differs("reported as sent", "name is reported", trace[1]?.value, true) ??
    pass,
  calibrations: [
    {
      name: "one name for the second",
      law: "names are unique",
      history: { fixed: "two in turn" },
      corrupt: (trace) => trace.map((entry) => (entry.checkpoint === "distinct names" ? { ...entry, value: 1 } : entry)),
    },
  ],
});

oracleProperty<{ delays: number[]; workers: number }, string[]>({
  id: "law-16-parallel-results-in-order",
  law: {
    statement: "For every batch, worker count and order in which the answers arrive, dqlParallel returns the results in the order of the queries.",
    authority: AUTHORITY,
    limits: "Does not cover a batch in which a query fails (LAW-13).",
  },
  owns: ["../src/kg.ts#dqlParallel"],
  histories: {
    arbitrary: fc.record({
      // Turns of the event loop that each answer takes.
      delays: fc.array(fc.nat(6), { maxLength: 12 }),
      workers: fc.integer({ min: 1, max: 14 }),
    }),
    runs: 200,
    fixedSeeds: [1],
    fixed: [{ name: "last answer first", history: { delays: [3, 2, 1, 0], workers: 4 } }],
  },
  model: ({ delays }) => delays.map((_, i) => `q${i.toString()}`),
  async driver({ delays, workers }, observe) {
    const { fetch } = recordingFetch(async ({ body }) => {
      const { query } = JSON.parse(body) as { query: string };
      for (let i = 0; i < delays[Number(query.slice(1))]!; i++) await new Promise((resolve) => setImmediate(resolve));
      return json({ query });
    });
    const shared = new DiffbotClient({ token: "test-token", retry: false, fetch });
    const results = await dqlParallel(shared, delays.map((_, i) => ({ query: `q${i.toString()}` })), workers);
    observe("order", results.map((result) => (result as { query?: string }).query ?? null));
  },
  check: (_plan, trace, expected) => differs("order", "input order", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "arrival order",
      law: "input order",
      history: { fixed: "last answer first" },
      corrupt: (trace) => trace.map((entry) => ({ ...entry, value: [...(entry.value as string[])].reverse() })),
    },
  ],
});
