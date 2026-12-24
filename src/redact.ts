/** Token scrubbing and length caps for anything that ends up in an error a caller might log. */

const REDACTED = "REDACTED";
/** Shorter than any real token; replacing e.g. a one-letter placeholder would mangle the message. */
const MIN_LITERAL_LENGTH = 8;

/** Cap on the `message` of every error the SDK throws, in UTF-16 units, marker included. */
export const MAX_ERROR_MESSAGE_LENGTH = 500;
const TRUNCATED = "... [truncated]";

/* Each pattern's first group is kept and whatever follows it is replaced. */
const SECRET_PATTERNS: readonly RegExp[] = [
  // `token=...` query params, also with a percent-encoded `=`.
  /(token(?:=|%3D))[^&#\s"'\\<>]+/gi,
  // `Authorization: Bearer ...`
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  // `"token": "..."`, including JSON that was escaped into a string.
  /(["']token\\*["']\s*:\s*(?:\\*["'])?)(?!null\b)[^"'\\,{}[\]\s]+/gi,
];

const utf8 = new TextEncoder();

const hex = (value: number, width: number): string => value.toString(16).padStart(width, "0");

/** Matches a hex string in either case, whatever the case of the text around it. */
function anyCase(digits: string): string {
  return digits.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
}

/**
 * Matches `token` with each character written raw, percent-encoded, or escaped as in a JSON
 * string, since a server or an HTTP library can echo it in any of those forms.
 */
function tokenPattern(token: string): RegExp {
  const characters = Array.from(token, (character) => {
    const raw = character.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
    const percent = Array.from(utf8.encode(character), (byte) => `%${anyCase(hex(byte, 2))}`).join("");
    const unicode = Array.from({ length: character.length }, (_, i) => {
      return `\\\\u${anyCase(hex(character.charCodeAt(i), 4))}`;
    }).join("");
    const forms = [unicode, percent, raw];
    if (/["\\/]/.test(character)) forms.unshift(`\\\\${raw}`);
    if (character === " ") forms.push("\\+");
    return `(?:${forms.join("|")})`;
  });
  return new RegExp(characters.join(""), "g");
}

/**
 * Replace Diffbot tokens in `text` with `REDACTED`: `token=` query params, `Bearer`
 * credentials, `"token": ...` JSON members and, when `token` is given (8+ characters),
 * every occurrence of it, raw, percent-encoded or JSON-escaped.
 */
export function redactSecrets(text: string, token?: string): string {
  let clean = text;
  if (token && token.length >= MIN_LITERAL_LENGTH) {
    clean = clean.replace(tokenPattern(token), REDACTED);
  }
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, `$1${REDACTED}`);
  }
  return clean;
}

/** `text` cut to `max` UTF-16 units including a marker that says so; unchanged if it fits. */
export function capMessage(text: string, max: number = MAX_ERROR_MESSAGE_LENGTH): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - TRUNCATED.length);
  // Never leave half of a surrogate pair at the cut.
  return kept.replace(/[\uD800-\uDBFF]$/, "") + TRUNCATED;
}

/** Overwrites an own or inherited property; false when the object does not allow it. */
function overwrite(target: object, key: string, value: unknown): boolean {
  // defineProperty because `DOMException.message` is a getter on the prototype.
  return Reflect.defineProperty(target, key, { value, configurable: true, writable: true });
}

function isPlain(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === null || prototype === Object.prototype;
}

/**
 * Scrub an arbitrary thrown value, e.g. a `fetch` failure whose message quotes the
 * request URL. Errors are edited in place (`message`, `stack`, own properties and the
 * `cause` chain) so their class and `name` survive for `instanceof` /
 * `name === "TimeoutError"` checks. An error that cannot be edited is replaced.
 */
export function scrubError(error: unknown, token?: string): unknown {
  const seen = new Map<object, unknown>();

  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return redactSecrets(value, token);
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return seen.get(value);
    const isError = value instanceof Error;
    // Other class instances (a Request, a socket) are the HTTP library's own objects.
    if (!isError && !isPlain(value)) return value;
    seen.set(value, value);

    let editable = true;
    const keys = new Set<string>(Object.getOwnPropertyNames(value));
    if (isError) for (const key of ["message", "stack", "cause"]) keys.add(key);
    // An array's length is not text, and redefining it throws.
    keys.delete("length");
    // Before `message` changes, because the stack quotes it.
    if (isError && value.stack !== undefined && value.message.length > MAX_ERROR_MESSAGE_LENGTH) {
      const stack = value.stack.replace(value.message, () => capMessage(redactSecrets(value.message, token)));
      editable = overwrite(value, "stack", stack);
    }
    for (const key of keys) {
      const before: unknown = Reflect.get(value, key);
      let after = scrub(before);
      if (isError && key === "message" && typeof after === "string") after = capMessage(after);
      if (after !== before && !overwrite(value, key, after)) editable = false;
    }
    if (editable) return value;

    const copy = new Error(isError ? capMessage(redactSecrets(value.message, token)) : "request failed");
    if (isError) copy.name = value.name;
    seen.set(value, copy);
    return copy;
  };

  return scrub(error);
}
