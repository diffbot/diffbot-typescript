import type { DiffbotClient } from "./client.js";
import { emptyRecord, isJsonObject, unsafeCast } from "./decode.js";
import { ExtractionError, ValidationError } from "./errors.js";
import type { operations } from "./generated/extract.js";
import { ensureOk, type CallOptions } from "./http.js";
import { redactSecrets } from "./redact.js";
import { invalidResponse, parseBody, readText, reportsError } from "./response.js";
import type {
  AnalyzeObject,
  ArticleObject,
  DiscussionObject,
  EventObject,
  ExtractResponse,
  ImageObject,
  JobObject,
  ListObject,
  ProductObject,
  VideoObject,
} from "./types/undocumented.js";
import type { ExtraParams } from "./types/extra.js";
import { normalizePageUrl } from "./url.js";
import { checkNumber, MAX_TIMER_MS } from "./validate.js";

/** Default wire `timeout` (ms) when the caller does not set one. */
const DEFAULT_EXTRACT_TIMEOUT = 30_000;
/** Headroom the transport timeout keeps over the wire `timeout`, so the server answers first. */
const TRANSPORT_TIMEOUT_HEADROOM = 10_000;

type Query<K extends keyof operations> = operations[K]["parameters"]["query"];
type FieldOf<K extends keyof operations> = Query<K> extends { fields?: infer F } ? NonNullable<F> : never;
type ApiName = NonNullable<Query<"extract-analyze">["mode"]>;
type NaturalLanguageField = NonNullable<Query<"article">["naturalLanguage"]>;

/** Options every Extract API accepts. Names are the wire names. */
interface CommonOptions extends CallOptions {
  /** Server-side extraction timeout in ms (wire `timeout`), a whole number of at least 1. Default 30000. The transport timeout is raised to at least this + 10s. */
  timeout?: number;
  /** Proxy selection (wire `useProxy`). `proxy`/`proxyAuth` go through `extra` only. */
  useProxy?: string;
}

type WithExtra<O> = O & {
  /** Wire query parameters not exposed as named options (e.g. `proxy`, `proxyAuth`). Named keys are rejected. */
  extra?: ExtraParams<"token" | "url" | Exclude<keyof O & string, "signal">>;
};

export type AnalyzeExtractOptions = WithExtra<
  CommonOptions & {
    /** Forces a specific API (or `"llm"`, which `fmt: "markdown"` already selects). Overrides `fmt`. */
    mode?: ApiName | "llm";
    fallback?: ApiName;
    fields?: readonly FieldOf<"extract-analyze">[];
    discussion?: boolean;
  }
>;
export type ArticleExtractOptions = WithExtra<
  CommonOptions & {
    fields?: readonly FieldOf<"article">[];
    paging?: boolean;
    maxTags?: number;
    /** 0 to 1. */
    tagConfidence?: number;
    /** 0 to 1. */
    categoryConfidence?: number;
    discussion?: boolean;
    naturalLanguage?: NaturalLanguageField | readonly NaturalLanguageField[];
    summaryNumSentences?: number;
  }
>;
export type ProductExtractOptions = WithExtra<
  CommonOptions & { fields?: readonly FieldOf<"product">[]; discussion?: boolean }
>;
export type DiscussionExtractOptions = WithExtra<
  CommonOptions & { fields?: readonly FieldOf<"discussion">[]; paging?: boolean; maxPages?: number | string }
>;
export type JobExtractOptions = WithExtra<CommonOptions & { fields?: readonly FieldOf<"job">[] }>;
export type ImageExtractOptions = WithExtra<CommonOptions & { fields?: readonly FieldOf<"image">[] }>;
export type VideoExtractOptions = WithExtra<CommonOptions & { fields?: readonly FieldOf<"video">[] }>;
export type ListExtractOptions = WithExtra<CommonOptions & { fields?: readonly FieldOf<"list">[] }>;
export type EventExtractOptions = WithExtra<CommonOptions & { fields?: readonly FieldOf<"event">[] }>;
/** Custom APIs: `fields` is open, since a Custom API can define its own. */
export type CustomExtractOptions = WithExtra<CommonOptions & { fields?: readonly string[] }>;

export type ExtractOptions =
  | AnalyzeExtractOptions
  | ArticleExtractOptions
  | ProductExtractOptions
  | DiscussionExtractOptions
  | JobExtractOptions
  | ImageExtractOptions
  | VideoExtractOptions
  | ListExtractOptions
  | EventExtractOptions
  | CustomExtractOptions;

type BuiltInApi = "analyze" | "article" | "product" | "discussion" | "job" | "image" | "video" | "list" | "event";
/** Excludes the built-in names, so a wrong option for `"product"` is an error instead of falling through to the open Custom API overload. */
type CustomApiName<A extends string> = A extends BuiltInApi ? never : A;

type WireValue = string | number | boolean | readonly string[] | undefined;

/** Wire options per API, matching the option types above. A Custom API has only the common ones. */
const COMMON_PARAMS: readonly string[] = ["timeout", "useProxy", "fields"];
const API_PARAMS = new Map<string, readonly string[]>(
  Object.entries({
    analyze: ["mode", "fallback", "discussion"],
    article: [
      "paging",
      "maxTags",
      "tagConfidence",
      "categoryConfidence",
      "discussion",
      "naturalLanguage",
      "summaryNumSentences",
    ],
    product: ["discussion"],
    discussion: ["paging", "maxPages"],
  } satisfies Partial<Record<BuiltInApi, readonly string[]>>),
);

/** Set by the SDK itself, or by an option of its own elsewhere; never a wire option of `extract()`. */
const RESERVED_OPTIONS: Readonly<Record<string, string>> = {
  token: "set the token on DiffbotClient",
  url: "pass the page URL as an argument",
  allowUnsafeUrl: "set allowNonPublicUrls on DiffbotClient",
};

/** Other endpoints under the same path. They would run with the caller's token. */
const NOT_EXTRACT_APIS: readonly string[] = ["crawl", "bulk", "custom", "account", "search"];

/** One path segment, so a name cannot reach another endpoint or add query parameters. */
function checkApiName(api: string): void {
  // `typeof` defends against a plain-JS caller: an array of names would pass the pattern.
  if (typeof api !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(api)) {
    throw new ValidationError("extract(): api must be 1-100 letters, digits, hyphens or underscores");
  }
  if (NOT_EXTRACT_APIS.includes(api.toLowerCase())) {
    throw new ValidationError(`extract(): ${api} is not an Extract API`);
  }
}

function checkNumbers(options: Record<string, unknown>): void {
  checkNumber("timeout", options.timeout, {
    min: 1,
    max: MAX_TIMER_MS - TRANSPORT_TIMEOUT_HEADROOM,
    integer: true,
  });
  checkNumber("maxTags", options.maxTags, { min: 0, integer: true });
  checkNumber("tagConfidence", options.tagConfidence, { min: 0, max: 1 });
  checkNumber("categoryConfidence", options.categoryConfidence, { min: 0, max: 1 });
  checkNumber("summaryNumSentences", options.summaryNumSentences, { min: 1, integer: true });
  // Also accepts a string such as "all".
  if (typeof options.maxPages !== "string") checkNumber("maxPages", options.maxPages, { min: 1, integer: true });
}

function buildParams(
  client: DiffbotClient,
  url: string,
  api: string,
  fmt: string,
  options: object,
): { params: Record<string, string | number>; wireTimeout: number } {
  // The types forbid what is rejected below, but plain-JS and agent callers bypass them.
  const { extra, signal: _signal, ...named } = unsafeCast<
    { extra?: Record<string, string>; signal?: AbortSignal } & Record<string, WireValue>
  >(options);
  for (const [key, hint] of Object.entries(RESERVED_OPTIONS)) {
    if (Object.hasOwn(named, key) || (extra && Object.hasOwn(extra, key))) {
      throw new ValidationError(`extract(): ${key} cannot be passed through options or extra; ${hint}`);
    }
  }
  checkNumbers(named);

  const params = emptyRecord<string | number>();
  params.token = client.token;
  params.url = normalizePageUrl(url, client.allowNonPublicUrls);
  params.timeout = DEFAULT_EXTRACT_TIMEOUT;
  if (fmt === "markdown") {
    params.mode = "llm";
  }
  const ownParams = [...COMMON_PARAMS, ...(API_PARAMS.get(api) ?? [])];
  for (const [key, value] of Object.entries(named)) {
    if (value === undefined) continue;
    if (key in params && !ownParams.includes(key)) {
      throw new ValidationError(`extract(): ${key} is not an option of the ${api} API and is already set`);
    }
    params[key] = Array.isArray(value) ? value.join(",") : typeof value === "boolean" ? String(value) : unsafeCast<string | number>(value);
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (key in params || ownParams.includes(key)) {
      throw new ValidationError(`extract(): ${key} cannot be passed through extra; it has its own option or is already set`);
    }
    params[key] = value;
  }
  return { params, wireTimeout: params.timeout };
}

async function parseResponse(response: Response, token: string): Promise<ExtractResponse> {
  const body = await readText(response);
  const data = parseBody(response, body, token);
  if (!isJsonObject(data)) throw invalidResponse(response, "the body is not a JSON object", body, token);
  if (reportsError(data)) {
    const { error } = data;
    const text = typeof error === "string" ? error : error === undefined ? "" : JSON.stringify(error);
    throw new ExtractionError(Number(data.errorCode), redactSecrets(text, token));
  }
  return data;
}

export async function extract(
  client: DiffbotClient,
  url: string,
  api?: "analyze",
  fmt?: string,
  options?: AnalyzeExtractOptions,
): Promise<ExtractResponse<AnalyzeObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "article",
  fmt?: string,
  options?: ArticleExtractOptions,
): Promise<ExtractResponse<ArticleObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "product",
  fmt?: string,
  options?: ProductExtractOptions,
): Promise<ExtractResponse<ProductObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "discussion",
  fmt?: string,
  options?: DiscussionExtractOptions,
): Promise<ExtractResponse<DiscussionObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "job",
  fmt?: string,
  options?: JobExtractOptions,
): Promise<ExtractResponse<JobObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "image",
  fmt?: string,
  options?: ImageExtractOptions,
): Promise<ExtractResponse<ImageObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "video",
  fmt?: string,
  options?: VideoExtractOptions,
): Promise<ExtractResponse<VideoObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "list",
  fmt?: string,
  options?: ListExtractOptions,
): Promise<ExtractResponse<ListObject>>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api: "event",
  fmt?: string,
  options?: EventExtractOptions,
): Promise<ExtractResponse<EventObject>>;
/** A Custom API name (anything but the built-in `api` values above) returns an open object shape. */
export async function extract<A extends string>(
  client: DiffbotClient,
  url: string,
  api: CustomApiName<A>,
  fmt?: string,
  options?: CustomExtractOptions,
): Promise<ExtractResponse>;
export async function extract(
  client: DiffbotClient,
  url: string,
  api = "analyze",
  fmt = "markdown",
  options: ExtractOptions = {},
): Promise<ExtractResponse> {
  checkApiName(api);
  const { params, wireTimeout } = buildParams(client, url, api, fmt, options);
  const response = await client.http.get(`${client.analyzeUrl}/${api}`, {
    params,
    signal: options.signal,
    // Never let the client abort before the server's own `timeout` can answer.
    timeout: Math.max(client.http.defaultTimeout, wireTimeout + TRANSPORT_TIMEOUT_HEADROOM),
  });
  await ensureOk(response, client.token);
  return parseResponse(response, client.token);
}
