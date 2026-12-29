import type { DiffbotClient } from "./client.js";
import { isJsonObject, parseJsonText, unsafeCast } from "./decode.js";
import { ValidationError } from "./errors.js";
import { closable } from "./exchange.js";
import { ensureOk, type CallOptions } from "./http.js";
import type { JsonObject } from "./json.js";
import { capMessage } from "./redact.js";
import { invalidResponse, readLines, reportedError, reportsError } from "./response.js";
import type { ChatCompletionRequest, ChatRole } from "./types/undocumented.js";

export type { ChatRole } from "./types/undocumented.js";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

const MODEL = "diffbot-small-xl";

/**
 * Minimum transport timeout (ms) for an `ask` stream. The fetch signal also bounds
 * reading the streamed body, and the RAG loop can run well past the 30s client
 * default before it finishes answering.
 */
export const ASK_TIMEOUT = 120_000;

/** `response_format` types accepted by the Diffbot LLM endpoint. */
export const RESPONSE_FORMAT_TYPES = ["text", "json_object", "json_schema"] as const;
export type ResponseFormatType = (typeof RESPONSE_FORMAT_TYPES)[number];

export interface ResponseFormat extends JsonObject {
  type: ResponseFormatType;
  json_schema?: { name?: string; schema: JsonObject };
}

export interface AskOptions extends CallOptions {
  /**
   * Constrain the output, e.g. `{ type: "json_object" }` or `jsonSchemaFormat(schema)`.
   * Prefer a schema: `json_object` applies no server-side grammar.
   */
  responseFormat?: ResponseFormat;
  /**
   * Transport timeout (ms) for the whole stream, including reading the body. Defaults
   * to the larger of the client timeout and `ASK_TIMEOUT` (120s).
   */
  timeout?: number;
}

/**
 * Build a `response_format` that constrains output to `schema`. The endpoint requires
 * the schema nested under `json_schema.schema`; anywhere else is ignored server-side
 * without an error, so prefer this helper over hand-building the object.
 */
export function jsonSchemaFormat(schema: JsonObject, name = "response"): ResponseFormat {
  // These checks are unreachable if the caller respects `schema: JsonObject` — they
  // defend against a plain-JS caller (or an `any`/`as` escape) passing something else.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new ValidationError("schema must be a JSON Schema object");
  }
  return { type: "json_schema", json_schema: { name, schema } };
}

/** Reject shapes the endpoint would accept but silently not enforce. */
function validateResponseFormat(responseFormat: ResponseFormat | undefined): void {
  if (responseFormat === undefined) return;
  // Same rationale as jsonSchemaFormat above: defends against a caller not using the
  // declared `ResponseFormat` type, where these fields aren't actually guaranteed.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (responseFormat === null || typeof responseFormat !== "object" || Array.isArray(responseFormat)) {
    throw new ValidationError("responseFormat must be an object");
  }
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  const fmtType = responseFormat.type ?? "text";
  if (!RESPONSE_FORMAT_TYPES.includes(fmtType)) {
    throw new ValidationError(
      `responseFormat type must be one of ${RESPONSE_FORMAT_TYPES.join(", ")}; got ${JSON.stringify(fmtType)}`,
    );
  }
  if (fmtType === "json_schema") {
    const jsonSchema = responseFormat.json_schema;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (jsonSchema === null || typeof jsonSchema !== "object" || !("schema" in jsonSchema)) {
      throw new ValidationError(
        'responseFormat { type: "json_schema" } requires the schema nested as ' +
          "{ json_schema: { schema: {...} } }. Without it the server returns 200 and " +
          "ignores the constraint. Use jsonSchemaFormat(schema) to build it.",
      );
    }
  }
}

// The RAG loop may prefix its final answer with a think block, and the model
// occasionally wraps JSON in a markdown fence despite being told not to.
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/g;
const JSON_FENCE = /^```(?:json)?\s*|\s*```$/gm;

/** Parse the model's final answer as JSON, tolerating think blocks and fences. */
export function extractJson(text: string): unknown {
  let cleaned = text.replace(THINK_BLOCK, "").trim();
  cleaned = cleaned.replace(JSON_FENCE, "").trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to span search
  }

  // Fall back to the outermost object or array span in the response.
  const spans: Array<[number, string]> = [];
  for (const [opener, closer] of [
    ["{", "}"],
    ["[", "]"],
  ] as const) {
    const start = cleaned.indexOf(opener);
    const end = cleaned.lastIndexOf(closer);
    if (start !== -1 && end > start) spans.push([start, cleaned.slice(start, end + 1)]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (const [, span] of spans) {
    try {
      return JSON.parse(span);
    } catch {
      continue;
    }
  }

  throw new ValidationError(
    `could not parse JSON from the model response: ${JSON.stringify(capMessage(text, 200))}`,
  );
}

/**
 * Schema used when the caller wants JSON but has no shape in mind. This goes through
 * the json_schema path rather than `{ type: "json_object" }` on purpose: json_object
 * applies no server-side grammar, so the RAG loop's internal <functioncall> JSON
 * satisfies it and gets returned as the final answer. That is reproducible whenever
 * the request carries a system message.
 */
export const ANY_OBJECT_SCHEMA: JsonObject = { type: "object" };

function resolveFormat(
  schema: JsonObject | undefined,
  responseFormat: ResponseFormat | undefined,
): ResponseFormat {
  if (schema !== undefined && responseFormat !== undefined) {
    throw new ValidationError("pass either schema or responseFormat, not both");
  }
  if (responseFormat !== undefined) return responseFormat;
  return jsonSchemaFormat(schema ?? ANY_OBJECT_SCHEMA);
}

function isFunctionCallLeak(value: unknown): value is { name: string; arguments: unknown } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return "name" in value && value.name === "functioncall" && "arguments" in value;
}

/** Catch the internal tool call surfacing as the answer (see ANY_OBJECT_SCHEMA). */
function checkToolCallLeak<T>(parsed: T): T {
  if (isFunctionCallLeak(parsed)) {
    throw new ValidationError(
      "the model returned its internal tool call instead of an answer; this happens with " +
        'responseFormat { type: "json_object" } because the server applies no grammar to it. ' +
        "Pass a schema instead.",
    );
  }
  return parsed;
}

/** True for an event that reports a failure, in any of the shapes a chat completion stream uses. */
export function isErrorEvent(eventName: string, data: unknown): boolean {
  if (eventName === "error") return true;
  if (!isJsonObject(data)) return false;
  const hasError = data.error !== undefined && data.error !== null && data.error !== false;
  return hasError || reportsError(data) || data.type === "error" || data.object === "error";
}

/** The text delta of a chat completion chunk, or `undefined` if it has none. */
function textDelta(data: unknown): string | undefined {
  if (!isJsonObject(data) || !Array.isArray(data.choices)) return undefined;
  const choice: unknown = data.choices[0];
  if (!isJsonObject(choice) || !isJsonObject(choice.delta)) return undefined;
  const { content } = choice.delta;
  return typeof content === "string" ? content : undefined;
}

async function* answerChunks(
  client: DiffbotClient,
  messages: ChatMessage[],
  options: AskOptions,
  closed: AbortSignal,
): AsyncGenerator<string> {
  validateResponseFormat(options.responseFormat);
  const headers = { Authorization: `Bearer ${client.token}` };
  const payload: ChatCompletionRequest = { model: MODEL, messages, stream: true };
  if (options.responseFormat !== undefined) payload.response_format = options.responseFormat;

  const timeout = options.timeout ?? Math.max(client.http.defaultTimeout, ASK_TIMEOUT);
  const signal = [options.signal, closed];
  const response = await client.http.post(client.llmUrl, { headers, json: payload, timeout, signal });
  await ensureOk(response, client.token);

  let answered = false;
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
    const payloadText = line.replace(/^data: ?/, "");
    let data: unknown;
    let parsed = true;
    try {
      data = parseJsonText<unknown>(payloadText);
    } catch {
      parsed = false;
    }
    // Text already yielded cannot be recalled, so the failure follows it.
    if (isErrorEvent(eventName, data)) throw reportedError(response, payloadText, client.token);
    if (!parsed) {
      // Keep-alive comments and "[DONE]" are not JSON. Half a chunk at the very end is a cut stream.
      if (!terminated && /^(?:data: ?)?\{/.test(line)) {
        throw invalidResponse(response, "the stream was cut short", payloadText, client.token);
      }
      continue;
    }
    const content = textDelta(data);
    if (content) {
      answered = true;
      yield content;
    }
  }
  if (!answered) throw invalidResponse(response, "the stream ended without an answer", "", client.token);
}

/**
 * Stream the Diffbot LLM's answer as text chunks. Throws `APIError` if the stream reports an
 * error, also after some text, and `InvalidResponseError` if it is cut short or has no
 * answer. Leaving the loop early, or aborting `signal`, closes the connection.
 */
export function ask(
  client: DiffbotClient,
  messages: ChatMessage[],
  options: AskOptions = {},
): AsyncGenerator<string> {
  const closed = new AbortController();
  return closable(answerChunks(client, messages, options, closed.signal), () => {
    closed.abort();
  });
}

export interface AskJsonOptions<T> extends AskOptions {
  /**
   * Checks (and narrows to) `T` instead of trusting an unchecked cast — e.g. a
   * hand-written type guard, or `(v) => mySchema.parse(v)` from a validation
   * library of your choice. Without it, the result is cast to `T` unchecked,
   * as before.
   */
  parse?: (value: unknown) => T;
}

/**
 * Ask the Diffbot LLM and return the answer parsed as JSON. With `schema` (a JSON Schema
 * object) the model is constrained to it by grammar; without one it falls back to
 * unconstrained JSON output. Pass `responseFormat` instead of `schema` for full control.
 */
export async function askJson<T = unknown>(
  client: DiffbotClient,
  messages: ChatMessage[],
  schema?: JsonObject,
  options: AskJsonOptions<T> = {},
): Promise<T> {
  const responseFormat = resolveFormat(schema, options.responseFormat);
  let text = "";
  const { timeout, signal } = options;
  for await (const chunk of ask(client, messages, { responseFormat, timeout, signal })) text += chunk;
  const parsed = checkToolCallLeak(extractJson(text));
  return options.parse ? options.parse(parsed) : unsafeCast<T>(parsed);
}
