/** Every public call that sends a request, run to its end, with a valid answer for each. */
import {
  account,
  ask,
  crawl,
  crawlDeleteJob,
  crawlDownload,
  crawlGetJob,
  crawlListJobs,
  dql,
  dqlFetchOntologyText,
  dqlParallel,
  entities,
  extract,
  nlp,
  research,
  webSearch,
  type DiffbotClient,
} from "@diffbot/typescript";
import { delta, json } from "./transport.js";

export async function drain<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

export interface CallOptions {
  signal?: AbortSignal;
}

export const calls = {
  account: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> => account(client, options),
  extract: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    extract(client, "https://example.com/a", "article", "json", options),
  dql: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> => dql(client, "type:Person", options),
  dqlCsv: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    dql(client, "type:Person", { ...options, format: "csv" }),
  dqlJsonl: async (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    drain(await dql(client, "type:Person", { ...options, format: "jsonl" })),
  dqlParallel: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    dqlParallel(client, [{ query: "type:Person" }], 1, options),
  ontology: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    dqlFetchOntologyText(client, options),
  webSearch: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    webSearch(client, "diffbot", options),
  entities: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    entities(client, "text", "en", options),
  nlp: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    nlp(client, "text", { ...options, fields: ["summary"] }),
  ask: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    drain(ask(client, [{ role: "user", content: "hi" }], options)),
  research: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> => research(client, "hi", options),
  crawlCreate: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    drain(crawl(client, "https://example.com", { ...options, jobName: "job" })),
  crawlDelete: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    crawlDeleteJob(client, "job", options),
  crawlGet: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> => crawlGetJob(client, "job", options),
  crawlList: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> => crawlListJobs(client, options),
  crawlDownload: (client: DiffbotClient, options: CallOptions = {}): Promise<unknown> =>
    crawlDownload(client, "job", options),
};

export type CallName = keyof typeof calls;
export const callNames = Object.keys(calls) as CallName[];

/** The calls that are never retried: those that change something at Diffbot, and research, which is too long to repeat. */
export const sentOnce: readonly CallName[] = ["crawlCreate", "crawlDelete", "research"];
/** The reads that follow the retry policy. */
export const reads = callNames.filter((name) => !sentOnce.includes(name));

/** A valid, successful answer for each call. */
export const validAnswer: Record<CallName, () => Response> = {
  account: () => json({ name: "n", plan: "p", usage: [] }),
  extract: () => json({ request: {}, objects: [{ type: "article", title: "t" }] }),
  dql: () => json({ hits: 1, data: [{ entity: { name: "n" } }] }),
  dqlCsv: () => new Response("name\nn\n"),
  dqlJsonl: () => new Response('{"entity":{"name":"n"}}\n'),
  dqlParallel: () => json({ hits: 1, data: [] }),
  ontology: () => json({ types: { Person: {} } }),
  webSearch: () => json({ search_results: [{ title: "t" }] }),
  entities: () => json([{ entities: [], sentiment: 0 }]),
  nlp: () => json([{ summary: "s" }]),
  ask: () => new Response(delta("hello")),
  // One event: LAW-14 changes everything from the first bracket to the last as one JSON value.
  research: () =>
    new Response(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              reasoning_content: "Searching",
              content: "hello [1]\n\n**Sources**\n\n1. **[Title](https://example.com/a)** · example.com",
            },
            finish_reason: "stop",
          },
        ],
        usage: { total_tokens: 1 },
      })}\n\n`,
    ),
  crawlCreate: () => json({ response: "ok", jobs: [{ name: "job" }] }),
  crawlDelete: () => json({ response: "Successfully deleted job." }),
  crawlGet: () => json({ jobs: [{ name: "job", jobStatus: { status: 9, message: "done" } }] }),
  crawlList: () => json({ jobs: [{ name: "job" }] }),
  crawlDownload: () => json([{ pageUrl: "https://example.com" }]),
};

/** How a promise settled, without waiting for it to do so twice. */
export async function outcomeOf<T>(call: Promise<T> | (() => Promise<T>)): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await (typeof call === "function" ? call() : call) };
  } catch (error) {
    return { ok: false, error };
  }
}
