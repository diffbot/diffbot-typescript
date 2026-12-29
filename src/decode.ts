/**
 * The one place in the core package allowed to use `as` / unsafe JSON parsing.
 * Every other module goes through these functions instead of casting directly, so a lint
 * rule can enforce that split. Response bodies are read and checked in src/response.ts.
 */
import type { JsonObject } from "./json.js";
import { redactSecrets } from "./redact.js";

/** Response headers for an error object, with any echoed token scrubbed. */
export function headersToRecord(headers: Headers, token?: string): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = redactSecrets(value, token);
  });
  return record;
}

/** The text of a `detail` field: a string, or an array of `{ loc, msg }` validation errors (HTTP 422). */
function detailMessage(detail: unknown): string | undefined {
  if (typeof detail === "string") return detail || undefined;
  if (!Array.isArray(detail)) return undefined;
  const messages = detail.flatMap((item: unknown) => {
    if (typeof item === "string") return [item];
    if (!isJsonObject(item) || typeof item.msg !== "string") return [];
    return [Array.isArray(item.loc) ? `${item.loc.join(".")}: ${item.msg}` : item.msg];
  });
  return messages.join("; ") || undefined;
}

/**
 * Best-effort extraction of `{message, requestId}` from an API error body. Never throws.
 * Falls back to `error` for the `{ errorCode, error }` shape several Diffbot APIs use, and
 * to `error.message` for the `{ error: { message } }` shape of a chat completion stream,
 * and last to `detail`, which the LLM endpoints use.
 */
export function tryParseErrorBody(body: string): { message?: string; requestId?: string } {
  try {
    const data = JSON.parse(body) as { message?: unknown; error?: unknown; requestId?: unknown; detail?: unknown };
    const nested = isJsonObject(data.error) ? data.error.message : data.error;
    return {
      message:
        typeof data.message === "string"
          ? data.message
          : typeof nested === "string"
            ? nested
            : detailMessage(data.detail),
      requestId: typeof data.requestId === "string" ? data.requestId : undefined,
    };
  } catch {
    return {};
  }
}

/** True for a JSON object; false for `null`, arrays and primitives. */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An object with no prototype, so a caller-supplied `__proto__` key is an ordinary key. */
export function emptyRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>;
}

/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters --
   T appears only in the return position by design: these are type-assertion
   helpers, not narrowing generics, so a caller supplying T is the whole point. */

/** Parse already-read text as JSON. Throws `SyntaxError`. */
export function parseJsonText<T = JsonObject>(text: string): T {
  return JSON.parse(text) as T;
}

/**
 * The one sanctioned `as` for the whole package (lint-enforced): every other module
 * that needs to assert a type it cannot prove — a runtime environment's shape, an
 * unchecked `askJson<T>()` fallback — calls this instead of writing `as` directly, so
 * every unprovable assertion in the codebase is findable from one place.
 */
export function unsafeCast<T>(value: unknown): T {
  return value as T;
}
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters */
