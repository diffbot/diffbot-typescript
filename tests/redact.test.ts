import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  APIError,
  DiffbotClient,
  ExtractionError,
  ValidationError,
  account,
  crawl,
  crawlDownload,
  dql,
  extract,
  redactSecrets,
  webSearch,
} from "../src/index.js";
import { createMockFetch, jsonResponse } from "./helpers/mock-fetch.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const OTHER = "ffffeeeeddddccccbbbbaaaa99998888";

describe("redactSecrets", () => {
  it.each([
    [`https://api.diffbot.com/v3/analyze?token=${OTHER}&url=a`, "https://api.diffbot.com/v3/analyze?token=REDACTED&url=a"],
    [`token%3D${OTHER}`, "token%3DREDACTED"],
    [`Authorization: Bearer ${OTHER}`, "Authorization: Bearer REDACTED"],
    [`{"token": "${OTHER}", "a": 1}`, '{"token": "REDACTED", "a": 1}'],
    [`{'token':'${OTHER}'}`, "{'token':'REDACTED'}"],
    [`{"error":"{\\"token\\":\\"${OTHER}\\"}"}`, '{"error":"{\\"token\\":\\"REDACTED\\"}"}'],
    ['{"token": null}', '{"token": null}'],
    ['{"token": ""}', '{"token": ""}'],
    ["Unauthorized. Incorrect token.", "Unauthorized. Incorrect token."],
  ])("redacts %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(redactSecrets(expected)).toBe(expected);
  });

  it("removes every literal occurrence of the given token", () => {
    expect(redactSecrets(`bad key ${TOKEN} (${TOKEN})`, TOKEN)).toBe("bad key REDACTED (REDACTED)");
  });

  it("does not literal-replace an implausibly short token", () => {
    expect(redactSecrets("fetch failed", "t")).toBe("fetch failed");
  });
});

/** Everything a logger could print: message, stack and every own property. */
async function failureDump(call: Promise<unknown>): Promise<string> {
  const error = await call.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );
  return inspect(error, { depth: 10 });
}

function client(handler: Parameters<typeof createMockFetch>[0]) {
  return new DiffbotClient({ token: TOKEN, retry: false, fetch: createMockFetch(handler) });
}

async function drain(events: AsyncGenerator<unknown>): Promise<void> {
  for await (const event of events) void event;
}

describe("a client's debug forms", () => {
  it("show no token", () => {
    const db = new DiffbotClient({ token: TOKEN });
    expect(db.token).toBe(TOKEN);
    expect(inspect(db, { depth: 10 }) + JSON.stringify(db)).not.toContain(TOKEN);
  });
});

describe("error message cap", () => {
  it.each([jsonResponse({ message: "x".repeat(50_000) }, 500), new Response("x".repeat(50_000), { status: 500 })])(
    "holds, says what was cut, and keeps the body",
    async (response) => {
      const error = await account(client(() => response)).catch((e: unknown) => e as APIError);
      const { message, body } = error as APIError;
      expect(message.length).toBeLessThanOrEqual(500);
      expect(message).toMatch(/\.\.\. \[truncated\]$/);
      expect(body.length).toBeGreaterThanOrEqual(50_000);
    },
  );
});

const LEAK = `token ${TOKEN} url ?token=${OTHER} Bearer ${OTHER} {"token":"${OTHER}"}`;

function expectClean(dump: string): void {
  expect(dump).not.toContain(TOKEN);
  expect(dump).not.toContain(OTHER);
  expect(dump).toContain("REDACTED");
}

describe("thrown errors never carry the token", () => {
  it.each([400, 401, 404, 429, 500])("HTTP %i: message, body and headers", async (status) => {
    const db = client(
      () =>
        new Response(JSON.stringify({ message: LEAK, requestId: TOKEN }), {
          status,
          headers: { "x-echo": LEAK, "retry-after": TOKEN },
        }),
    );
    expectClean(await failureDump(account(db)));
    expectClean(await failureDump(dql(db, "type:Organization")));
    expectClean(await failureDump(webSearch(db, "q")));
  });

  it("non-JSON error bodies, scrubbed before truncation", async () => {
    const db = client(() => new Response(`${"x".repeat(180)} ${TOKEN}`, { status: 502 }));
    const dump = await failureDump(account(db));
    expect(dump).not.toContain(TOKEN.slice(0, 8));
  });

  it("extraction errors on HTTP 200", async () => {
    const db = client(() => jsonResponse({ errorCode: 500, error: LEAK }));
    expectClean(await failureDump(extract(db, "example.com")));
  });

  it("crawl create and download errors on HTTP 200", async () => {
    const db = client(() => jsonResponse({ errorCode: 505, error: LEAK }));
    expectClean(await failureDump(drain(crawl(db, "example.com"))));
    expectClean(await failureDump(crawlDownload(db, "job")));
  });

  it("failed crawl job status", async () => {
    const db = client((req) => {
      if (req.url.endsWith("/data")) return new Response("");
      return jsonResponse({ jobs: [{ jobStatus: { status: 1, message: `error: ${LEAK}` } }] });
    });
    expectClean(await failureDump(drain(crawl(db, "example.com", { watch: true }))));
  });

  it("fetch failures that quote the request URL, keeping the error type", async () => {
    const db = new DiffbotClient({
      token: TOKEN,
      retry: false,
      fetch: (input) => {
        const url = input as string;
        return Promise.reject(new TypeError(`request to ${url} failed`, { cause: new Error(`GET ${url}`) }));
      },
    });
    await expect(account(db)).rejects.toBeInstanceOf(TypeError);
    expectClean(await failureDump(account(db)));
  });

  it("DOMException timeouts, whose message is a getter", async () => {
    const db = new DiffbotClient({
      token: TOKEN,
      retry: false,
      fetch: () => Promise.reject(new DOMException(`timed out: ?token=${TOKEN}`, "TimeoutError")),
    });
    await expect(account(db)).rejects.toMatchObject({ name: "TimeoutError", message: "timed out: ?token=REDACTED" });
  });

  it("invalid header values that quote a Bearer token", async () => {
    const db = new DiffbotClient({
      token: TOKEN,
      retry: false,
      fetch: (_input, init) =>
        Promise.reject(new TypeError(`invalid header value: ${new Headers(init?.headers).get("authorization") ?? ""}`)),
    });
    expectClean(await failureDump(webSearch(db, "q")));
  });

  it("a token with a control character is rejected without quoting it", () => {
    for (const token of [`${TOKEN}\nx`, `${TOKEN}\u0085`]) {
      let error: unknown;
      try {
        new DiffbotClient({ token });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ValidationError);
      expect(inspect(error)).not.toContain(TOKEN);
    }
  });

  it("a token echoed percent-encoded or JSON-escaped", async () => {
    const token = 'ab+cd/ef="gh%ij\\klmnopqrstuvwxyz';
    const lower = encodeURIComponent(token).toLowerCase();
    const db = new DiffbotClient({
      token,
      retry: false,
      fetch: () =>
        Promise.resolve(jsonResponse({ message: `x ${encodeURIComponent(token)} ${lower} ${token} y` }, 500)),
    });
    const error = await account(db).catch((e: unknown) => e as APIError);
    expect(error).toMatchObject({ apiMessage: "x REDACTED REDACTED REDACTED y" });
  });

  it("own properties of an error thrown by a custom fetch", async () => {
    const error = Object.assign(new Error("boom"), {
      config: { url: `https://x/?t=${TOKEN}`, list: [TOKEN] },
      errors: [new Error(TOKEN)],
    });
    const db = new DiffbotClient({ token: TOKEN, retry: false, fetch: () => Promise.reject(error) });
    expectClean(await failureDump(account(db)));
  });

  it("a frozen error is replaced, keeping its name", async () => {
    const error = Object.freeze(Object.assign(new Error(`GET ?token=${TOKEN}`), { name: "TimeoutError" }));
    const db = new DiffbotClient({ token: TOKEN, retry: false, fetch: () => Promise.reject(error) });
    await expect(account(db)).rejects.toMatchObject({ name: "TimeoutError", message: "GET ?token=REDACTED" });
  });

  it("errors constructed directly still scrub the generic patterns", () => {
    expect(new APIError(500, `?token=${OTHER}`).message).not.toContain(OTHER);
    expect(new ExtractionError(500, `Bearer ${OTHER}`).error).toBe("Bearer REDACTED");
  });
});
