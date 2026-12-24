import type { DiffbotClient } from "./client.js";
import { isJsonObject, unsafeCast } from "./decode.js";
import { JobError } from "./errors.js";
import { closable, sleep } from "./exchange.js";
import { ensureOk, SEND_ONCE, type CallOptions, type HttpRequestOptions } from "./http.js";
import type { JsonObject } from "./json.js";
import { redactSecrets } from "./redact.js";
import { invalidResponse, parseBody, readExportText, readList, readObject, readText } from "./response.js";
import type { CrawlDataRecord, CrawlJob } from "./types/undocumented.js";
import { normalizePageUrl } from "./url.js";
import { checkDelay, checkNumber } from "./validate.js";

export enum CrawlEventType {
  JobCreated = "job_created",
  UrlProcessed = "url_processed",
}

export interface CrawlEvent {
  eventType: CrawlEventType;
  timestamp: string;
  details: JsonObject;
}

export interface CrawlOptions extends CallOptions {
  /** Link depth from the seeds: 0 for the seeds only, -1 for any depth. Default 2. */
  hops?: number;
  /** At most 30 characters. By default, a new name for every call. */
  jobName?: string;
  /** Default 100. */
  maxToCrawl?: number;
  /** Default 100. */
  maxToProcess?: number;
  restrictDomain?: boolean;
  apiUrl?: string;
  /** Seconds between two requests from one IP address, e.g. 0.25. -1 (default) keeps the server's default. */
  crawlDelay?: number;
  urlCrawlPattern?: string;
  urlProcessPattern?: string;
  obeyRobots?: boolean;
  useProxies?: boolean;
  /** One `Name:value` header, or several; each is sent as its own repeated `customHeaders` param. */
  customHeaders?: string | readonly string[];
  /** Regex counterpart of `urlCrawlPattern`. */
  urlCrawlRegEx?: string;
  /** Regex counterpart of `urlProcessPattern`. */
  urlProcessRegEx?: string;
  /** Only pages whose HTML contains this string are processed. */
  pageProcessPattern?: string;
  /** -1 for no limit (the server default). */
  maxToCrawlPerSubdomain?: number;
  /** -1 for no limit (the server default). */
  maxToProcessPerSubdomain?: number;
  /** `false` sends `useCanonical=0` (disables canonical-link deduplication). Server default is on. */
  useCanonical?: boolean;
  /** Checked and normalized like a page URL. */
  notifyWebhook?: string;
  notifyEmail?: string;
  watch?: boolean;
  /** Wait between two status requests of a watched crawl, in ms. Default 2000. */
  pollInterval?: number;
}

let jobCount = 0;

/**
 * A job name that no other call gets: random against other processes, counted within this
 * one. At most 30 characters, the server's limit.
 */
function defaultJobName(): string {
  const seconds = Math.floor(Date.now() / 1000).toString();
  const random = Math.floor(Math.random() * 36 ** 8).toString(36).padStart(8, "0");
  const count = (jobCount++ % 36 ** 4).toString(36);
  return `crawl-${seconds}-${random}-${count}`;
}

/** `site` is one or more seed URLs separated by whitespace. */
function normalizeSeeds(site: string, allowNonPublic: boolean): string {
  // Only a string can hold several; normalizePageUrl rejects anything else.
  const seeds = typeof site === "string" ? site.trim().split(/\s+/) : [site];
  return seeds.map((seed) => normalizePageUrl(seed, allowNonPublic)).join(" ");
}

function checkNumbers(options: CrawlOptions): void {
  checkNumber("hops", options.hops, { min: -1, integer: true });
  checkNumber("maxToCrawl", options.maxToCrawl, { min: 0, integer: true });
  checkNumber("maxToProcess", options.maxToProcess, { min: 0, integer: true });
  checkNumber("maxToCrawlPerSubdomain", options.maxToCrawlPerSubdomain, { min: -1, integer: true });
  checkNumber("maxToProcessPerSubdomain", options.maxToProcessPerSubdomain, { min: -1, integer: true });
  checkNumber("crawlDelay", options.crawlDelay, { min: 0, special: -1 });
  checkDelay("pollInterval", options.pollInterval);
}

/** Unset options are left out, so the server's defaults apply to them. */
function buildCrawlParams(client: DiffbotClient, jobName: string, site: string, options: CrawlOptions) {
  checkNumbers(options);
  const flag = (value: boolean | undefined): number | undefined => (value === undefined ? undefined : value ? 1 : 0);
  return {
    token: client.token,
    name: jobName,
    seeds: normalizeSeeds(site, client.allowNonPublicUrls),
    maxToCrawl: options.maxToCrawl ?? 100,
    maxToProcess: options.maxToProcess ?? 100,
    maxHops: options.hops ?? 2,
    restrictDomain: flag(options.restrictDomain ?? true),
    apiUrl: options.apiUrl,
    crawlDelay: options.crawlDelay === -1 ? undefined : options.crawlDelay,
    urlCrawlPattern: options.urlCrawlPattern,
    urlProcessPattern: options.urlProcessPattern,
    obeyRobots: flag(options.obeyRobots),
    useProxies: flag(options.useProxies),
    urlCrawlRegEx: options.urlCrawlRegEx,
    urlProcessRegEx: options.urlProcessRegEx,
    pageProcessPattern: options.pageProcessPattern,
    maxToCrawlPerSubdomain: options.maxToCrawlPerSubdomain,
    maxToProcessPerSubdomain: options.maxToProcessPerSubdomain,
    useCanonical: flag(options.useCanonical),
    notifyWebhook:
      options.notifyWebhook === undefined
        ? undefined
        : normalizePageUrl(options.notifyWebhook, client.allowNonPublicUrls),
    notifyEmail: options.notifyEmail,
    customHeaders: options.customHeaders,
  };
}

/** Splits one CSV line into fields, honoring double-quoted fields with embedded
 * commas and `""`-escaped quotes. Does not span quoted newlines across lines. */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === undefined) break;
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(field);
      field = "";
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

function parseUrlCsv(text: string, seenUrls: Set<string>, jobName: string): CrawlEvent[] {
  const events: CrawlEvent[] = [];
  const [headerLine, ...dataLines] = text.trim().split("\n");
  if (headerLine === undefined || dataLines.length === 0) return events;

  const headers = parseCsvLine(headerLine).map((h) => h.trim());
  const urlIdx = headers.indexOf("Url");
  const timeIdx = headers.indexOf("Crawled Time");
  const statusIdx = headers.indexOf("Crawl Status");
  if (urlIdx === -1) throw new JobError(jobName, "the URL report has no Url column");

  for (const line of dataLines) {
    if (!line) continue;
    const cols = parseCsvLine(line);
    const url = cols[urlIdx]?.trim() ?? "";
    if (url && !seenUrls.has(url)) {
      seenUrls.add(url);
      events.push({
        eventType: CrawlEventType.UrlProcessed,
        timestamp: cols[timeIdx]?.trim() ?? new Date().toISOString(),
        details: {
          url,
          status: cols[statusIdx]?.trim() ?? "unknown",
        },
      });
    }
  }
  return events;
}

/** The first job of a job list, or `undefined` for an empty one. */
async function readFirstJob(response: Response, token: string): Promise<CrawlJob | undefined> {
  const [job] = await readList<unknown>(response, "jobs", token);
  if (job === undefined) return undefined;
  if (!isJsonObject(job)) throw invalidResponse(response, "the job is not a JSON object", "", token);
  return job;
}

/** A job's numeric status and message, or `undefined` if it has none to poll on. */
function jobState(job: CrawlJob): { status: number; message: string } | undefined {
  const jobStatus: unknown = job.jobStatus;
  if (!isJsonObject(jobStatus) || typeof jobStatus.status !== "number") return undefined;
  return { status: jobStatus.status, message: typeof jobStatus.message === "string" ? jobStatus.message : "" };
}

async function* crawlEvents(
  client: DiffbotClient,
  site: string,
  options: CrawlOptions,
  closed: AbortSignal,
): AsyncGenerator<CrawlEvent> {
  const signal = [options.signal, closed];
  const jobName = options.jobName ?? defaultJobName();
  const params = buildCrawlParams(client, jobName, site, options);

  // A GET-shaped mutation: a second one could start the crawl again.
  const response = await client.http.get(client.crawlerUrl, { params, signal, ...SEND_ONCE });
  await ensureOk(response, client.token);
  // Some create failures (e.g. a job name over 30 characters, errorCode 505) arrive as
  // HTTP 200 with `{ errorCode, error }` and create nothing; `readList` throws for them
  // instead of reporting JobCreated and then watching a job that does not exist.
  await readList(response, "jobs", client.token);

  yield {
    eventType: CrawlEventType.JobCreated,
    timestamp: new Date().toISOString(),
    details: { job_name: jobName },
  };

  if (!options.watch) {
    return;
  }

  const seenUrls = new Set<string>();
  const pollInterval = options.pollInterval ?? 2000;

  for (;;) {
    const statusResponse = await client.http.get(client.crawlerUrl, {
      params: { token: client.token, name: jobName },
      signal,
    });
    await ensureOk(statusResponse, client.token);
    const job = await readFirstJob(statusResponse, client.token);
    if (!job) throw new JobError(jobName, "the crawl job no longer exists");
    const state = jobState(job);
    if (!state) throw new JobError(jobName, "the crawl job has no status");

    const urlsBody = await downloadText(client, jobName, { type: "urls" }, signal);
    for (const event of parseUrlCsv(urlsBody, seenUrls, jobName)) {
      yield event;
    }

    if (state.status !== 0 && state.status !== 7) {
      if (/fail|error/i.test(state.message)) {
        throw new JobError(jobName, redactSecrets(`Crawler job failed: ${state.message}`, client.token));
      }
      break;
    }

    await sleep(pollInterval, signal);
  }
}

/**
 * Create a crawl job and report it; with `watch: true`, also poll it until it ends and
 * report each processed URL. The create request is sent at most once, so after a timeout or
 * a 5xx, check with `crawlGetJob` whether the job exists. Closing the generator (or
 * aborting `signal`) ends the watch, not the crawl.
 */
export function crawl(client: DiffbotClient, site: string, options: CrawlOptions = {}): AsyncGenerator<CrawlEvent> {
  const closed = new AbortController();
  return closable(crawlEvents(client, site, options, closed.signal), () => {
    closed.abort();
  });
}

export async function crawlListJobs(client: DiffbotClient, options: CallOptions = {}): Promise<CrawlJob[]> {
  const response = await client.http.get(client.crawlerUrl, {
    params: { token: client.token },
    signal: options.signal,
  });
  await ensureOk(response, client.token);
  return readList<CrawlJob>(response, "jobs", client.token);
}

export interface CrawlDownloadOptions extends CallOptions {
  /** `"csv"` returns the raw CSV text (top-level fields only). Default `"json"`. */
  format?: "json" | "csv";
  /** e.g. `"urls"` for the URL report. That report is always CSV text, whatever `format` says. */
  type?: string;
  /** Only the N most recently processed URLs: a whole number of at least 1. */
  num?: number;
}

/** CSV text when `format: "csv"` or `type: "urls"`; otherwise parsed records. */
export type CrawlDownloadResult<O extends CrawlDownloadOptions> = O extends { format: "csv" }
  ? string
  : O extends { type: "urls" }
    ? string
    : CrawlDataRecord[];

async function fetchData(
  client: DiffbotClient,
  jobName: string,
  options: CrawlDownloadOptions,
  signal: HttpRequestOptions["signal"],
): Promise<Response> {
  checkNumber("num", options.num, { min: 1, integer: true });
  const params: Record<string, string | number> = { token: client.token, name: jobName };
  if (options.format === "csv") params.format = "csv";
  if (options.type !== undefined) params.type = options.type;
  if (options.num !== undefined) params.num = options.num;
  const response = await client.http.get(`${client.crawlerUrl}/data`, { params, signal, redirect: "follow" });
  await ensureOk(response, client.token);
  return response;
}

async function downloadText(
  client: DiffbotClient,
  jobName: string,
  options: CrawlDownloadOptions,
  signal: HttpRequestOptions["signal"],
): Promise<string> {
  return readExportText(await fetchData(client, jobName, options, signal), client.token);
}

/**
 * `GET /v3/crawl/data`: download a crawl job's extracted data. For tools that cannot sit in
 * a watch loop, the recommended pattern is `crawl(..., { watch: false })`, poll
 * `crawlGetJob` until its `jobStatus` is terminal, then `crawlDownload`.
 */
export async function crawlDownload<const O extends CrawlDownloadOptions = Record<string, never>>(
  client: DiffbotClient,
  jobName: string,
  options?: O,
): Promise<CrawlDownloadResult<O>>;
export async function crawlDownload(
  client: DiffbotClient,
  jobName: string,
  options: CrawlDownloadOptions = {},
): Promise<string | CrawlDataRecord[]> {
  if (options.format === "csv" || options.type === "urls") {
    return downloadText(client, jobName, options, options.signal);
  }
  const response = await fetchData(client, jobName, options, options.signal);
  const body = await readText(response);
  if (!body.trim()) return [];
  const data = parseBody(response, body, client.token);
  if (!Array.isArray(data)) {
    const reason = isJsonObject(data) && typeof data.error === "string" ? data.error : "unexpected response";
    throw new JobError(jobName, redactSecrets(`Crawl data download failed: ${reason}`, client.token));
  }
  return unsafeCast<CrawlDataRecord[]>(data);
}

/** `undefined` when no job with this name exists (previously an indistinguishable `{}`). */
export async function crawlGetJob(
  client: DiffbotClient,
  jobName: string,
  options: CallOptions = {},
): Promise<CrawlJob | undefined> {
  const response = await client.http.get(client.crawlerUrl, {
    params: { token: client.token, name: jobName },
    signal: options.signal,
  });
  await ensureOk(response, client.token);
  return readFirstJob(response, client.token);
}

/** Delete a job and its data. Sent at most once, so check with `crawlGetJob` after a timeout or a 5xx. */
export async function crawlDeleteJob(
  client: DiffbotClient,
  jobName: string,
  options: CallOptions = {},
): Promise<void> {
  const response = await client.http.get(client.crawlerUrl, {
    params: { token: client.token, name: jobName, delete: 1 },
    signal: options.signal,
    ...SEND_ONCE,
  });
  await ensureOk(response, client.token);
  // A failed delete can also arrive as HTTP 200 with an `errorCode`.
  await readObject(response, client.token);
}
