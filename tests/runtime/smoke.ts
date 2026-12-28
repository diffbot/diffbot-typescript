// Runtime-neutral smoke test of the package's root entry. It uses only Web APIs and a mocked
// fetch (no network, no real token, no test framework, no node: modules), so the same file
// runs unchanged on Node, Bun, Deno and Cloudflare Workers.
//
// The SDK module is passed in, so each runner imports the built package the way that runtime
// does. The import below is types only and is erased.
import type * as Sdk from "../../src/index.js";

export type SdkModule = typeof Sdk;

interface SeenRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string;
}

const TOKEN = "smoke-test-token";

function same(actual: unknown, expected: unknown, what: string): void {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

async function thrownBy(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error, but nothing was thrown");
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

/** A `fetch` that answers from `respond` and records what it was sent. */
function mockFetch(respond: (request: SeenRequest, call: number) => Response) {
  const seen: SeenRequest[] = [];
  const fetchFn: Sdk.FetchFn = async (input, init) => {
    // A real Request, so the runtime's own validation of method, headers and body applies.
    const request = new Request(input, init);
    const entry = {
      url: new URL(request.url),
      method: request.method,
      headers: request.headers,
      body: await request.text(),
    };
    seen.push(entry);
    return respond(entry, seen.length);
  };
  return { fetchFn, seen };
}

/** A body that arrives in the given chunks, to exercise streaming reads. */
function chunked(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

const checks: Record<string, (sdk: SdkModule) => Promise<void> | void> = {
  "constructs a client"(sdk) {
    const client = new sdk.DiffbotClient({ token: ` ${TOKEN} `, apiBase: "https://staging.example.com" });
    same(client.token, TOKEN, "token");
    same(client.analyzeUrl, "https://staging.example.com/v3", "analyzeUrl");
    same(client.dqlUrl, "https://kg.diffbot.com/kg/v3/dql", "dqlUrl");
    same(JSON.stringify(client).includes(TOKEN), false, "token in JSON.stringify(client)");
  },

  async "rejects a blank token"(sdk) {
    const error = await thrownBy(() => new sdk.DiffbotClient({ token: " " }));
    same(error instanceof sdk.ValidationError, true, "ValidationError");
  },

  "resolves a token from an explicit option or env object"(sdk) {
    same(sdk.resolveTokenFromEnv(` ${TOKEN} `, { DIFFBOT_API_TOKEN: "other" }), TOKEN, "explicit token");
    same(sdk.resolveTokenFromEnv(undefined, { DIFFBOT_API_TOKEN: TOKEN }), TOKEN, "env object");
  },

  "resolves no token where `process` does not exist"(sdk) {
    // workerd has no `process` without nodejs_compat; hide it on the runtimes that do.
    const original = Object.getOwnPropertyDescriptor(globalThis, "process");
    if (original) Reflect.deleteProperty(globalThis, "process");
    try {
      same("process" in globalThis, false, "process is defined");
      same(sdk.resolveTokenFromEnv(undefined, {}), "", "token");
    } finally {
      if (original) Object.defineProperty(globalThis, "process", original);
    }
  },

  async "builds DQL queries"(sdk) {
    same(sdk.quote('a "b" \\ c'), '"a \\"b\\" \\\\ c"', "quote");
    same(
      sdk.buildOrganizationQuery({ name: "Diffbot", homepage: "https://www.diffbot.com/x", minEmployees: 10 }),
      'type:Organization name:"Diffbot" homepageUri:"diffbot.com" nbEmployees>=10',
      "organization query",
    );
    same(
      sdk.buildPersonQuery({ employer: "Diffbot", title: "CEO" }),
      'type:Person employments.{employer.name:"Diffbot" title:"CEO" isCurrent:true} sortBy:importance',
      "person query",
    );
    same(
      sdk.buildNewsQuery({ mentions: "Diffbot", language: "en", since: "2026-01-31" }),
      'type:Article tags.label:"Diffbot" language:"en" date>="2026-01-31" sortBy:date',
      "news query",
    );
    const error = await thrownBy(() => sdk.quote("a\nb"));
    same(error instanceof sdk.ValidationError, true, "ValidationError");
  },

  async "extract builds the request URL"(sdk) {
    const { fetchFn, seen } = mockFetch(() => json({ objects: [{ title: "T" }] }));
    const client = new sdk.DiffbotClient({ token: TOKEN, fetch: fetchFn });
    const page = "https://www.example.com/a?b=1&c=2";
    const result = await sdk.extract(client, page, "article", "json", { fields: ["links", "meta"] });
    same(result.objects?.[0]?.title, "T", "title");
    const { url, method, headers } = seen[0]!;
    same(method, "GET", "method");
    same(url.origin + url.pathname, "https://api.diffbot.com/v3/article", "endpoint");
    same(url.searchParams.get("token"), TOKEN, "token param");
    same(url.searchParams.get("url"), page, "url param");
    same(url.searchParams.get("fields"), "links,meta", "fields param");
    same(headers.get("user-agent"), `diffbot-typescript/${sdk.VERSION}`, "User-Agent");
  },

  async "dql posts JSON and retries a 503"(sdk) {
    const { fetchFn, seen } = mockFetch((_request, call) =>
      call === 1 ? new Response("busy", { status: 503 }) : json({ data: [{ entity: { name: "Diffbot" } }] }),
    );
    const client = new sdk.DiffbotClient({ token: TOKEN, fetch: fetchFn, retry: { baseDelayMs: 1 } });
    const result = await sdk.dql(client, 'type:Organization name:"Diffbot"', { size: 1 });
    same(result.data?.length, 1, "results");
    same(seen.length, 2, "attempts");
    const { url, method, headers, body } = seen[1]!;
    same(method, "POST", "method");
    same(url.href, `https://kg.diffbot.com/kg/v3/dql?token=${TOKEN}`, "url");
    same(headers.get("content-type"), "application/json", "Content-Type");
    same(JSON.parse(body), { query: 'type:Organization name:"Diffbot"', size: 1 }, "body");
  },

  async "uses the global fetch by default"(sdk) {
    const original = globalThis.fetch;
    const { fetchFn, seen } = mockFetch(() => json({ data: [] }));
    // A native fetch throws "Illegal invocation" on a foreign `this`, notably in workerd.
    globalThis.fetch = function (this: unknown, input, init) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return fetchFn(input, init);
    } as typeof fetch;
    try {
      await sdk.dql(new sdk.DiffbotClient({ token: TOKEN }), "type:Person");
    } finally {
      globalThis.fetch = original;
    }
    same(seen.length, 1, "requests");
  },

  async "streams server-sent events and NDJSON"(sdk) {
    const events = [
      'data: {"choices":[{"delta":{"content":"Hel',
      'lo"}}]}\n\ndata: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      "data: [DONE]\n\n",
    ];
    const sse = mockFetch(() => new Response(chunked(events), { headers: { "Content-Type": "text/event-stream" } }));
    const asker = new sdk.DiffbotClient({ token: TOKEN, fetch: sse.fetchFn });
    let text = "";
    for await (const chunk of sdk.ask(asker, [{ role: "user", content: "hi" }])) text += chunk;
    same(text, "Hello world", "ask() text");
    same(sse.seen[0]?.headers.get("authorization"), `Bearer ${TOKEN}`, "Authorization");

    const ndjson = mockFetch(() => new Response(chunked(['{"name":"A"}\n{"na', 'me":"B"}\n'])));
    const client = new sdk.DiffbotClient({ token: TOKEN, fetch: ndjson.fetchFn });
    const rows: unknown[] = [];
    for await (const row of await sdk.dql(client, "type:Person", { format: "jsonl" })) rows.push(row);
    same(rows, [{ name: "A" }, { name: "B" }], "jsonl rows");
  },

  async "maps an HTTP error and redacts the token"(sdk) {
    const { fetchFn } = mockFetch(() => json({ message: `bad token ${TOKEN}` }, 401));
    const client = new sdk.DiffbotClient({ token: TOKEN, fetch: fetchFn });
    const error = await thrownBy(() => sdk.dql(client, "type:Person"));
    if (!(error instanceof sdk.AuthError)) throw error;
    same(error.statusCode, 401, "statusCode");
    same(error.message.includes(TOKEN), false, "token in the error message");
  },

  async "times out and honours the caller's AbortSignal"(sdk) {
    // The SDK's timeout timer is unref'd, so on its own it does not keep Node running.
    const keepAlive = setInterval(() => undefined, 1_000);
    try {
      const never: Sdk.FetchFn = () => new Promise<Response>(() => undefined);
      const client = new sdk.DiffbotClient({ token: TOKEN, fetch: never, timeout: 20, retry: false });
      same(((await thrownBy(() => sdk.dql(client, "type:Person"))) as Error).name, "TimeoutError", "timeout");
      const caller = new AbortController();
      const reason = new Error("stop");
      const pending = thrownBy(() => sdk.dql(client, "type:Person", { signal: caller.signal }));
      caller.abort(reason);
      same((await pending) === reason, true, "abort reason");
    } finally {
      clearInterval(keepAlive);
    }
  },
};

/** Runs every check against `sdk`. Returns the names that passed; throws if any failed. */
export async function runSmoke(sdk: SdkModule): Promise<string[]> {
  const passed: string[] = [];
  const failed: string[] = [];
  for (const [name, check] of Object.entries(checks)) {
    try {
      await check(sdk);
      passed.push(name);
    } catch (error) {
      failed.push(`${name}: ${String(error)}`);
    }
  }
  if (failed.length) throw new Error(`${failed.length} runtime check(s) failed:\n  ${failed.join("\n  ")}`);
  return passed;
}
