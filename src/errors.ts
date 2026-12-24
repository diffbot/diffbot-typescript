/** Exception hierarchy for the Diffbot SDK. */

import { tryParseErrorBody } from "./decode.js";
import { capMessage, redactSecrets } from "./redact.js";

/** Base class of every SDK error. `message` is capped; see `MAX_ERROR_MESSAGE_LENGTH`. */
export class DiffbotError extends Error {
  override name = "DiffbotError";

  constructor(message?: string, options?: ErrorOptions) {
    super(message === undefined ? undefined : capMessage(message), options);
  }
}

export class ValidationError extends DiffbotError {
  override name = "ValidationError";
}

export class APIError extends DiffbotError {
  statusCode: number;
  body: string;
  apiMessage: string | undefined;
  requestId: string | undefined;
  headers: Record<string, string> | undefined;

  constructor(
    statusCode: number,
    rawBody: string,
    headers?: Record<string, string>,
    options?: ErrorOptions & { detail?: string },
  ) {
    const body = redactSecrets(rawBody);
    const { message: apiMessage, requestId } = tryParseErrorBody(body);
    super(`Diffbot API error ${statusCode.toString()}: ${options?.detail ?? apiMessage ?? body}`, options);
    this.name = "APIError";
    this.statusCode = statusCode;
    this.body = body;
    this.apiMessage = apiMessage;
    this.requestId = requestId;
    this.headers = headers;
  }
}

export class AuthError extends APIError {
  override name = "AuthError";
}

export class RateLimitError extends APIError {
  retryAfter: string | undefined;
  override name = "RateLimitError";

  constructor(
    statusCode: number,
    body: string,
    retryAfter?: string | null,
    headers?: Record<string, string>,
  ) {
    super(statusCode, body, headers);
    this.retryAfter = retryAfter ?? undefined;
  }
}

/** A 404 from an endpoint with a documented "not found" shape (e.g. a missing job or report). */
export class NotFoundError extends APIError {
  override name = "NotFoundError";
}

/**
 * A successful status whose body is not what the endpoint documents: not JSON, cut short,
 * the wrong JSON type, or without the part the call returns. `body` is the text received.
 */
export class InvalidResponseError extends APIError {
  override name = "InvalidResponseError";

  constructor(
    statusCode: number,
    detail: string,
    body: string,
    options: { headers?: Record<string, string>; cause?: unknown } = {},
  ) {
    const { headers, ...rest } = options;
    super(statusCode, body, headers, { ...rest, detail: `invalid response: ${detail}` });
  }
}

/**
 * A job (crawl or bulk) that completed its HTTP request successfully but reports a
 * failed status internally. Subclasses `APIError` so existing `catch (APIError)` sites
 * keep working; `instanceof JobError` distinguishes it from a transport-level failure.
 */
export class JobError extends APIError {
  override name = "JobError";
  jobName: string;

  constructor(jobName: string, message: string) {
    super(500, message);
    this.jobName = jobName;
  }
}

export class ExtractionError extends DiffbotError {
  errorCode: number;
  error: string;
  override name = "ExtractionError";

  constructor(errorCode: number, error: string) {
    const clean = redactSecrets(error);
    super(`Diffbot extraction error ${errorCode.toString()}: ${clean}`);
    this.errorCode = errorCode;
    this.error = clean;
  }
}
