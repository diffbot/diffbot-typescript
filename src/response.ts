/**
 * Reads and checks response bodies. A body that is not what the endpoint documents becomes
 * an `InvalidResponseError`, and one that reports a failure on HTTP 200 becomes an
 * `APIError`, so neither can look like a result or surface as a bare `SyntaxError`.
 */
import { headersToRecord, isJsonObject, parseJsonText, unsafeCast } from "./decode.js";
import { APIError, InvalidResponseError } from "./errors.js";
import { closable, exchangeOf, readWhole } from "./exchange.js";
import type { JsonObject } from "./json.js";
import { redactSecrets } from "./redact.js";

export function readText(response: Response): Promise<string> {
  return readWhole(response, () => response.text());
}

export function invalidResponse(response: Response, detail: string, body: string, token: string): InvalidResponseError {
  return new InvalidResponseError(response.status, detail, redactSecrets(body, token), {
    headers: headersToRecord(response.headers, token),
  });
}

/** True for a body with a non-zero `errorCode` (a number or a numeric string). */
export function reportsError(data: JsonObject): boolean {
  const { errorCode } = data;
  return errorCode !== undefined && errorCode !== null && Number(errorCode) !== 0;
}

export function reportedError(response: Response, body: string, token: string): APIError {
  return new APIError(response.status, redactSecrets(body, token), headersToRecord(response.headers, token));
}

/** Parses `body`, throwing `InvalidResponseError` if it is not JSON. */
export function parseBody(response: Response, body: string, token: string): unknown {
  try {
    return parseJsonText<unknown>(body);
  } catch {
    throw invalidResponse(response, "the body is not valid JSON", body, token);
  }
}

/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters --
   T appears only in the return position, as in decode.ts: these check that the body is a
   JSON object, and the caller supplies the documented shape of its fields. */

function checkObject<T extends object>(response: Response, value: unknown, body: string, token: string): T {
  if (!isJsonObject(value)) throw invalidResponse(response, "the body is not a JSON object", body, token);
  if (reportsError(value)) throw reportedError(response, body, token);
  return unsafeCast<T>(value);
}

/** The JSON object in `body`. Throws `APIError` if it reports a failure. */
export function checkObjectBody<T extends object>(response: Response, body: string, token: string): T {
  return checkObject<T>(response, parseBody(response, body, token), body, token);
}

/** A JSON object body. Throws `APIError` if it reports a failure. */
export async function readObject<T extends object>(response: Response, token: string): Promise<T> {
  return checkObjectBody<T>(response, await readText(response), token);
}

/** The first element of an array body (`{}` for an empty array), or the object body itself. */
export async function readFirstObject<T extends object>(response: Response, token: string): Promise<T> {
  const body = await readText(response);
  const data = parseBody(response, body, token);
  const first: unknown = Array.isArray(data) ? (data.length ? data[0] : {}) : data;
  return checkObject<T>(response, first, body, token);
}

/** A JSON object body with the list `key`, which must be there even when it is empty. */
export async function readList<T>(response: Response, key: string, token: string): Promise<T[]> {
  const body = await readText(response);
  const data = checkObjectBody<JsonObject>(response, body, token);
  const list = data[key];
  if (!Array.isArray(list)) throw invalidResponse(response, `the body has no "${key}" list`, body, token);
  return unsafeCast<T[]>(list);
}
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters */

/** The reported failure if a body that should be CSV, a file or raw bytes is a JSON error object. */
export function exportError(response: Response, body: string, token: string): APIError | undefined {
  if (!body.includes('"errorCode"') || !/^\s*\{/.test(body)) return undefined;
  try {
    const data = parseJsonText<unknown>(body);
    return isJsonObject(data) && reportsError(data) ? reportedError(response, body, token) : undefined;
  } catch {
    return undefined;
  }
}

/** A text body such as CSV. Throws `APIError` if it is a JSON error object instead. */
export async function readExportText(response: Response, token: string): Promise<string> {
  const body = await readText(response);
  const error = exportError(response, body, token);
  if (error) throw error;
  return body;
}

/** A body as raw bytes. Throws `APIError` if it is a JSON error object instead. */
export async function readExportBytes(response: Response, token: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readWhole(response, () => response.arrayBuffer()));
  const first = bytes.find((byte) => byte > 0x20);
  if (first === "{".charCodeAt(0)) {
    const error = exportError(response, new TextDecoder().decode(bytes), token);
    if (error) throw error;
  }
  return bytes;
}

export interface BodyLine {
  text: string;
  /** False only for a last line that the body ended without a line break. */
  terminated: boolean;
}

/**
 * The body's lines, streamed when the runtime exposes a readable body. A line ends only at
 * "\n". Leaving the generator early closes the connection.
 */
export async function* readLines(response: Response): AsyncGenerator<BodyLine> {
  let buffer = "";
  const exchange = exchangeOf(response);
  if (!response.body) {
    buffer = await readText(response);
  } else {
    const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
    const read = async () => {
      if (!exchange) return reader.read();
      try {
        return await exchange.race(reader.read());
      } catch (error) {
        throw exchange.bodyError(error, response);
      }
    };
    const decoder = new TextDecoder();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await read();
        if (done) break;
        const parts = (buffer + decoder.decode(value, { stream: true })).split("\n");
        buffer = parts.pop() ?? "";
        for (const text of parts) yield { text, terminated: true };
      }
      buffer += decoder.decode();
      finished = true;
    } finally {
      // Not awaited: a cancelled call must not wait for the server.
      if (!finished) reader.cancel().catch(() => undefined);
      exchange?.finish();
    }
  }
  const parts = buffer.split("\n");
  const last = parts.pop();
  for (const text of parts) yield { text, terminated: true };
  if (last) yield { text: last, terminated: false };
}

async function* ndjsonRecords<T>(response: Response, token: string): AsyncGenerator<T> {
  for await (const { text } of readLines(response)) {
    if (text.trim()) yield checkObjectBody<T & object>(response, text, token);
  }
}

/**
 * Line-delimited JSON (`format=jsonl`), one object per line. Closing the generator, even
 * before its first record was read, closes the connection.
 */
export function readNdjson<T>(response: Response, token: string): AsyncGenerator<T> {
  return closable(ndjsonRecords<T>(response, token), () => {
    exchangeOf(response)?.abort();
  });
}
