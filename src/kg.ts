import type { DiffbotClient } from "./client.js";
import { emptyRecord } from "./decode.js";
import { ValidationError } from "./errors.js";
import type { AbortSignals } from "./exchange.js";
import { ensureOk, type CallOptions } from "./http.js";
import { Ontology } from "./ontology.js";
import { checkObjectBody, readExportBytes, readExportText, readNdjson, readObject, readText } from "./response.js";
import type { DqlEntity, DqlResponse, ExportFormat } from "./types/dql.js";
import type { ExtraParams } from "./types/extra.js";
import { checkNumber } from "./validate.js";

const DQL_NAMED_PARAMS = [
  "token",
  "query",
  "type",
  "col",
  "size",
  "from",
  "format",
  "filter",
  "filterExclude",
  "exportspec",
  "exportseparator",
  "exportfile",
  "jsonmode",
  "nonCanonicalFacts",
  "noDedupArticles",
  "cluster",
  "searchArchive",
] as const;

type DqlNamedParam = (typeof DQL_NAMED_PARAMS)[number];

/** `query` and `queryTextFallback` are DQL; `text` is plain-text search; `crawl` searches a crawl collection (see `col`). */
export type DqlType = "query" | "text" | "queryTextFallback" | "crawl";

export interface DqlOptions extends CallOptions {
  /** Search type. Omitted from the body by default (the API default is `query`). */
  type?: DqlType;
  /** Crawl collection to search when `type` is `"crawl"`. */
  col?: string;
  /** Number of results: a whole number, or -1 for all. Default 10. */
  size?: number;
  /** Offset of the first result, a whole number. Default 0. */
  from?: number;
  format?: ExportFormat;
  filter?: string;
  /** DQL clause whose matches are excluded from the results. */
  filterExclude?: string;
  exportspec?: string;
  /** Column separator for `csv`/`xls`/`xlsx` exports. */
  exportseparator?: string;
  /** File name hint for exports. */
  exportfile?: string;
  jsonmode?: "extended" | "id";
  nonCanonicalFacts?: boolean;
  noDedupArticles?: boolean;
  cluster?: string;
  /** Search the full article archive, not just recent articles (`searchArchive=1` query param). See `needsArchive`. */
  searchArchive?: boolean;
  /** Free-form body fields for anything not named above (e.g. `report`, `view`). A named key here throws `ValidationError`. */
  extra?: ExtraParams<DqlNamedParam>;
  raw?: boolean;
}

type DqlResultFor<O extends DqlOptions> = O extends { format: "jsonl" }
  ? AsyncGenerator<DqlEntity>
  : O extends { raw: true }
    ? Uint8Array
    : O extends { format: "xls" | "xlsx" }
      ? Uint8Array
      : O extends { format: "csv" }
        ? string
        : DqlResponse;

function checkDqlOptions(options: DqlOptions): void {
  if (options.extra) {
    const named: readonly string[] = DQL_NAMED_PARAMS;
    const clash = Object.keys(options.extra).filter((key) => named.includes(key));
    if (clash.length) {
      throw new ValidationError(
        `dql(): ${clash.join(", ")} cannot be passed through extra; use the named option instead`,
      );
    }
  }
  checkNumber("size", options.size, { min: 0, special: -1, integer: true });
  checkNumber("from", options.from, { min: 0, integer: true });
}

/** JSON body for `POST /kg/v3/dql` (`DqlPostRequest`). The token and `searchArchive` stay in the query string. */
function buildDqlBody(query: string, options: DqlOptions): Record<string, unknown> {
  checkDqlOptions(options);
  const body = emptyRecord<unknown>();
  body.query = query;
  body.size = options.size ?? 10;
  if (options.type !== undefined) body.type = options.type;
  if (options.col !== undefined) body.col = options.col;
  if (options.from !== undefined) body.from = options.from;
  if (options.format && options.format !== "json") body.format = options.format;
  if (options.filter !== undefined) body.filter = options.filter;
  if (options.filterExclude !== undefined) body.filterExclude = options.filterExclude;
  if (options.exportspec !== undefined) body.exportspec = options.exportspec;
  if (options.exportseparator !== undefined) body.exportseparator = options.exportseparator;
  if (options.exportfile !== undefined) body.exportfile = options.exportfile;
  if (options.jsonmode !== undefined) body.jsonmode = options.jsonmode;
  if (options.nonCanonicalFacts !== undefined) body.nonCanonicalFacts = options.nonCanonicalFacts;
  if (options.noDedupArticles !== undefined) body.noDedupArticles = options.noDedupArticles;
  if (options.cluster !== undefined) body.cluster = options.cluster;
  if (options.extra) Object.assign(body, options.extra);
  return body;
}

function resolveDqlKind(format: ExportFormat | undefined, raw: boolean | undefined): "json" | "text" | "bytes" | "ndjson" {
  if (format === "jsonl") return "ndjson";
  if (raw) return "bytes";
  if (format === "xls" || format === "xlsx") return "bytes";
  if (format === "csv") return "text";
  return "json";
}

type DqlResult = DqlResponse | string | Uint8Array | AsyncGenerator<DqlEntity>;

async function runDql(
  client: DiffbotClient,
  query: string,
  options: DqlOptions,
  signal: AbortSignals,
): Promise<DqlResult> {
  const response = await client.http.post(client.dqlUrl, {
    params: { token: client.token, searchArchive: options.searchArchive ? 1 : undefined },
    json: buildDqlBody(query, options),
    signal,
  });
  await ensureOk(response, client.token);
  switch (resolveDqlKind(options.format, options.raw)) {
    case "ndjson":
      return readNdjson<DqlEntity>(response, client.token);
    case "bytes":
      return readExportBytes(response, client.token);
    case "text":
      return readExportText(response, client.token);
    default:
      return readObject<DqlResponse>(response, client.token);
  }
}

export async function dql<const O extends DqlOptions = Record<string, never>>(
  client: DiffbotClient,
  query: string,
  options?: O,
): Promise<DqlResultFor<O>>;
export async function dql(
  client: DiffbotClient,
  query: string,
  options: DqlOptions = {},
): Promise<DqlResult> {
  return runDql(client, query, options, [options.signal]);
}

/**
 * Run several queries, `workers` at a time (default 8), and return their results in order.
 * If one fails, the call fails with its error: the running queries are cancelled and the
 * rest are not sent.
 */
export async function dqlParallel<const Q extends ReadonlyArray<DqlOptions & { query: string }>>(
  client: DiffbotClient,
  queries: Q,
  workers?: number,
  options?: CallOptions,
): Promise<{ [K in keyof Q]: DqlResultFor<Q[K]> }>;
export async function dqlParallel(
  client: DiffbotClient,
  queries: ReadonlyArray<DqlOptions & { query: string }>,
  workers = 8,
  options: CallOptions = {},
): Promise<DqlResult[]> {
  checkNumber("workers", workers, { min: 1, integer: true });
  // Before the first request, so an invalid query cannot fail a batch that is half sent.
  for (const query of queries) checkDqlOptions(query);
  if (!queries.length) return [];

  const results = new Array<DqlResult>(queries.length);
  const stop = new AbortController();
  const errors: unknown[] = [];
  const pending = queries.entries();

  async function worker(): Promise<void> {
    // The workers share one iterator, so each query is taken once.
    for (const [index, { query, ...rest }] of pending) {
      if (stop.signal.aborted) return;
      try {
        results[index] = await runDql(client, query, rest, [rest.signal, options.signal, stop.signal]);
      } catch (error) {
        errors.push(error);
        stop.abort();
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workers, queries.length) }, () => worker()));
  if (errors.length) {
    // Release the streams of `jsonl` queries that had already started.
    for (const result of results) {
      if (typeof result === "object" && Symbol.asyncIterator in result) await result.return(undefined);
    }
    // The first failure; later ones are the queries it cancelled.
    throw errors[0];
  }
  return results;
}

/** Fetch the raw ontology JSON text. For a parsed, cached `Ontology`, see `OntologyStore`. */
export async function dqlFetchOntologyText(client: DiffbotClient, options: CallOptions = {}): Promise<string> {
  const response = await client.http.get(client.ontologyUrl, { signal: options.signal });
  await ensureOk(response, client.token);
  const text = await readText(response);
  // Checked here, so that a malformed body is reported with its response and never cached.
  checkObjectBody(response, text, client.token);
  return text;
}

export async function dqlFetchOntology(client: DiffbotClient, options: CallOptions = {}): Promise<Ontology> {
  return Ontology.fromJson(await dqlFetchOntologyText(client, options));
}
