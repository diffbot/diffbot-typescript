/** A recording `fetch` and an independent parser for what the SDK sent. No network. */
import type { FetchFn } from "@diffbot/typescript";

/** One request as it reached the transport. */
export interface Sent {
  method: string;
  /** Origin and path, without the query. */
  target: string;
  /** Decoded query parameters, in order, with repeats. */
  query: Array<[string, string]>;
  headers: Record<string, string>;
  body: string;
}

/** Decodes a query string by hand, so that the SDK's own encoder is not trusted to agree with itself. */
export function parseQuery(query: string): Array<[string, string]> {
  if (!query) return [];
  const decode = (part: string) => decodeURIComponent(part.replaceAll("+", " "));
  return query.split("&").map((pair) => {
    const at = pair.indexOf("=");
    return at === -1 ? [decode(pair), ""] : [decode(pair.slice(0, at)), decode(pair.slice(at + 1))];
  });
}

export function parseRequest(url: string, init: RequestInit = {}): Sent {
  const hash = url.indexOf("#");
  const bare = hash === -1 ? url : url.slice(0, hash);
  const mark = bare.indexOf("?");
  return {
    method: init.method ?? "GET",
    target: mark === -1 ? bare : bare.slice(0, mark),
    query: parseQuery(mark === -1 ? "" : bare.slice(mark + 1)),
    headers: Object.fromEntries(new Headers(init.headers)),
    body: typeof init.body === "string" ? init.body : "",
  };
}

export type Answer = (request: Sent, index: number, init: RequestInit) => Response | Promise<Response>;

/** A `fetch` that records each request and answers from `answer`. */
export function recordingFetch(answer: Answer): { fetch: FetchFn; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: FetchFn = async (input, init = {}) => {
    const request = parseRequest(String(input), init);
    sent.push(request);
    return answer(request, sent.length - 1, init);
  };
  return { fetch, sent };
}

export const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

/** One event of an `ask` stream. */
export const delta = (content: unknown): string => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

/** A body delivered in the given chunks. */
export function chunked(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[next++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

/** Splits `bytes` at `cuts`, which may fall inside a UTF-8 character. */
export function split(bytes: Uint8Array, cuts: readonly number[]): Uint8Array[] {
  const at = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort((a, b) => a - b);
  return [0, ...at].map((start, i) => bytes.slice(start, at[i] ?? bytes.length));
}
