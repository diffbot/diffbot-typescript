import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APIError,
  AuthError,
  DiffbotClient,
  InvalidResponseError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  research,
  type DiffbotClientOptions,
  type ResearchOptions,
} from "../src/index.js";
import { createMockFetch, jsonResponse, sseResponse, type MockRequest } from "./helpers/mock-fetch.js";

function clientFor(
  respond: (request: MockRequest) => Response | Promise<Response>,
  options: Partial<DiffbotClientOptions> = {},
) {
  const requests: MockRequest[] = [];
  const db = new DiffbotClient({
    token: "test-token",
    fetch: createMockFetch((request) => {
      requests.push(request);
      return respond(request);
    }),
    ...options,
  });
  return { db, requests };
}

/** A body that sends `text` and then stays open, recording whether it was cancelled. */
function openStream(text: string) {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      if (text) controller.enqueue(new TextEncoder().encode(text));
    },
    cancel: () => {
      state.cancelled = true;
    },
  });
  return { response: new Response(body), state };
}

const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const chunk = (delta: object, finishReason: string | null = null) => ({
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

const ANSWER = [
  "**Emmerson Mnangagwa** is the President of Zimbabwe.[1][2]",
  "",
  "**Sources**",
  "",
  "1. **[President of Zimbabwe](https://en.wikipedia.org/wiki/President_of_Zimbabwe)** · en.wikipedia.org  ",
  "   incumbent since 24 November 2017",
  "2. **[Zimbabwe [profile]](https://example.com/Zimbabwe_(country)?a=1)** · example.com",
].join("\n");

/** The stream as the API was observed to send it: a trace, the answer in one chunk, no `[DONE]`. */
const EVENTS = [
  chunk({ role: "assistant", content: "" }),
  chunk({ reasoning_content: "Searching: president of Zimbabwe. ", content: null }),
  chunk({ reasoning_content: "Adding citations.", content: null }),
  chunk({ content: ANSWER }),
  chunk({}, "stop"),
];
const STREAM = EVENTS.map(data).join("");

const answering = (text: string) => clientFor(() => sseResponse(text));

describe("research request", () => {
  it("sends one streamed POST to Search Agent with a bearer token", async () => {
    const { db, requests } = answering(STREAM);
    await research(db, "  Who is the president of Zimbabwe?\n");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("https://llm.diffbot.com/v1/chat/completions");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer test-token");
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
      model: "diffbot-search-agent",
      messages: [{ role: "user", content: "  Who is the president of Zimbabwe?\n" }],
      stream: true,
    });
  });

  it("ignores untyped model, tools and response_format options", async () => {
    const { db, requests } = answering(STREAM);
    const options = { model: "other", tools: [], response_format: { type: "json_object" } };
    await research(db, "q", options as ResearchOptions);
    expect(Object.keys(JSON.parse(requests[0]?.body ?? "") as object).sort()).toEqual(["messages", "model", "stream"]);
  });

  it("follows llmBase and passes messages through", async () => {
    const { db, requests } = clientFor(() => sseResponse(STREAM), { llmBase: "https://llm.staging.example.com" });
    const messages = [
      { role: "user" as const, content: "Who leads Japan?" },
      { role: "assistant" as const, content: "The prime minister." },
      { role: "user" as const, content: "Since when?" },
    ];
    await research(db, "", { messages });
    expect(requests[0]?.url).toBe("https://llm.staging.example.com/v1/chat/completions");
    expect((JSON.parse(requests[0]?.body ?? "") as { messages: unknown }).messages).toEqual(messages);
  });

  it.each<[string, unknown, ResearchOptions]>([
    ["an empty query", "", {}],
    ["a blank query", " \n\t", {}],
    ["a non-string query", 42, {}],
    ["empty messages", "", { messages: [] }],
    ["both query and messages", "q", { messages: [{ role: "user", content: "q" }] }],
  ])("rejects %s without sending", async (_name, query, options) => {
    const { db, requests } = answering(STREAM);
    await expect(research(db, query as string, options)).rejects.toBeInstanceOf(ValidationError);
    expect(requests).toHaveLength(0);
  });
});

describe("research stream assembly", () => {
  it.each([
    ["stop without [DONE]", STREAM, "stop"],
    ["stop then [DONE]", `${STREAM}data: [DONE]\n\n`, "stop"],
    ["EOF without a finish_reason", EVENTS.slice(0, -1).map(data).join(""), undefined],
  ])("ends on %s", async (_name, stream, finishReason) => {
    const result = await research(answering(stream).db, "q");
    expect(result.answer).toBe(ANSWER);
    expect(result.finishReason).toBe(finishReason);
  });

  it.each([
    ["stop", STREAM],
    ["[DONE]", `${EVENTS.slice(0, -1).map(data).join("")}data: [DONE]\n\n`],
  ])("resolves after %s while the connection stays open, and cancels it", async (_name, stream) => {
    const { response, state } = openStream(stream);
    const result = await research(clientFor(() => response).db, "q");
    expect(result.answer).toBe(ANSWER);
    expect(state.cancelled).toBe(true);
  });

  it("keeps the reasoning apart from the answer", async () => {
    const result = await research(answering(STREAM).db, "q");
    expect(result.reasoning).toBe("Searching: president of Zimbabwe. Adding citations.");
    expect(result.answer).toBe(ANSWER);
    expect(result.answer).not.toContain("Searching");
  });

  it("joins content pieces and skips keep-alives and events without a delta", async () => {
    const stream = [
      ": keep-alive\n\n",
      data(chunk({ content: "Hello " })),
      data(null),
      data({ choices: [] }),
      data(chunk({ content: "world" }, "stop")),
    ].join("");
    const result = await research(answering(stream).db, "q");
    expect(result.answer).toBe("Hello world");
    expect(result.reasoning).toBeUndefined();
  });

  it("returns usage when present, and every event in raw", async () => {
    const usage = { prompt_tokens: 24488, completion_tokens: 472, total_tokens: 24960 };
    const events = [chunk({ content: "a" }), { ...chunk({}, "stop"), usage }];
    const result = await research(answering(events.map(data).join("")).db, "q");
    expect(result.usage).toEqual(usage);
    expect(result.raw).toEqual(events);
    expect((await research(answering(STREAM).db, "q")).usage).toBeUndefined();
  });
});

describe("research sources", () => {
  const sourcesOf = async (answer: string) => {
    const result = await research(answering(data(chunk({ content: answer }, "stop"))).db, "q");
    expect(result.answer).toBe(answer);
    return result.sources;
  };

  it("parses the Sources list", async () => {
    expect(await sourcesOf(ANSWER)).toEqual([
      {
        index: 1,
        title: "President of Zimbabwe",
        url: "https://en.wikipedia.org/wiki/President_of_Zimbabwe",
        domain: "en.wikipedia.org",
      },
      {
        index: 2,
        title: "Zimbabwe [profile]",
        url: "https://example.com/Zimbabwe_(country)?a=1",
        domain: "example.com",
      },
    ]);
  });

  it("takes the domain from the URL when the entry has none", async () => {
    expect(await sourcesOf("**Sources**\n\n1. [A](https://a.example.org/x?y=1)")).toEqual([
      { index: 1, title: "A", url: "https://a.example.org/x?y=1", domain: "a.example.org" },
    ]);
  });

  it("takes the first link of an entry whose note has another", async () => {
    const entry = "1. **[A](https://a.example/x)** · a.example - see also [B](https://b.example)";
    expect(await sourcesOf(`**Sources**\n\n${entry}`)).toEqual([
      { index: 1, title: "A", url: "https://a.example/x", domain: "a.example" },
    ]);
  });

  it("uses the last list", async () => {
    const answer = "**Sources**\n\n1. [Old](https://old.example)\n\n**Sources**\n\n1. [New](https://new.example)";
    expect((await sourcesOf(answer)).map((source) => source.title)).toEqual(["New"]);
  });

  it.each([
    "No sources here.",
    "1. [A](https://a.example)",
    "**Sources**\n\n- [A](https://a.example)\n1. A, https://a.example\n2. [B](javascript:alert(1))",
  ])("is empty for %j", async (answer) => {
    expect(await sourcesOf(answer)).toEqual([]);
  });
});

describe("research errors", () => {
  it.each([
    [400, APIError],
    [401, AuthError],
    [404, NotFoundError],
    [429, RateLimitError],
    [500, APIError],
    [503, APIError],
  ])("maps HTTP %i with a string detail, without retrying", async (status, errorClass) => {
    const { db, requests } = clientFor(() => jsonResponse({ detail: "Exception: nope." }, status));
    const error: unknown = await research(db, "q").catch((e: unknown) => e);
    expect((error as Error).constructor).toBe(errorClass);
    expect(error).toMatchObject({ statusCode: status, apiMessage: "Exception: nope." });
    expect(requests).toHaveLength(1);
  });

  it("decodes a 422 detail array", async () => {
    const detail = [
      { loc: ["body", "messages", 0], msg: "Field required", type: "missing" },
      { msg: "Second" },
      "third",
      { unknown: true },
    ];
    const { db } = clientFor(() => jsonResponse({ detail }, 422));
    await expect(research(db, "q")).rejects.toMatchObject({
      name: "APIError",
      statusCode: 422,
      apiMessage: "body.messages.0: Field required; Second; third",
    });
  });

  it.each([[[]], [{ a: 1 }], [null]])("falls back to the body for detail %j", async (detail) => {
    const { db } = clientFor(() => jsonResponse({ detail }, 400));
    const error = (await research(db, "q").catch((e: unknown) => e)) as APIError;
    expect(error.apiMessage).toBeUndefined();
    expect(error.message).toContain(JSON.stringify({ detail }));
  });

  it("redacts an echoed token", async () => {
    const { db } = clientFor(() => jsonResponse({ detail: "bad token test-token" }, 401));
    await expect(research(db, "q")).rejects.toMatchObject({ apiMessage: "bad token REDACTED" });
  });

  it("does not retry a transport failure", async () => {
    const { db, requests } = clientFor(() => {
      throw new TypeError("fetch failed");
    });
    await expect(research(db, "q")).rejects.toThrow("fetch failed");
    expect(requests).toHaveLength(1);
  });

  it("does not follow a redirect", async () => {
    const { db, requests } = clientFor(
      () => new Response(null, { status: 307, headers: { Location: "https://llm.diffbot.com/elsewhere" } }),
    );
    await expect(research(db, "q")).rejects.toMatchObject({ name: "APIError", statusCode: 307 });
    expect(requests).toHaveLength(1);
  });

  it.each([
    data({ detail: "overloaded" }),
    data({ error: { message: "overloaded" } }),
    'event: error\ndata: {"message":"overloaded"}\n\n',
  ])("throws for a failure inside the stream, after partial text: %j", async (event) => {
    const { db, requests } = answering(data(chunk({ content: "partial" })) + event);
    await expect(research(db, "q")).rejects.toMatchObject({ name: "APIError", apiMessage: "overloaded" });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["an empty stream", ""],
    ["a trace without an answer", data(chunk({ reasoning_content: "hm" })) + data(chunk({}, "stop"))],
    ["a stream cut inside an event", data(chunk({ content: "partial" })) + data(chunk({ content: "x" })).slice(0, 20)],
  ])("throws InvalidResponseError for %s", async (_name, stream) => {
    await expect(research(answering(stream).db, "q")).rejects.toBeInstanceOf(InvalidResponseError);
  });
});

describe("research timeout", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function timers(clientTimeout: number | undefined, timeout?: number) {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const { db } = clientFor(() => sseResponse(STREAM), { timeout: clientTimeout });
    await research(db, "q", { timeout });
    return spy.mock.calls.map((call) => call[1]);
  }

  it("raises the 30s client default to 600s", async () => {
    expect(await timers(undefined)).toEqual([600_000]);
  });

  it("keeps a larger client timeout", async () => {
    expect(await timers(700_000)).toEqual([700_000]);
  });

  it("honours a per-call timeout", async () => {
    expect(await timers(undefined, 5_000)).toEqual([5_000]);
  });

  it("times out on a silent stream, once, and cancels it", async () => {
    const { response, state } = openStream("");
    const { db, requests } = clientFor(() => response);
    await expect(research(db, "q", { timeout: 20 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(requests).toHaveLength(1);
    expect(state.cancelled).toBe(true);
  });

  it("rejects with the caller's reason on abort", async () => {
    const { response, state } = openStream(data(chunk({ reasoning_content: "hm" })));
    const controller = new AbortController();
    const reason = new Error("stopped by the caller");
    const pending = research(clientFor(() => response).db, "q", { signal: controller.signal });
    setTimeout(() => controller.abort(reason), 10);
    await expect(pending).rejects.toBe(reason);
    expect(state.cancelled).toBe(true);
  });
});
