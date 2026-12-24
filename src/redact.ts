/** Token scrubbing for anything that ends up in an error a caller might log. */

const REDACTED = "REDACTED";
/** Shorter than any real token; replacing e.g. a one-letter placeholder would mangle the message. */
const MIN_LITERAL_LENGTH = 8;

/* Each pattern's first group is kept and whatever follows it is replaced. */
const SECRET_PATTERNS: readonly RegExp[] = [
  // `token=...` query params, also with a percent-encoded `=`.
  /(token(?:=|%3D))[^&#\s"'\\<>]+/gi,
  // `Authorization: Bearer ...`
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  // `"token": "..."`, including JSON that was escaped into a string.
  /(["']token\\*["']\s*:\s*(?:\\*["'])?)(?!null\b)[^"'\\,{}[\]\s]+/gi,
];

/**
 * Replace Diffbot tokens in `text` with `REDACTED`: `token=` query params, `Bearer`
 * credentials, `"token": ...` JSON members and, when `token` is given (8+ characters),
 * every literal occurrence of it.
 */
export function redactSecrets(text: string, token?: string): string {
  let clean = text;
  if (token && token.length >= MIN_LITERAL_LENGTH) {
    clean = clean.split(token).join(REDACTED);
  }
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, `$1${REDACTED}`);
  }
  return clean;
}

/**
 * Scrub an arbitrary thrown value, e.g. a `fetch` failure whose message quotes the
 * request URL. Errors are edited in place (`message`, `stack` and the `cause` chain) so
 * their class and `name` survive for `instanceof` / `name === "TimeoutError"` checks.
 */
export function scrubError(error: unknown, token?: string): unknown {
  if (typeof error === "string") return redactSecrets(error, token);

  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    for (const key of ["message", "stack"] as const) {
      const value = current[key];
      if (value === undefined) continue;
      const clean = redactSecrets(value, token);
      // defineProperty because `DOMException.message` is a getter on the prototype.
      if (clean !== value) Object.defineProperty(current, key, { value: clean, configurable: true, writable: true });
    }
    current = current.cause;
  }
  return error;
}
