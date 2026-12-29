import { headersToRecord } from "./decode.js";
import { APIError, AuthError, InvalidResponseError, NotFoundError, RateLimitError } from "./errors.js";
import { attachExchange, Exchange, sleep, type AbortSignals } from "./exchange.js";
import { redactSecrets, scrubError } from "./redact.js";
import { readText } from "./response.js";
import { checkDelay, checkNumber, checkTimeout } from "./validate.js";

export type FetchFn = typeof fetch;

export type QueryParamValue = string | number | boolean;
export type QueryParams = Record<string, QueryParamValue | readonly QueryParamValue[] | undefined>;

/**
 * Retry policy for transient failures (429, 5xx, connection errors). `maxAttempts`
 * counts the initial try, so `3` means up to 2 retries. Disable per client with
 * `retry: false` on `DiffbotClientOptions`; disable per call with `retryable: false`
 * on a request. Requests that change something at Diffbot (crawl create and delete) and
 * `research` are always sent at most once, whatever this policy says.
 *
 * `maxDelayMs` caps the exponential backoff and is also the ceiling for a server's
 * `Retry-After`: if a 429/5xx asks for a longer wait (seconds or HTTP-date form), the
 * SDK does not sleep or retry and returns that response at once, so the caller gets
 * `RateLimitError` (or `APIError` for a 5xx) with the header intact
 * (`RateLimitError.retryAfter`, `APIError.headers["retry-after"]`).
 */
export interface RetryPolicy {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
}

interface ResolvedRetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: boolean;
}

export const DEFAULT_RETRY_POLICY: Required<RetryPolicy> = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 5_000,
  jitter: true,
};

function resolveRetryPolicy(policy: RetryPolicy): ResolvedRetryPolicy {
  checkNumber("retry.maxAttempts", policy.maxAttempts, { min: 1, integer: true });
  checkDelay("retry.baseDelayMs", policy.baseDelayMs);
  checkDelay("retry.maxDelayMs", policy.maxDelayMs);
  return {
    maxAttempts: policy.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
    baseDelayMs: policy.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    maxDelayMs: policy.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
    jitter: policy.jitter ?? DEFAULT_RETRY_POLICY.jitter,
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** The three HTTP date forms. `Date.parse` alone also reads a date into text such as "try 5". */
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? .*\d{2}:\d{2}:\d{2}/;

/** Parses `Retry-After` as seconds or an HTTP date into a non-negative delay (ms). */
function parseRetryAfterMs(retryAfter: string | null): number | undefined {
  const value = retryAfter?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  if (!HTTP_DATE.test(value)) return undefined;
  // The asctime form has no zone; HTTP dates are always GMT.
  const dateMs = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

/**
 * Delay before the next attempt: a parseable `Retry-After` is honored as given,
 * otherwise exponential backoff capped at `maxDelayMs`. Returns `null` when
 * `Retry-After` exceeds `maxDelayMs`, meaning "do not retry; surface the response".
 */
function computeDelayMs(attempt: number, retryAfter: string | null, policy: ResolvedRetryPolicy): number | null {
  const retryAfterMs = parseRetryAfterMs(retryAfter);
  if (retryAfterMs !== undefined) {
    return retryAfterMs > policy.maxDelayMs ? null : retryAfterMs;
  }
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return policy.jitter ? exponential * (0.5 + Math.random() * 0.5) : exponential;
}

export interface HttpRequestOptions {
  params?: QueryParams;
  headers?: Record<string, string>;
  json?: unknown;
  /** Raw request body (string, Uint8Array, URLSearchParams, Blob, FormData, ...). Ignored if `json` is set. */
  body?: RequestInit["body"];
  /** Overrides the inferred `Content-Type`. */
  contentType?: string;
  redirect?: "follow" | "error" | "manual";
  /** Overrides the client's default timeout for this call only. */
  timeout?: number;
  /**
   * Cancels the call: it rejects with the signal's reason at once, without waiting for the
   * server, and is not retried. Also covers reading the body. Any of several may abort.
   */
  signal?: AbortSignal | AbortSignals;
  /** Set `false` to opt a call out of retries, e.g. a GET-shaped mutation. Default `true`. */
  retryable?: boolean;
}

/** Options every SDK call accepts. */
export interface CallOptions {
  /** Cancels the call, which then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * For requests that change something at Diffbot or are too costly to repeat. They must be sent
 * at most once, so they are neither retried nor re-sent to a redirect target; a redirect is
 * raised as `APIError`.
 */
export const SEND_ONCE = { retryable: false, redirect: "manual" } as const satisfies HttpRequestOptions;

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 20;

function buildUrl(url: string, params?: QueryParams): URL {
  const parsed = new URL(url);
  if (!params) return parsed;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        parsed.searchParams.append(key, String(item));
      }
    } else {
      parsed.searchParams.append(key, String(value));
    }
  }
  return parsed;
}

function resolveContentType(options: HttpRequestOptions, headers: Headers): string | undefined {
  if (options.contentType) return options.contentType;
  if (headers.has("content-type")) return undefined;
  if (options.json !== undefined) return "application/json";
  if (options.body instanceof URLSearchParams) return "application/x-www-form-urlencoded;charset=UTF-8";
  return undefined;
}

/** Closes the connection of a response that nobody will read. */
function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

function sameOriginRedirect(response: Response, from: string): string | undefined {
  const location = response.headers.get("location");
  if (!REDIRECT_STATUSES.includes(response.status) || location === null) return undefined;
  try {
    const target = new URL(location, from);
    return target.origin === new URL(from).origin ? target.href : undefined;
  } catch {
    return undefined;
  }
}

export class HttpClient {
  private closed = false;
  private readonly retryPolicy: ResolvedRetryPolicy | null;

  constructor(
    private readonly fetchFn: FetchFn,
    private readonly timeoutMs: number,
    readonly userAgent: string,
    retry: RetryPolicy | false = {},
    /** Scrubbed from anything `request()` throws. */
    private readonly token?: string,
  ) {
    checkTimeout("timeout", timeoutMs);
    this.retryPolicy = retry === false ? null : resolveRetryPolicy(retry);
    // Keeps the token out of `util.inspect(client)` and `JSON.stringify(client)`.
    Object.defineProperty(this, "token", { enumerable: false });
  }

  /** The client-level request timeout (ms), used when a call does not set its own. */
  get defaultTimeout(): number {
    return this.timeoutMs;
  }

  async get(url: string, options: HttpRequestOptions = {}): Promise<Response> {
    return this.request(url, { ...options, method: "GET" });
  }

  async post(url: string, options: HttpRequestOptions = {}): Promise<Response> {
    return this.request(url, { ...options, method: "POST" });
  }

  async delete(url: string, options: HttpRequestOptions = {}): Promise<Response> {
    return this.request(url, { ...options, method: "DELETE" });
  }

  async request(url: string, options: HttpRequestOptions & { method?: string } = {}): Promise<Response> {
    const { signal } = options;
    const signals: AbortSignals = signal === undefined ? [] : "aborted" in signal ? [signal] : signal;
    try {
      return await this.send(url, options, signals);
    } catch (error) {
      // The caller's own abort reason is passed through as it is.
      if (signals.some((signal) => signal?.aborted)) throw error;
      // Header validation and `fetch` implementations can quote the header or URL.
      throw scrubError(error, this.token);
    }
  }

  private async send(
    url: string,
    options: HttpRequestOptions & { method?: string },
    signals: AbortSignals,
  ): Promise<Response> {
    if (this.closed) {
      throw new Error("HTTP client is closed");
    }
    checkTimeout("timeout", options.timeout);

    const parsed = buildUrl(url, options.params);
    const headers = new Headers(options.headers);
    headers.set("User-Agent", this.userAgent);
    const contentType = resolveContentType(options, headers);
    if (contentType) headers.set("Content-Type", contentType);

    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      redirect: options.redirect,
    };
    if (options.json !== undefined) {
      init.body = JSON.stringify(options.json);
    } else if (options.body !== undefined) {
      init.body = options.body;
    }

    const timeoutMs = options.timeout ?? this.timeoutMs;
    const retryable = options.retryable ?? true;
    const policy = retryable ? this.retryPolicy : null;
    const maxAttempts = policy ? policy.maxAttempts : 1;

    for (let attempt = 1; ; attempt++) {
      const exchange = new Exchange(timeoutMs, signals, this.token);
      let response: Response;
      try {
        response = await this.exchangeOnce(parsed.toString(), init, exchange);
      } catch (error) {
        exchange.finish();
        if (policy && attempt < maxAttempts) {
          // Rejects at once if it was the caller who aborted.
          await sleep(computeDelayMs(attempt, null, policy) ?? 0, signals);
          continue;
        }
        throw error;
      }

      if (policy && attempt < maxAttempts && isRetryableStatus(response.status)) {
        const delayMs = computeDelayMs(attempt, response.headers.get("retry-after"), policy);
        // Retry-After beyond maxDelayMs: don't sleep or retry; the caller raises
        // RateLimitError/APIError from this response with the header intact.
        if (delayMs !== null) {
          // Release the discarded attempt's connection; an unread body pins it in undici.
          discard(response);
          exchange.finish();
          await sleep(delayMs, signals);
          continue;
        }
      }

      attachExchange(response, exchange);
      return response;
    }
  }

  /** One attempt. `fetch` follows redirects itself, except for a request with a Bearer token. */
  private async exchangeOnce(url: string, init: RequestInit, exchange: Exchange): Promise<Response> {
    const fetchOnce = async (target: string, request: RequestInit): Promise<Response> => {
      if (exchange.signal.aborted) throw exchange.signal.reason;
      // Called as a plain function: a native `fetch` rejects a foreign `this`.
      const { fetchFn } = this;
      const pending = (async () => fetchFn(target, { ...request, signal: exchange.signal }))();
      try {
        return await exchange.race(pending);
      } catch (error) {
        // A `fetch` that ignores the signal may still answer; nobody is left to read it.
        pending.then(discard, () => undefined);
        throw error;
      }
    };

    if (init.redirect !== undefined || !new Headers(init.headers).has("authorization")) {
      return fetchOnce(url, init);
    }
    // Some runtimes forward `Authorization` to another origin on a redirect, so follow only
    // redirects within the origin here. Any other one is raised as an `APIError`.
    let target = url;
    let request: RequestInit = { ...init, redirect: "manual" };
    for (let redirects = 0; ; redirects++) {
      const response = await fetchOnce(target, request);
      const next = redirects < MAX_REDIRECTS ? sameOriginRedirect(response, target) : undefined;
      if (next === undefined) return response;
      discard(response);
      target = next;
      const { status } = response;
      if (status === 303 || (status < 303 && request.method === "POST")) {
        const withoutBody = new Headers(request.headers);
        withoutBody.delete("content-type");
        request = { ...request, method: "GET", headers: withoutBody, body: undefined };
      }
    }
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

export function raiseForStatus(response: Response, bodyText?: string, token?: string): void {
  if (response.ok) {
    return;
  }
  const status = response.status;
  // Scrubbed here for the literal token; the error classes only know the generic patterns.
  const body = redactSecrets(bodyText ?? "", token);
  const headers = headersToRecord(response.headers, token);
  if (status === 401 || status === 403) {
    throw new AuthError(status, body, headers);
  }
  if (status === 404) {
    throw new NotFoundError(status, body, headers);
  }
  if (status === 429) {
    throw new RateLimitError(status, body, headers["retry-after"], headers);
  }
  throw new APIError(status, body, headers);
}

/**
 * Reads the body as text and raises when the response is not ok; a no-op on success. The
 * status decides the error, so it is raised even if the body cannot be read.
 */
export async function ensureOk(response: Response, token: string): Promise<void> {
  if (response.ok) return;
  let body = "";
  try {
    body = await readText(response);
  } catch (error) {
    // A timeout or the caller's abort; see Exchange.bodyError.
    if (!(error instanceof InvalidResponseError)) throw error;
  }
  raiseForStatus(response, body, token);
}
