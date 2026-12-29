import { isErrorEvent, type ChatMessage } from "./ask.js";
import type { DiffbotClient } from "./client.js";
import { isJsonObject, parseJsonText, unsafeCast } from "./decode.js";
import { ValidationError } from "./errors.js";
import { ensureOk, SEND_ONCE, type CallOptions } from "./http.js";
import type { JsonObject } from "./json.js";
import { invalidResponse, readLines, reportedError } from "./response.js";
import type { ChatCompletionRequest } from "./types/undocumented.js";

/** Fixed: the endpoint answers any other model with a misleading HTTP 500. */
const MODEL = "diffbot-search-agent";

/**
 * Minimum transport timeout (ms) for `research`, including reading the streamed body.
 * Broad questions have taken over four minutes.
 */
export const RESEARCH_TIMEOUT = 600_000;

export interface ResearchOptions extends CallOptions {
  /**
   * A whole conversation, for follow-up questions, instead of a single question. Pass an
   * empty `query` with it; giving both throws `ValidationError`.
   */
  messages?: ChatMessage[];
  /**
   * Transport timeout (ms) for the whole call, including reading the body. Defaults to the
   * larger of the client timeout and `RESEARCH_TIMEOUT` (600s).
   */
  timeout?: number;
}

/** One entry of the answer's Sources list. */
export interface ResearchSource {
  /** The number that the `[n]` markers in the answer refer to. */
  index: number;
  title: string;
  url: string;
  domain: string;
}

/** Token counts, when the server reports them. */
export interface ResearchUsage extends JsonObject {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ResearchResult {
  /** The answer as Markdown, unchanged, with its `[n]` markers and Sources list. It is prose, not JSON. */
  answer: string;
  /** Parsed from the answer's Sources list on a best-effort basis; empty if it has none in the known format. */
  sources: ResearchSource[];
  /** The agent's research trace, which is not part of the answer. */
  reasoning?: string;
  usage?: ResearchUsage;
  /** `"stop"` for a complete answer. Unset if the stream ended without giving a reason. */
  finishReason?: string;
  /** Every event of the response stream as decoded, in order. */
  raw: JsonObject[];
}

function requestMessages(query: string, messages: ChatMessage[] | undefined): ChatMessage[] {
  if (messages === undefined) {
    // The type check defends against a plain-JS caller passing a non-string.
    if (typeof query !== "string" || !query.trim()) throw new ValidationError("query must be a non-empty string");
    return [{ role: "user", content: query }];
  }
  if (query) throw new ValidationError("pass either query or messages, not both");
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ValidationError("messages must be a non-empty array");
  }
  return messages;
}

const SOURCES_HEADING = /^\s*\*\*Sources:?\*\*:?\s*$/;
/** `1. **[Title](https://example.com/page)** · example.com`; titles may hold brackets and URLs parentheses. */
const SOURCE_ENTRY = /^ {0,3}(\d+)\.\s+(?:\*\*)?\[(.+?)\]\((https?:\/\/\S+)\)(?:\*\*)?(?:\s*·\s*(\S+))?/;

/** The entries of the last `**Sources**` list in `answer`. The format is observed, not documented. */
function parseSources(answer: string): ResearchSource[] {
  let sources: ResearchSource[] | undefined;
  for (const line of answer.split("\n")) {
    if (SOURCES_HEADING.test(line)) {
      sources = [];
      continue;
    }
    const [, index, title, url, domain] = SOURCE_ENTRY.exec(line) ?? [];
    if (index === undefined || title === undefined || url === undefined) continue;
    const host = /^https?:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";
    sources?.push({ index: Number(index), title, url, domain: domain ?? host });
  }
  return sources ?? [];
}

/** An error as this endpoint words it, `{ detail }`, sent as an event of an HTTP 200 stream. */
function isDetailEvent(data: unknown): boolean {
  return isJsonObject(data) && data.detail !== undefined && data.choices === undefined;
}

/** The JSON objects of the event stream. Throws for an error event and for a stream cut inside an event. */
async function* streamEvents(response: Response, token: string): AsyncGenerator<JsonObject> {
  let eventName = "";
  for await (const { text, terminated } of readLines(response)) {
    const line = text.trim();
    if (!line) {
      eventName = "";
      continue;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice("event:".length).trim();
      continue;
    }
    const payload = line.replace(/^data: ?/, "");
    // Search Agent does not send it, but other chat completion servers do.
    if (payload === "[DONE]") return;
    let data: unknown;
    try {
      data = parseJsonText<unknown>(payload);
    } catch {
      // A keep-alive comment, unless it is half an event at the very end.
      if (!terminated && payload.startsWith("{")) {
        throw invalidResponse(response, "the stream was cut short", payload, token);
      }
    }
    if (isErrorEvent(eventName, data) || isDetailEvent(data)) throw reportedError(response, payload, token);
    if (isJsonObject(data)) yield data;
  }
}

async function readResult(response: Response, token: string): Promise<ResearchResult> {
  let answer = "";
  let reasoning = "";
  let usage: ResearchUsage | undefined;
  let finishReason: string | undefined;
  const raw: JsonObject[] = [];
  for await (const event of streamEvents(response, token)) {
    raw.push(event);
    if (isJsonObject(event.usage)) usage = unsafeCast<ResearchUsage>(event.usage);
    const choice: unknown = Array.isArray(event.choices) ? event.choices[0] : undefined;
    if (!isJsonObject(choice)) continue;
    if (isJsonObject(choice.delta)) {
      const { content, reasoning_content: trace } = choice.delta;
      if (typeof content === "string") answer += content;
      if (typeof trace === "string") reasoning += trace;
    }
    if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
    // The end of the answer, even if the server keeps the connection open.
    if (finishReason === "stop") break;
  }
  if (!answer) throw invalidResponse(response, "the stream ended without an answer", "", token);
  return { answer, sources: parseSources(answer), reasoning: reasoning || undefined, usage, finishReason, raw };
}

/**
 * Research a question with Diffbot Search Agent, which searches the web, reads pages and
 * queries the Knowledge Graph over multiple steps. Light questions finish in seconds; broad
 * ones can take several minutes. The answer is Markdown prose with citations.
 *
 * The request is sent once and never retried, whatever the client's retry policy, because a
 * retry would repeat the whole research. Throws `ValidationError` for a blank `query`,
 * `APIError` or a subclass for a failure, and `InvalidResponseError` if there is no answer.
 */
export async function research(
  client: DiffbotClient,
  query: string,
  options: ResearchOptions = {},
): Promise<ResearchResult> {
  const messages = requestMessages(query, options.messages);
  // Streamed because a plain response sends nothing until the answer is ready, and proxies
  // drop a connection that is silent for minutes.
  const payload: ChatCompletionRequest = { model: MODEL, messages, stream: true };
  const response = await client.http.post(client.searchAgentUrl, {
    ...SEND_ONCE,
    headers: { Authorization: `Bearer ${client.token}` },
    json: payload,
    timeout: options.timeout ?? Math.max(client.http.defaultTimeout, RESEARCH_TIMEOUT),
    signal: options.signal,
  });
  await ensureOk(response, client.token);
  return readResult(response, client.token);
}
