/**
 * The lifetime of one HTTP attempt, from sending the request to the end of its body: one
 * abort signal that combines the timeout with the caller's signals, and the cleanup that
 * leaves no timer, listener or open connection behind.
 */
import { headersToRecord, unsafeCast } from "./decode.js";
import { InvalidResponseError } from "./errors.js";
import { scrubError } from "./redact.js";

export type AbortSignals = readonly (AbortSignal | undefined)[];

/** Rejects with the signal's reason as soon as it aborts, even if `promise` never settles. */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the caller chose the reason
      reject(signal.reason);
    };
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- rethrown as received
        reject(signal.aborted ? signal.reason : error);
      },
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class Exchange {
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly signals: readonly AbortSignal[];

  constructor(
    timeoutMs: number,
    signals: AbortSignals,
    private readonly token: string | undefined,
  ) {
    this.signals = signals.filter((signal) => signal !== undefined);
    // Not AbortSignal.timeout(): that timer cannot be cleared once the call has settled.
    this.timer = setTimeout(() => {
      this.controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }, timeoutMs);
    // Node only: a response whose body is never read must not keep the process alive.
    unsafeCast<{ unref?: () => void }>(this.timer).unref?.();
    for (const signal of this.signals) signal.addEventListener("abort", this.onAbort, { once: true });
    this.onAbort();
  }

  private readonly onAbort = (): void => {
    const aborted = this.signals.find((signal) => signal.aborted);
    if (aborted) this.controller.abort(aborted.reason);
  };

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Settles with `promise`, or rejects as soon as the timeout or a caller's signal fires. */
  race<T>(promise: Promise<T>): Promise<T> {
    return untilAborted(this.controller.signal, promise);
  }

  /** Clears the timer and listeners. Safe to call more than once. */
  finish(): void {
    clearTimeout(this.timer);
    for (const signal of this.signals) signal.removeEventListener("abort", this.onAbort);
  }

  /** Ends the exchange early and closes its connection. */
  abort(): void {
    this.finish();
    this.controller.abort();
  }

  /** What to throw for a failed body read: aborts as they are, anything else as a typed error. */
  bodyError(error: unknown, response: Response): unknown {
    if (this.controller.signal.aborted) return error;
    return new InvalidResponseError(response.status, "the response body could not be read", "", {
      headers: headersToRecord(response.headers, this.token),
      cause: scrubError(error, this.token),
    });
  }
}

const exchanges = new WeakMap<Response, Exchange>();

export function attachExchange(response: Response, exchange: Exchange): void {
  exchanges.set(response, exchange);
}

export function exchangeOf(response: Response): Exchange | undefined {
  return exchanges.get(response);
}

/** Reads a whole body with `read`, bounded by the attempt's timeout and signals, then ends the attempt. */
export async function readWhole<T>(response: Response, read: () => Promise<T>): Promise<T> {
  const exchange = exchanges.get(response);
  if (!exchange) return read();
  try {
    return await exchange.race(read());
  } catch (error) {
    throw exchange.bodyError(error, response);
  } finally {
    exchange.finish();
  }
}

/** Waits `ms`, or rejects with the reason of the first signal that aborts. Leaves no timer behind. */
export async function sleep(ms: number, signals: AbortSignals = []): Promise<void> {
  const controller = new AbortController();
  const onAbort = (): void => {
    const aborted = signals.find((signal) => signal?.aborted);
    if (aborted) controller.abort(aborted.reason);
  };
  for (const signal of signals) signal?.addEventListener("abort", onAbort, { once: true });
  onAbort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await untilAborted(
      controller.signal,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    );
  } finally {
    clearTimeout(timer);
    for (const signal of signals) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Wraps a generator so that `return()` (what `break` calls) and `throw()` run `close` first.
 * A plain async generator queues `return()` behind a pending `next()`, so without this,
 * closing a stream would wait for the server.
 */
export function closable<T>(inner: AsyncGenerator<T>, close: () => void): AsyncGenerator<T> {
  let closed = false;
  const shut = (): void => {
    closed = true;
    close();
  };
  const outer = {
    async next(): Promise<IteratorResult<T, unknown>> {
      try {
        return await inner.next();
      } catch (error) {
        // The read that was pending when the caller closed the stream.
        if (closed) return { done: true, value: undefined };
        throw error;
      }
    },
    return(value?: unknown): Promise<IteratorResult<T, unknown>> {
      shut();
      return inner.return(value);
    },
    throw(error?: unknown): Promise<IteratorResult<T, unknown>> {
      shut();
      return inner.throw(error);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    async [Symbol.asyncDispose](): Promise<void> {
      await this.return();
    },
  };
  return unsafeCast<AsyncGenerator<T>>(outer);
}
